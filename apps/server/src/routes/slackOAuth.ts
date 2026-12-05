/**
 * `/api/slack/oauth/callback` — Slack OAuth v2 callback handler.
 *
 * Mounted at a fixed path that does NOT carry a `:workspaceId` URL
 * param, because Slack hits a single registered redirect URI for
 * every install. The `workspaceId` rides in the signed state token
 * instead — that's the authorization seam.
 *
 * Three failure modes the handler distinguishes:
 *   1. User clicked Cancel on Slack's side → Slack redirects back
 *      with `error=access_denied` and no `code`. We surface this as
 *      a clean redirect back to the empty state with `?slackCancelled=1`
 *      so the frontend can render NO error toast (per the design's
 *      "clean return to empty state, no error noise").
 *   2. State token forged / expired / cross-user → 400. The state
 *      verification is the CSRF gate; without it a crafted link
 *      could bind an attacker's Slack install to a victim's
 *      workspace.
 *   3. Slack `oauth.v2.access` rejected the code (rare — race
 *      between Slack issuing the code and our exchange) → redirect
 *      with `error=` + Slack's `error_description` so the frontend
 *      can surface it verbatim with a "Try again" affordance.
 *
 * Auth shape: NO workspace gate at this URL — anyone who completes a
 * valid OAuth round-trip can hit this. The state token verifies (a)
 * the workspaceId was known to our backend, (b) the original user is
 * the one completing the round-trip, and (c) the request hasn't
 * expired. Defense in depth: after the state verifies, we
 * re-validate session + workspace-context inline so a session
 * expiring mid-OAuth fails gracefully rather than persisting an
 * install bound to a stale user.
 */
import { Router } from 'express'
import { actionRolesWorkspace } from '@ottotester/permissions'
import {
  requireSession,
} from '@server/infrastructure/auth/middleware.js'
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import * as slackInstalls from '@server/domain/slack/installs/index.js'
import {
  isSlackConfigured,
  verifySlackOAuthState,
  peekSlackOAuthStateWorkspaceId,
  exchangeOAuthCode,
} from '@server/infrastructure/slack/index.js'

const router = Router()

/** May this user still change the workspace's Slack connection
 * (`chatIntegrations.write`)? Starting the flow already required it, but
 * the role can change in the minutes before Slack sends the person back,
 * so the callback asks again before it saves anything. The role is
 * resolved the way `requireWorkspaceMember` does it; that middleware
 * can't run here because the workspace id arrives in the signed state,
 * not the path. Same shape as `canWriteCiIntegrations` in the GitHub
 * routes, which checks the CI permission. */
async function canWriteChatIntegrations(userId: string, workspaceId: string): Promise<boolean> {
  const orgs = await listOrgsForUser(userId)
  if (orgs.length === 0) return false
  const activeWorkspaces = await listWorkspacesInOrgs(orgs.map((o) => o._id))
  const roles = await resolveWorkspaceRolesForUser(userId, orgs, activeWorkspaces)
  const role = roles[workspaceId]
  return Boolean(role) && actionRolesWorkspace('chatIntegrations.write').includes(role)
}

/** Build the URL the frontend lands on after a successful install.
 * Frontend uses the `install` query param to fetch the channel list
 * and pre-render the picker. The channel-picker route lives at
 * `workspace/notifications/slack/channels` — the sub-path was kept
 * specifically for this OAuth flow even though the parent
 * `workspace/notifications` page was retired. */
function pickerUrlOnSuccess(
  workspaceId: string,
  installId: string,
): string {
  const base = frontendBaseUrl()
  // workspaceId is encoded for the same defensive reason as the
  // GitHub helper — peek helpers already
  // validate but encoding closes the loop end-to-end.
  return `${base}/workspaces/${encodeURIComponent(workspaceId)}/settings/workspace/notifications/slack/channels?install=${encodeURIComponent(installId)}`
}

