/**
 * GitHub App routes — install flow, webhook receiver, and the
 * workspace-scoped installation-details reader.
 *
 * TWO routers exported from this file:
 *
 *   `router` — mounted at `/api/integrations/github` in `index.ts`.
 *     Mixed trust model; each handler carries its own auth gate.
 *
 *     GET  /install   — starts the install. Session-gated + workspace-
 *                       permission-checked; 302s to GitHub's App install
 *                       page with a signed `state` token.
 *     GET  /setup     — GitHub's post-install redirect. Verifies the
 *                       signed `state` (anti-CSRF) and binds the
 *                       `installation_id` to the workspace.
 *     POST /webhook   — GitHub webhook deliveries. No ottotester session;
 *                       authenticated by HMAC signature verification.
 *                       Handles `installation.deleted` (uninstall →
 *                       disconnect), `installation_repositories.added`
 *                       / `.removed` (repo list changed → evict the
 *                       5-min cache), `deployment_status` (successful
 *                       deploy → match trigger rules + dispatch runs
 *                       against the deploy's environment_url), and
 *                       `check_run.requested_action` (operator-initiated
 *                       Check Run re-run). Needs the RAW request
 *                       body for sig check; `index.ts` excludes this
 *                       path from the global JSON parser so `raw()` can
 *                       take over.
 *
 *   `githubWorkspaceScopedRouter` — mounted at
 *       `/api/workspaces/:workspaceId/github` in `index.ts`
 *     behind `requireWorkspaceMember`. Workspace-scoped endpoints that
 *     need the standard permission middleware chain.
 *
 *     GET  /installations/:installationId/details
 *       Returns the normalized account + repo list for an App
 *       installation. Gated by `ciIntegrations.read`. Critically,
 *       validates that the installation belongs to the caller's
 *       workspace before fetching live GitHub data — the installation
 *       ID alone must never leak another workspace's repo list.
 *
 *     GET  /installations/:installationId/reauthorize
 *       Mints a fresh signed `state` token and redirects the browser
 *       to GitHub's configure-repos page for THIS specific installation
 *       (via the `installation_id` query param). Same CSRF protection
 *       as `/install`; gated by `ciIntegrations.write`.
 */
import { Router, raw, type Request, type Response } from 'express'
import { requireSession, requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  isGitHubAppConfigured,
  getGitHubAppConfig,
  buildInstallUrl,
  verifyGitHubWebhookSignature,
  signInstallState,
  verifyInstallState,
  peekInstallStateWorkspaceId,
  signConfirmState,
  verifyConfirmState,
  getGitHubAppClientConfig,
  buildAuthorizeUrl,
  GITHUB_APP_CALLBACK_PATH,
  exchangeCodeForUserToken,
  userCanReachInstallation,
  revokeUserToken,
  getInstallation,
  invalidateInstallationCache,
} from '@server/infrastructure/github/index.js'
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import { connectThroughSource } from '@server/application/issueTracking/index.js'
import { WORKSPACE_GITHUB_APP_SOURCE } from '@server/application/issueTracking/credentialSources.js'
import * as triggerRuleRepo from '@server/domain/triggerRules/triggerRuleRepository.js'
import {
  dispatchMatchedRules,
  dispatchRerunFromCheckRun,
  type MatchableEvent,
  type RerunMode,
} from '@server/application/ci/triggerDispatcher.js'
import { findRunByExternalCheckRunId } from '@server/domain/testRuns/runRepository.js'
import {
  RERUN_FAILED_IDENTIFIER,
  RERUN_ALL_IDENTIFIER,
} from '@server/application/ci/reporters/checkRunReporter.js'

const router = Router()

/** Can this user create/modify CI integrations in this workspace?
 * `ciIntegrations.write` requires workspace-tier `admin` (see
 * `packages/permissions`). Resolves the user's role the same way
 * `requireWorkspaceMember` does — we can't use that middleware here
 * because the workspace id arrives as a query/`state` param, not a
 * route param. */
async function canWriteCiIntegrations(
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const orgs = await listOrgsForUser(userId)
  if (orgs.length === 0) return false
  const activeWorkspaces = await listWorkspacesInOrgs(orgs.map((o) => o._id))
  const roles = await resolveWorkspaceRolesForUser(userId, orgs, activeWorkspaces)
  return roles[workspaceId] === 'admin'
}

/** Status codes the frontend surfaces as banner copy on the
 * Integrations settings tab. The vocabulary is shared with
 * Slack's notifications-tab equivalent so a future operator extending
 * the set has a single concept to update.
 *
 * `'error'` is the legacy generic bucket — kept so any stray caller
 * (or older redirect already in flight when a deploy rolls) still
 * resolves to a banner rather than a parse miss. New code should
 * pick a specific code. */
export type IntegrationsSettingsStatus =
  | 'connected'
  | 'error'
  | 'error-not-configured'
  | 'error-expired-state'
  | 'error-user-mismatch'
  | 'error-missing-permission'
  | 'error-installation-missing'
  | 'error-installation-taken'
  | 'error-installation-not-yours'
  | 'error-authorization-denied'
  | 'error-unknown'