/** Build the URL the frontend lands on for the post-OAuth error
 * surface: back to the consolidated Integrations tab with a
 * `slackError` query param carrying Slack's verbatim description (or
 * our own marker). The frontend renders an inline toast + a "Try
 * again" affordance keyed on the error code.
 *
 * This URL used to point at the standalone Notifications tab
 * (`workspace/notifications`). After the consolidation the workspace
 * Integrations tab carries both providers' connection lifecycle, so
 * Slack OAuth callbacks now land there directly. Old in-flight
 * callbacks emitted before this ship still resolve correctly via the
 * `workspace/notifications` → `workspace/integrations` alias in
 * `App.tsx` (which preserves the sibling search string via
 * `RedirectWithSearch`). */
function integrationsUrlOnError(
  workspaceId: string,
  errorCode: string,
  description?: string,
): string {
  const base = frontendBaseUrl()
  // workspaceId is encoded defensively — see pickerUrlOnSuccess
  // above for the rationale.
  const url = new URL(
    `${base}/workspaces/${encodeURIComponent(workspaceId)}/settings/workspace/integrations`,
  )
  url.searchParams.set('slackError', errorCode)
  if (description) url.searchParams.set('slackErrorDescription', description)
  return url.toString()
}

/** Build the URL for the clean-cancel landing. No error param — the
 * frontend renders the empty state without surfacing noise. Same
 * destination swap as `integrationsUrlOnError` above. */
function integrationsUrlOnCancel(workspaceId: string): string {
  const base = frontendBaseUrl()
  return `${base}/workspaces/${encodeURIComponent(workspaceId)}/settings/workspace/integrations?slackCancelled=1`
}

/** Workspace-less fallback for callback failures we can't pin to a
 * workspace. Mirrors the GitHub fallback path: the frontend
 * renders a generic error surface and provides a CTA back to the
 * user's default workspace. */
function integrationsFallbackUrl(status: string): string {
  return `${frontendBaseUrl()}/integrations-error?code=${encodeURIComponent(status)}`
}

/** Resolve the best target for an error redirect given an optional
 * workspaceId — same shape as the GitHub route. The workspaceId is
 * treated as a routing hint only; nothing downstream of this redirect
 * grants authorization based on it. */
function resolveErrorRedirect(
  workspaceId: string | null | undefined,
  status: string,
): string {
  return workspaceId
    ? integrationsUrlOnError(workspaceId, status)
    : integrationsFallbackUrl(status)
}

// ── GET /api/slack/oauth/callback ──────────────────────────────────────