/** Build the URL of a workspace's Integrations settings tab, with a
 * `github` status param the frontend can surface.
 *
 * The tab lives at `workspace.integrations`, since the prior CI/CD +
 * Notifications tabs were merged into one Integrations tab with both
 * providers as sibling cards.
 * Old callbacks already in flight from prior ships hit the legacy
 * `?tab=workspace.ci-cd` redirect in `Settings/index.tsx` + the
 * `workspace/ci-cd` route alias in `App.tsx`, both of which forward
 * to the new canonical slug while preserving sibling query params
 * (`?github=...`), so they still land correctly on the right banner.
 *
 * `workspaceId` is encoded defensively. The peek helpers already
 * validate the workspaceId shape before returning, and the
 * query-param caller path is also constrained — but encoding here
 * gives us belt-and-braces against a future caller that forgets to
 * validate. `status` is a typed union, so
 * no encoding needed. */
function integrationsSettingsUrl(
  workspaceId: string,
  status: IntegrationsSettingsStatus,
): string {
  return (
    `${frontendBaseUrl()}/workspaces/${encodeURIComponent(workspaceId)}` +
    `/settings?tab=workspace.integrations&github=${status}`
  )
}

/** Build the workspace-less fallback URL for callback failures that
 * happen BEFORE we can recover a workspaceId — e.g. the state token's
 * signature failed AND its body wouldn't parse, or the server has no
 * GitHub App configured at all so the user never had a real workspace
 * binding in the first place.
 *
 * The frontend renders this path as a standalone error surface
 * — same banner copy, but no workspace chrome around it.
 * Clicking the CTA on that page navigates the user into their default
 * workspace (the SPA's standard `AccountRedirect`). */
function integrationsFallbackUrl(status: IntegrationsSettingsStatus): string {
  return `${frontendBaseUrl()}/integrations-error?code=${encodeURIComponent(status)}`
}

/** Resolve the best target for a redirect when we have an
 * authenticated session but no workspaceId in hand:
 *   - If we can peek a plausible workspaceId out of the (unverified)
 *     state token, use it. Worst case the frontend renders the banner
 *     in the wrong workspace's chrome — acceptable, since the
 *     workspaceId itself isn't sensitive and the banner only carries
 *     a status code.
 *   - Otherwise fall back to the generic error landing.
 *
 * The unverified peek is safe because nothing downstream of the
 * redirect treats the workspaceId as authoritative — it only
 * routes the browser. */
function resolveErrorRedirect(
  workspaceId: string | null | undefined,
  status: IntegrationsSettingsStatus,
): string {
  return workspaceId
    ? integrationsSettingsUrl(workspaceId, status)
    : integrationsFallbackUrl(status)
}

// ── GET /install ───────────────────────────────────────────────────────
//
// Entry point for the "Connect GitHub" button. The frontend links
// straight here; we resolve the App slug server-side and 302 the
// browser to GitHub's install page, carrying a SIGNED `state` token
// (workspace id + initiating user + expiry) so the setup callback
// can't be CSRF'd.
router.get('/install', requireSession, async (req, res) => {
  // Hoist workspaceId so the catch + the missing-workspaceId branch
  // can route to a workspace-scoped banner where possible.
  const workspaceIdRaw = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
  try {
    if (!isGitHubAppConfigured()) {
      // No workspaceId is needed for the redirect — even if the caller
      // passed one, this failure is about the SERVER's config, not
      // about the workspace. Surface as a workspace-scoped banner if
      // possible (less jarring than the unscoped fallback) but the
      // banner copy stays operator-agnostic.
      return res.redirect(resolveErrorRedirect(workspaceIdRaw || null, 'error-not-configured'))
    }
    if (!workspaceIdRaw) {
      // The frontend's "Connect to GitHub" button always supplies
      // workspaceId; this branch only fires if a hand-crafted URL is
      // missing it. No workspace → generic error landing.
      return res.redirect(integrationsFallbackUrl('error-unknown'))
    }
    if (!(await canWriteCiIntegrations(req.user!.id, workspaceIdRaw))) {
      return res.redirect(integrationsSettingsUrl(workspaceIdRaw, 'error-missing-permission'))
    }
    const cfg = getGitHubAppConfig()
    const state = signInstallState(workspaceIdRaw, req.user!.id, cfg.webhookSecret)
    return res.redirect(buildInstallUrl(cfg.slug, state))
  } catch (err) {
    console.error('[github] /install failed:', err)
    return res.redirect(resolveErrorRedirect(workspaceIdRaw || null, 'error-unknown'))
  }
})

/**
 * Connect the issue trackers that sign in through the just-saved App install.
 *
 * Best effort, and never fails the install: the card offers "Finish
 * connecting" for a tracker left unconnected. The log names only the
 * tracker and a fixed outcome. An error here can come from a call made
 * with a freshly minted installation token, so its message and GitHub's
 * response are never written out.
 */
async function connectTrackersThroughApp(workspaceId: string): Promise<void> {
  try {
    for (const { provider, outcome } of await connectThroughSource(workspaceId, WORKSPACE_GITHUB_APP_SOURCE)) {
      if (outcome.status !== 'created' && outcome.status !== 'exists') {
        console.warn(`[github] /setup left ${provider} issues unconnected: ${outcome.status}`)
      }
    }
  } catch (err) {
    console.warn(`[github] /setup could not connect issues: ${err instanceof Error ? err.name : 'error'}`)
  }
}

/** Save the install for the workspace and connect the trackers that sign
 * in through it, answering the banner to land on. The one place an
 * install is saved, for both callbacks. The repository refuses an install
 * another workspace already has; that refusal is its own banner. */
async function bindInstallation(
  workspaceId: string,
  installationId: number,
  step: '/setup' | '/authorized',
): Promise<IntegrationsSettingsStatus> {
  try {
    await ciIntegrationsRepo.upsertGitHubInstallation(workspaceId, { installationId })
  } catch (err) {
    if (err instanceof Error && err.name === 'GitHubInstallationTakenError') {
      console.warn(`[github] ${step} refused installation ${installationId} for workspace ${workspaceId}: connected to another workspace`)
      return 'error-installation-taken'
    }
    throw err
  }
  // One install connects everything: the issue trackers that sign in
  // through the App are connected now, so nobody presses Connect again.
  await connectTrackersThroughApp(workspaceId)
  return 'connected'
}

/** A confirm state works once. Its nonce is kept in Better Auth's
 * verification store, the one the coding-agent sign-in keeps its approved
 * picks in: `/setup` stores it, and `/authorized` consumes it, which
 * deletes the row as it reads it, so only one request ever gets it back.
 * It expires with the state. The value is the person, checked again on
 * use. */
const connectStateIdentifier = (nonce: string) => `github-connect:${nonce}`

async function storeConnectState(nonce: string, userId: string, expiresAt: Date): Promise<void> {
  const ctx = await getAuth().$context
  await ctx.internalAdapter.createVerificationValue({
    identifier: connectStateIdentifier(nonce),
    value: userId,
    expiresAt,
  })
}

/** True the first time, for the person it was stored for; false after,
 * or once it has expired. */
async function consumeConnectState(nonce: string, userId: string): Promise<boolean> {
  const ctx = await getAuth().$context
  const stored = await ctx.internalAdapter.consumeVerificationValue(connectStateIdentifier(nonce))
  return stored?.value === userId
}

/** Where GitHub's sign-in step sends the person back: the App's
 * Callback URL, on the address people open OttoTester at. */
function githubCallbackUrl(): string {
  return `${frontendBaseUrl()}${GITHUB_APP_CALLBACK_PATH}`
}

// ── GET /setup ─────────────────────────────────────────────────────────
//
// GitHub redirects the browser here after the user installs the App.
// Query: `installation_id`, `setup_action`, and the signed `state`
// token we minted in /install. Verifying `state` is the anti-CSRF
// gate — without it a crafted link could bind an attacker's
// installation to someone else's workspace.
router.get('/setup', requireSession, async (req, res) => {
  // Hoisted so the catch can redirect back to the right workspace
  // once `state` has been verified. Even before verification we try
  // to peek the workspaceId from the (untrusted) state body so the
  // signature-failed branch can still land back on the integrations
  // tab rather than the generic landing.
  const rawState = typeof req.query.state === 'string' ? req.query.state : undefined
  let workspaceId: string | null = null
  try {
    if (!isGitHubAppConfigured()) {
      return res.redirect(
        resolveErrorRedirect(
          peekInstallStateWorkspaceId(rawState),
          'error-not-configured',
        ),
      )
    }
    const cfg = getGitHubAppConfig()
    const verified = verifyInstallState(rawState, cfg.webhookSecret)
    if (!verified) {
      // State is forged / expired / wrong-secret. Peek the unverified
      // body for a workspaceId so we can still route the user to
      // their integrations tab with a banner — the value is treated
      // as a routing hint, NEVER as an authorization assertion.
      return res.redirect(
        resolveErrorRedirect(
          peekInstallStateWorkspaceId(rawState),
          'error-expired-state',
        ),
      )
    }
    // The user completing the install must be the one who started it.
    if (verified.userId !== req.user!.id) {
      return res.redirect(
        integrationsSettingsUrl(verified.workspaceId, 'error-user-mismatch'),
      )
    }
    workspaceId = verified.workspaceId
    // Re-check permission — defense in depth, and the user's role
    // could have changed during the GitHub round-trip.
    if (!(await canWriteCiIntegrations(req.user!.id, workspaceId))) {
      return res.redirect(integrationsSettingsUrl(workspaceId, 'error-missing-permission'))
    }
    const installationIdRaw =
      typeof req.query.installation_id === 'string' ? req.query.installation_id : ''
    const installationId = Number.parseInt(installationIdRaw, 10)
    if (!Number.isInteger(installationId) || installationId <= 0) {
      return res.redirect(integrationsSettingsUrl(workspaceId, 'error-installation-missing'))
    }
    // The id comes from the redirect URL, which the person can edit, and
    // the signed state only proves who started Connect. With the App's
    // client settings set, nothing is saved yet: the person signs in
    // through GitHub, and `/authorized` saves the install only if it is
    // in their own list. Without them, the install is saved now, refused
    // only when another workspace has it.
    const client = getGitHubAppClientConfig()
    if (client) {
      const confirm = signConfirmState(workspaceId, req.user!.id, installationId, cfg.webhookSecret)
      await storeConnectState(confirm.nonce, req.user!.id, confirm.expiresAt)
      return res.redirect(buildAuthorizeUrl(client.clientId, githubCallbackUrl(), confirm.token))
    }
    const status = await bindInstallation(workspaceId, installationId, '/setup')
    return res.redirect(integrationsSettingsUrl(workspaceId, status))
  } catch (err) {
    console.error('[github] /setup failed:', err)
    return res.redirect(
      resolveErrorRedirect(
        workspaceId ?? peekInstallStateWorkspaceId(rawState),
        'error-unknown',
      ),
    )
  }
})