router.get('/callback', requireSession, async (req, res) => {
  const rawState = typeof req.query.state === 'string' ? req.query.state : undefined
  let resolvedWorkspaceId: string | null = null
  try {
    if (!isSlackConfigured()) {
      // Server has no Slack credentials. Peek the state body for a
      // workspaceId so we can still land the user on the
      // notifications tab with a banner rather than a bare 503.
      // Worst case the peek fails and we fall back to the generic
      // error landing.
      return res.redirect(
        resolveErrorRedirect(
          peekSlackOAuthStateWorkspaceId(rawState),
          'error-not-configured',
        ),
      )
    }
    const verified = verifySlackOAuthState(rawState)
    if (!verified) {
      // Forged, expired, or wrong-secret state. The state value can't
      // be trusted as authorization, but it can be peeked for a
      // workspaceId to route the friendly redirect — strictly a
      // routing hint, not an authorization assertion.
      return res.redirect(
        resolveErrorRedirect(
          peekSlackOAuthStateWorkspaceId(rawState),
          'error-expired-state',
        ),
      )
    }
    resolvedWorkspaceId = verified.workspaceId

    // Defense in depth: the state authenticated that THIS user
    // started the flow, but a session expiring mid-flow (rare —
    // 10-minute window — but possible on a long lunch break) would
    // produce a successful install bound to a stale user. The
    // requireSession gate above already 401s on no-session; this
    // check confirms the session is for the same user the state
    // names.
    if (verified.userId !== req.user!.id) {
      return res.redirect(
        integrationsUrlOnError(resolvedWorkspaceId, 'error-user-mismatch'),
      )
    }

    // Only a workspace admin may connect Slack. Checked again here, before
    // the code is exchanged, so a person whose role changed mid-flow saves
    // nothing.
    if (!(await canWriteChatIntegrations(req.user!.id, resolvedWorkspaceId))) {
      return res.redirect(
        integrationsUrlOnError(resolvedWorkspaceId, 'error-missing-permission'),
      )
    }

    // Slack on Cancel: `error=access_denied`, no `code`. Redirect to
    // the empty state with a marker the frontend reads to NOT show
    // an error toast.
    if (typeof req.query.error === 'string' && req.query.error) {
      const description =
        typeof req.query.error_description === 'string'
          ? req.query.error_description
          : undefined
      if (req.query.error === 'access_denied') {
        return res.redirect(integrationsUrlOnCancel(resolvedWorkspaceId))
      }
      return res.redirect(
        integrationsUrlOnError(
          resolvedWorkspaceId,
          String(req.query.error),
          description,
        ),
      )
    }

    const code = typeof req.query.code === 'string' ? req.query.code : ''
    if (!code) {
      return res.redirect(
        integrationsUrlOnError(
          resolvedWorkspaceId,
          'missing_code',
          'Slack returned no authorization code.',
        ),
      )
    }

    // Exchange the code. The infrastructure client throws on any
    // Slack-side error response; surface Slack's `error_description`
    // verbatim through the redirect's query param so the frontend's
    // "Try again" affordance can show what Slack said.
    let exchanged: Awaited<ReturnType<typeof exchangeOAuthCode>>
    try {
      exchanged = await exchangeOAuthCode(code)
    } catch (err) {
      const slackErr =
        (err as { data?: { error?: string; error_description?: string } } | undefined)?.data
      const errorCode = slackErr?.error ?? 'oauth_exchange_failed'
      const errorDescription =
        slackErr?.error_description ??
        (err instanceof Error ? err.message : String(err))
      return res.redirect(
        integrationsUrlOnError(resolvedWorkspaceId, errorCode, errorDescription),
      )
    }

    // Persist via the repository's upsert path — a reinstall of the
    // same Slack team rotates the token in place, keeping the same
    // SlackInstall row id so child SlackIntegration rows stay linked.
    const install = await auditedAction(
      {
        action: AUDIT_ACTIONS.slack.installed,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.slack_install,
        targetId: '', // captureAfter
        meta: {
          slackTeamId: exchanged.teamId,
          slackTeamName: exchanged.teamName,
          slackTeamDomain: exchanged.teamDomain,
          scope: exchanged.scope,
        },
      },
      () =>
        slackInstalls.upsertByWorkspaceAndTeam({
          workspaceId: resolvedWorkspaceId!,
          slackTeamId: exchanged.teamId,
          slackTeamName: exchanged.teamName,
          slackTeamDomain: exchanged.teamDomain,
          botToken: exchanged.accessToken,
          botUserId: exchanged.botUserId,
          scopes: exchanged.scope ? exchanged.scope.split(',') : [],
          installedBy: req.user!.id,
        }),
      (row) => ({ installId: row._id }),
    )

    return res.redirect(pickerUrlOnSuccess(resolvedWorkspaceId, install._id))
  } catch (err) {
    console.error('[slack] /callback failed:', err)
    // Three landing tiers, in preference order:
    //   1. Verified workspaceId in hand → preserve the legacy behavior
    //      of echoing the verbatim error message as `slackErrorDescription`.
    //      Only safe at this tier because the verified state proves
    //      the user actually owns the flow; surfacing the underlying
    //      message to anyone else would leak internals.
    //   2. Unverified peek workspaceId → route to the notifications
    //      tab with the SAME `error-unknown` code the workspace-less
    //      path emits, WITHOUT the verbatim description. The
    //      workspaceId here is a routing hint; we don't trust it
    //      enough to ship internal error detail through it.
    //   3. No workspaceId at all → workspace-less fallback landing.
    if (resolvedWorkspaceId) {
      return res.redirect(
        integrationsUrlOnError(
          resolvedWorkspaceId,
          'internal_error',
          err instanceof Error ? err.message : String(err),
        ),
      )
    }
    const peekedWorkspaceId = peekSlackOAuthStateWorkspaceId(rawState)
    if (peekedWorkspaceId) {
      return res.redirect(integrationsUrlOnError(peekedWorkspaceId, 'error-unknown'))
    }
    return res.redirect(integrationsFallbackUrl('error-unknown'))
  }
})

export default router