/** True when the person who signed in with `code` can reach the install
 * on GitHub. The user token exists only inside this function: it is
 * revoked before returning, and never saved, returned or logged. */
async function installReachableBy(
  client: NonNullable<ReturnType<typeof getGitHubAppClientConfig>>,
  code: string,
  installationId: number,
): Promise<boolean> {
  const token = await exchangeCodeForUserToken(client, code, githubCallbackUrl())
  try {
    return await userCanReachInstallation(token, installationId)
  } finally {
    // The connect's outcome doesn't depend on this. A refusal is logged
    // with GitHub's status only; the token then lasts until it expires
    // (8 hours, with the App's token expiry on, as the runbook says).
    const revoke = await revokeUserToken(client, token)
    if (!revoke.revoked) {
      console.warn(`[github] /authorized couldn't revoke the GitHub sign-in token (${revoke.status ?? 'no answer'}); it stays valid until it expires`)
    }
  }
}

// ── GET /authorized ────────────────────────────────────────────────────
//
// GitHub's sign-in step sends the person here (the App's Callback URL)
// when the App's client settings are set. Query: `code` and the confirm
// `state` that `/setup` minted, or `error` when they canceled. The state
// says which workspace, person and install; this saves the install only
// if GitHub lists it among that person's own installs. Each state works
// once, for the person who started it, within its 10 minutes.
router.get('/authorized', requireSession, async (req, res) => {
  const rawState = typeof req.query.state === 'string' ? req.query.state : undefined
  let workspaceId: string | null = null
  try {
    const client = getGitHubAppClientConfig()
    if (!isGitHubAppConfigured() || !client) {
      return res.redirect(resolveErrorRedirect(peekInstallStateWorkspaceId(rawState), 'error-not-configured'))
    }
    const confirm = verifyConfirmState(rawState, getGitHubAppConfig().webhookSecret)
    if (!confirm) {
      return res.redirect(resolveErrorRedirect(peekInstallStateWorkspaceId(rawState), 'error-expired-state'))
    }
    if (confirm.userId !== req.user!.id) {
      return res.redirect(integrationsSettingsUrl(confirm.workspaceId, 'error-user-mismatch'))
    }
    workspaceId = confirm.workspaceId
    // Consumed before anything else is done with it, a canceled sign-in
    // included, so a second use is refused however the first one ends.
    // Connect GitHub again mints a fresh state.
    if (!(await consumeConnectState(confirm.nonce, confirm.userId))) {
      return res.redirect(integrationsSettingsUrl(workspaceId, 'error-expired-state'))
    }
    const code = typeof req.query.code === 'string' ? req.query.code : ''
    if (typeof req.query.error === 'string' || !code) {
      return res.redirect(integrationsSettingsUrl(workspaceId, 'error-authorization-denied'))
    }
    if (!(await canWriteCiIntegrations(req.user!.id, workspaceId))) {
      return res.redirect(integrationsSettingsUrl(workspaceId, 'error-missing-permission'))
    }
    if (!(await installReachableBy(client, code, confirm.installationId))) {
      console.warn(
        `[github] /authorized refused installation ${confirm.installationId} for workspace ${workspaceId}: not among the signed-in person's installs`,
      )
      return res.redirect(integrationsSettingsUrl(workspaceId, 'error-installation-not-yours'))
    }
    const status = await bindInstallation(workspaceId, confirm.installationId, '/authorized')
    return res.redirect(integrationsSettingsUrl(workspaceId, status))
  } catch (err) {
    // Only the error's name, and the fixed reason for GitHub's steps:
    // nothing from GitHub's responses, and never the user token.
    const reason = err instanceof Error && 'reason' in err ? ` (${String((err as { reason: unknown }).reason)})` : ''
    console.error(`[github] /authorized failed: ${err instanceof Error ? err.name : 'error'}${reason}`)
    return res.redirect(
      resolveErrorRedirect(workspaceId ?? peekInstallStateWorkspaceId(rawState), 'error-unknown'),
    )
  }
})

// ── POST /webhook ──────────────────────────────────────────────────────
//
// GitHub webhook deliveries. Authenticated solely by the HMAC
// signature (no ottotester session). `raw()` gives us the exact body
// bytes the signature was computed over.
//
// Event routing table:
//   `installation.deleted`            → remove integration record
//   `installation_repositories.*`     → evict repo-list cache
//   `deployment_status` (state=success) → match trigger rules + dispatch
//                                         runs against deploy URL
//   `check_run.requested_action`      → operator-initiated re-run from a
//                                       Check Run action button
//   everything else                   → 204 ignored

/** Shape shared by all GitHub webhook payloads we handle.
 * GitHub always includes `installation.id` on App-installed webhooks. */
interface InstallationEventPayload {
  action?: string
  installation?: { id?: number }
}

/**
 * GitHub `deployment_status` event payload fields we consume.
 *
 * Fires when a deployment integration (Vercel, Netlify, Cloudflare
 * Pages, AWS Amplify, Render, Fly.io, Railway) or a GHA workflow using
 * the `environment:` keyword reports the outcome of a deploy. We filter
 * to `deployment_status.state === 'success'` at the handler level so
 * pending / failure / in_progress deploys never reach rule matching.
 *
 * Ref: https://docs.github.com/webhooks/webhook-events-and-payloads#deployment_status
 *
 * Field semantics we depend on:
 *   `deployment.ref`               — branch (or full ref) being deployed;
 *                                     surfaced on buildMetadata for run-history
 *                                     attribution. NOT used for matching —
 *                                     the matcher uses `environment`.
 *   `deployment.sha`               — commit SHA the platform deployed;
 *                                     the Check Run reporter anchors to this.
 *   `deployment.environment`       — operator-chosen environment label
 *                                     (typically `"Preview"` or `"Production"`).
 *                                     The matcher filters on this when the
 *                                     rule specifies one.
 *   `deployment_status.state`      — only `'success'` is processed.
 *   `deployment_status.environment_url` — the URL the platform actually
 *                                     deployed to. The dispatcher overrides
 *                                     `targetUrl` with this for the single
 *                                     run; the variant's persisted URL is
 *                                     untouched.
 */
interface DeploymentStatusEventPayload extends InstallationEventPayload {
  repository?: {
    /** "owner/repo" — the provider-canonical identifier. */
    full_name?: string
  }
  deployment?: {
    /** Branch / ref the deployment was created from. May be a full ref
     * (`refs/heads/main`) or a bare branch name depending on the
     * deploying platform; we surface as-is on buildMetadata. */
    ref?: string
    /** Commit SHA the platform deployed. Drives the Check Run anchor. */
    sha?: string
    /** Operator-chosen environment label (`"Preview"`, `"Production"`,
     * etc.). Used for matching against the rule's optional `environment`
     * filter. */
    environment?: string
  }
  deployment_status?: {
    /** Deployment lifecycle state — we only act on `'success'`. */
    state?: string
    /** URL the platform actually deployed to. Used by the dispatcher
     * to override the variant's static `targetUrl` for this run. */
    environment_url?: string
  }
}

/** GitHub `check_run` event payload fields we consume.
 * Ref: https://docs.github.com/webhooks/webhook-events-and-payloads#check_run
 *
 * Only the `requested_action` sub-event is handled — the customer
 * clicked one of the Check Run action buttons OttoTester posted. The
 * `requested_action.identifier` field carries the routing key the
 * Check Run reporter stamped (`rerun-failed` / `rerun-all`). */
interface CheckRunEventPayload extends InstallationEventPayload {
  action?: string
  check_run?: {
    /** GitHub-assigned numeric Check Run id. Used to resolve the
     * originating OttoTester run via `externalCheckRunId.id`. */
    id?: number
  }
  requested_action?: {
    /** Stable identifier emitted by the Check Run reporter — matches
     * one of `RERUN_FAILED_IDENTIFIER` / `RERUN_ALL_IDENTIFIER`. */
    identifier?: string
  }
}

/**
 * Resolve the workspace that owns a GitHub App installation.
 *
 * Returns the workspaceId and the integration _id when found,
 * or null when no integration record maps to this installationId.
 * Logs a warning and returns null on missing installationId — the
 * webhook can't be attributed to any workspace without it.
 */
async function resolveWorkspaceFromInstallation(
  installationId: number | undefined,
  eventType: string,
): Promise<{ workspaceId: string; integrationId: string } | null> {
  if (typeof installationId !== 'number') {
    console.warn(`[github webhook ${eventType}] missing installation.id — cannot resolve workspace`)
    return null
  }
  const integration = await ciIntegrationsRepo.findByGitHubInstallationId(installationId)
  if (!integration) {
    // Installation may be for a different OttoTester environment, or
    // the customer uninstalled then reinstalled before we processed the
    // deleted event. Safe to 204 — we have nothing to match.
    console.log(`[github webhook ${eventType}] installation ${installationId} not found in DB — no workspace to match`)
    return null
  }
  return { workspaceId: integration.workspaceId, integrationId: integration._id }
}

router.post('/webhook', raw({ type: '*/*', limit: '5mb' }), async (req: Request, res: Response) => {
  if (!isGitHubAppConfigured()) {
    return res.status(503).json({ error: 'GitHub integration not configured' })
  }
  const { webhookSecret } = getGitHubAppConfig()

  // `raw()` makes req.body a Buffer. Verify the signature over those
  // exact bytes before trusting anything in the payload.
  const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  const signature = req.header('x-hub-signature-256')
  if (!verifyGitHubWebhookSignature(rawBody, signature, webhookSecret)) {
    return res.status(401).json({ error: 'invalid signature' })
  }

  const event = req.header('x-github-event')
  let payload: InstallationEventPayload
  try {
    payload = JSON.parse(rawBody.toString('utf8')) as InstallationEventPayload
  } catch {
    return res.status(400).json({ error: 'malformed JSON body' })
  }

  // Route on event + action. Everything unrecognized is acknowledged
  // (204) and ignored — GitHub expects a 2xx for every delivery.
  if (event === 'installation' && payload.action === 'deleted') {
    // App uninstalled — remove the integration record from the DB.
    const installationId = payload.installation?.id
    if (typeof installationId === 'number') {
      try {
        const removed = await ciIntegrationsRepo.deleteByGitHubInstallationId(installationId)
        console.log(
          `[github] installation ${installationId} uninstalled — removed ${removed} integration(s)`,
        )
      } catch (err) {
        // Return non-2xx so GitHub retries delivery — an uninstall
        // dropped on a transient DB error would leave a stale
        // integration. `deleteByGitHubInstallationId` is idempotent,
        // so a retry is safe.
        console.error('[github] failed to remove integrations for uninstalled App:', err)
        return res.status(500).json({ error: 'failed to process uninstall' })
      }
    }
  } else if (
    event === 'installation_repositories' &&
    (payload.action === 'added' || payload.action === 'removed')
  ) {
    // Repo access changed — evict the 5-minute cache so the next
    // page-load fetches the fresh repo list from GitHub. No DB write
    // needed; the integration record itself is unchanged.
    //
    // We only need `installation.id` from the payload — the repo
    // arrays (`repositories_added`, `repositories_removed`) are noise
    // at this slice; the fresh fetch will return the canonical list.
    const installationId = payload.installation?.id
    if (typeof installationId === 'number') {
      invalidateInstallationCache(installationId)
      console.log(
        `[github] installation_repositories.${payload.action} for installation ${installationId} — cache evicted`,
      )
    }
  } else if (event === 'deployment_status') {
    // ── Deployment status event → match trigger rules + dispatch runs ──
    //
    // The canonical PaaS trigger. Replaces the
    // retired push / pull_request branches whose runs tested against
    // the variant's static URL — never the event's actual code — and
    // produced misleading green Check Runs.
    //
    // Filter at handler level: only `state === 'success'` proceeds to
    // rule matching. Pending / failure / in_progress states 204 silently
    // so no rule fires speculatively on a half-deployed build.
    //
    // Guard: if `installation.id` is missing we can't resolve a
    // workspace → 400 so GitHub retries rather than 204-ing a payload
    // we can't handle. Contrast with unrecognized events (which 204
    // safely) — here we WANT to handle the event.
    const depPayload = payload as DeploymentStatusEventPayload
    const state = depPayload.deployment_status?.state
    if (state !== 'success') {
      // Pending, in_progress, failure, error — all skipped silently.
      // Acknowledging keeps GitHub from retrying; the matcher would
      // produce no useful work for these states regardless.
      return res.status(204).end()
    }

    const installationId = depPayload.installation?.id
    if (typeof installationId !== 'number') {
      return res.status(400).json({ error: 'deployment_status event missing installation.id' })
    }

    const repoIdentifier = depPayload.repository?.full_name
    const ref = depPayload.deployment?.ref
    const sha = depPayload.deployment?.sha
    const environmentUrl = depPayload.deployment_status?.environment_url

    // `deployment.environment` is OPTIONAL on the GitHub deployments API
    // — it defaults to `null` when the deployment is created without one
    // and some legacy / custom GHA flows omit it. Treating it as required
    // would 400 those payloads and trigger GitHub's retry storm; rules
    // with an environment filter naturally won't match an event with no
    // environment (see `matchesEnvironmentFilter`), so the safe path is
    // to pass it through as `undefined` (Copilot review on this PR).
    const rawEnvironment = depPayload.deployment?.environment
    const environment = typeof rawEnvironment === 'string' && rawEnvironment
      ? rawEnvironment
      : undefined

    if (!repoIdentifier || !ref || !sha || !environmentUrl) {
      return res.status(400).json({
        error: 'deployment_status event missing required fields ' +
          '(repository.full_name, deployment.ref, deployment.sha, ' +
          'deployment_status.environment_url)',
      })
    }

    // `deployment.ref` can arrive as either `"refs/heads/main"` or
    // bare `"main"` depending on the deploy platform — normalize to a
    // bare branch for run-history attribution.
    const branch = ref.startsWith('refs/heads/')
      ? ref.slice('refs/heads/'.length)
      : ref

    const workspace = await resolveWorkspaceFromInstallation(installationId, 'deployment_status')
    if (workspace) {
      const matchableEvent: MatchableEvent = {
        provider: 'github',
        repoIdentifier,
        branch,
        sha,
        ...(environment !== undefined ? { environment } : {}),
        environmentUrl,
      }
      const matched = await triggerRuleRepo.findMatches(workspace.workspaceId, {
        provider: 'github',
        repoIdentifier,
        eventType: 'deployment_status',
        ...(environment !== undefined ? { environment } : {}),
      })
      if (matched.length > 0) {
        console.log(
          `[github webhook deployment_status] ${matched.length} rule(s) matched for ` +
          `${repoIdentifier}@${branch} env=${environment} (sha ${sha.slice(0, 8)})`,
        )
        // Fire-and-forget: don't block the 200 response on dispatching.
        // GitHub times out webhooks at ~10 s; dispatching is the
        // slow path (DB writes, orchestrator boot).
        void dispatchMatchedRules(matched, matchableEvent, workspace.workspaceId).catch((err) => {
          console.error('[github webhook deployment_status] dispatchMatchedRules threw:', err)
        })
      }
    }
  } else if (event === 'check_run' && payload.action === 'requested_action') {
    // ── Check Run action button clicked → operator-initiated re-run
    //
    // The Check Run reporter posts action buttons on failure Check Runs
    // ("Re-run failed only", "Re-run all"). When the customer clicks
    // one, GitHub delivers a `check_run` event with
    // `action: 'requested_action'` and the button's stable identifier
    // in `requested_action.identifier`.
    //
    // We resolve the originating OttoTester run from the Check Run id
    // (which was stamped on `TestRun.externalCheckRunId` at run-start),
    // then dispatch a fresh run via the operator-rerun path. Critically
    // we do NOT route through `findMatches` — the operator picked the
    // template by clicking; matching is redundant and would
    // mis-attribute this as a rule-fired dispatch in logs.
    //
    // Best-effort: dispatch failures are logged and swallowed (204
    // returned). Failing the webhook would cause GitHub to retry and
    // produce a duplicate re-run for a single click — much worse than
    // a missed re-run that the operator can click again.
    const checkRunPayload = payload as CheckRunEventPayload
    const installationId = checkRunPayload.installation?.id
    const checkRunId = checkRunPayload.check_run?.id
    const identifier = checkRunPayload.requested_action?.identifier
    if (typeof installationId !== 'number') {
      console.warn('[github webhook check_run] missing installation.id — ignoring')
      return res.status(204).end()
    }
    if (typeof checkRunId !== 'number') {
      console.warn('[github webhook check_run] missing check_run.id — ignoring')
      return res.status(204).end()
    }
    let mode: RerunMode
    if (identifier === RERUN_FAILED_IDENTIFIER) {
      mode = 'failed-only'
    } else if (identifier === RERUN_ALL_IDENTIFIER) {
      mode = 'all'
    } else {
      // An unknown identifier means either a Check Run from a
      // different OttoTester deployment, or a future action we
      // haven't deployed handling for. 204 silently — re-runs are
      // an operator action, not a webhook the customer monitors.
      console.log(
        `[github webhook check_run] unknown requested_action identifier "${identifier}" — ignoring`,
      )
      return res.status(204).end()
    }

    // Resolve the originating run from the Check Run id we stamped
    // at start. The resolver returns workspaceId so the next branch
    // can cross-check tenant identity if we ever surface UI here.
    let originating
    try {
      originating = await findRunByExternalCheckRunId('github', checkRunId)
    } catch (err) {
      console.error(
        '[github webhook check_run] failed to resolve run for checkRunId=%s:', checkRunId,
        err,
      )
      return res.status(204).end()
    }
    if (!originating) {
      // Customer may have clicked a button on a Check Run posted by
      // a different OttoTester environment, or the run was deleted
      // since the Check Run was created. 204 silently.
      console.log(
        `[github webhook check_run] no OttoTester run found for checkRunId=${checkRunId} — ignoring`,
      )
      return res.status(204).end()
    }

    // Defense-in-depth: also resolve the workspace from the GitHub
    // installation and confirm it matches the run's workspaceId. A
    // mismatch would mean the Check Run was posted by one workspace's
    // installation but the originating run belongs to another — a
    // bug somewhere upstream, not something we want to silently
    // service.
    const workspace = await resolveWorkspaceFromInstallation(installationId, 'check_run')
    if (!workspace) {
      console.warn(
        `[github webhook check_run] installation ${installationId} not bound to any workspace — ignoring`,
      )
      return res.status(204).end()
    }
    if (workspace.workspaceId !== originating.workspaceId) {
      console.error(
        `[github webhook check_run] cross-tenant mismatch: ` +
        `installation ${installationId} resolves to workspace ${workspace.workspaceId} ` +
        `but run ${originating.runId} belongs to workspace ${originating.workspaceId} — ignoring`,
      )
      return res.status(204).end()
    }

    console.log(
      `[github webhook check_run] re-run requested for run ${originating.runId} (mode=${mode}, checkRunId=${checkRunId})`,
    )
    // Fire-and-forget — webhook handler returns 204 immediately. The
    // dispatch path catches its own errors and logs.
    void dispatchRerunFromCheckRun(originating.runId, mode).catch((err) => {
      console.error(
        `[github webhook check_run] dispatchRerunFromCheckRun threw for run ${originating!.runId}:`,
        err,
      )
    })
  }

  return res.status(204).end()
})

export default router

// ── Workspace-scoped GitHub routes ─────────────────────────────────────
//
// Mounted at `/api/workspaces/:workspaceId/github` in `index.ts` behind
// `requireWorkspaceMember`. Handlers here can rely on `req.workspaceId`
// being populated and the caller being a verified workspace member.

export const githubWorkspaceScopedRouter = Router({ mergeParams: true })

// ── GET /installations/:installationId/details ─────────────────────────
//
// Returns the normalized GitHub account + repository list for the App
// installation bound to this workspace's GitHub integration.
//
// Security invariant: even though the caller supplies the
// `installationId` directly in the path, the handler verifies that
// the CI integration record in the database links this installationId
// to the caller's workspace before contacting GitHub. Without this
// check, a workspace member who guessed another installation's numeric
// id could read that workspace's repo list — the defense-in-depth
// block here closes that gap regardless of what any upstream caller
// asserts.

// ── GET /installations/:installationId/reauthorize ─────────────────────
//
// Starts a re-authorization flow for an existing installation.
// Unlike `/install` (which starts a fresh install and potentially lets
// the user pick a different account), this endpoint pins the
// `installation_id` in the GitHub redirect URL so GitHub skips the
// install-picker and takes the operator directly to the configure-repos
// page for THAT specific installation.
//
// Same CSRF protection as `/install`: a signed `state` token binds the
// round-trip to (workspaceId, userId) with a 10-minute TTL. The
// `/setup` callback verifies the token on return, so the flow is safe
// even if the redirect URL is intercepted.
//
// Gated by `ciIntegrations.write` (same as `/install`) — only workspace
// admins can mutate which repos the integration can access.

githubWorkspaceScopedRouter.get(
  '/installations/:installationId/reauthorize',
  requireWorkspacePermission('ciIntegrations.write'),
  async (req: Request, res: Response) => {
    try {
      if (!isGitHubAppConfigured()) {
        return res.status(503).json({ error: 'GitHub integration is not configured on this server.' })
      }

      const installationId = Number.parseInt(String(req.params.installationId), 10)
      if (!Number.isInteger(installationId) || installationId <= 0) {
        return res.status(400).json({ error: 'installationId must be a positive integer.' })
      }

      // Defense-in-depth: verify the installation belongs to the caller's
      // workspace before minting a state token for it. Without this check
      // a workspace member could start a re-authorize flow for another
      // workspace's installation (different workspace id, same numeric
      // installationId — numeric id collisions are possible across orgs).
      const integration = await ciIntegrationsRepo.findByGitHubInstallationId(installationId)
      if (!integration || integration.workspaceId !== req.workspaceId) {
        return res.status(403).json({
          error: 'This GitHub installation is not connected to your workspace.',
        })
      }

      const cfg = getGitHubAppConfig()
      const state = signInstallState(req.workspaceId!, req.user!.id, cfg.webhookSecret)
      // Pass `installationId` to `buildInstallUrl` so GitHub appends
      // `installation_id=<id>` to the URL. This is what causes GitHub
      // to skip the account/install picker and jump straight to the
      // configure-repos page for THIS installation.
      const redirectUrl = buildInstallUrl(cfg.slug, state, installationId)
      return res.redirect(redirectUrl)
    } catch (err) {
      console.error('[github] /installations/:installationId/reauthorize failed:', err)
      return res.status(500).json({ error: 'Failed to start the re-authorize flow. Please try again.' })
    }
  },
)

githubWorkspaceScopedRouter.get(
  '/installations/:installationId/details',
  requireWorkspacePermission('ciIntegrations.read'),
  async (req: Request, res: Response) => {
    try {
      if (!isGitHubAppConfigured()) {
        return res.status(503).json({ error: 'GitHub integration is not configured on this server.' })
      }

      const installationId = Number.parseInt(String(req.params.installationId), 10)
      if (!Number.isInteger(installationId) || installationId <= 0) {
        return res.status(400).json({ error: 'installationId must be a positive integer.' })
      }

      // DEFENSE-IN-DEPTH: resolve which workspace owns this installation
      // and reject if it doesn't match the caller's workspace.
      //
      // This is the critical authorization gate — the installation ID in
      // the URL MUST belong to the caller's workspace. A valid session +
      // workspace membership is not sufficient: a member of workspace A
      // must not be able to read the repo list of workspace B's
      // installation by guessing B's numeric installationId.
      const integration = await ciIntegrationsRepo.findByGitHubInstallationId(installationId)
      if (!integration || integration.workspaceId !== req.workspaceId) {
        // Return 403, not 404 — a 404 would confirm the installation id
        // doesn't exist in the DB, which is information we don't want
        // to leak to callers who don't own it.
        return res.status(403).json({
          error: 'This GitHub installation is not connected to your workspace.',
        })
      }

      let installationData: Awaited<ReturnType<typeof getInstallation>>
      try {
        installationData = await getInstallation(installationId)
      } catch (err) {
        // GitHub says the install is gone, before our uninstall webhook has
        // removed the record. Said apart from "couldn't ask", so the card
        // can tell a removed App from GitHub being unreachable. Ownership
        // was checked above, so this confirms nothing to a stranger.
        if ((err as { status?: number })?.status === 404) {
          return res.status(410).json({ error: 'The GitHub App is no longer installed.', reason: 'not_installed' })
        }
        throw err
      }
      return res.json(installationData)
    } catch (err) {
      console.error('[github] /installations/:installationId/details failed:', err)
      // Translate provider errors to a customer-friendly message rather
      // than leaking GitHub API error details to the frontend.
      return res.status(502).json({
        error: 'Unable to fetch installation details from GitHub. Please try again.',
      })
    }
  },
)
