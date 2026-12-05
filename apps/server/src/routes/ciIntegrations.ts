/**
 * `/api/workspaces/:workspaceId/ci-integrations` — CRUD for CI/CD
 * integration records.
 *
 * Mounted alongside other workspace-scoped routes via the standard
 * `requireWorkspaceMember + requireWorkspacePermission('ciIntegrations.write')`
 * chain. Per ADR 0015 + the project's "workspace-scoped routes live
 * at routes/ top-level" rule (not under `admin/`).
 *
 * **A1 scope.** Curl-only — no Settings UI yet. The Integrations tab
 * in `apps/frontend/src/pages/Settings/` ships in PR 3 (Phase A2)
 * and consumes these same endpoints.
 *
 * **Secret handling.** Plaintext secrets accepted on POST/PUT bodies;
 * the schema setter encrypts before persist. GET responses redact
 * the secret to `{ secretSet: true }` so a curl probe + a future UI
 * pull never round-trip an encrypted envelope back to clients. The
 * only sanctioned decryption seam is `decryptCiIntegrationSecret()`
 * in the webhook-delivery layer.
 */
import { Router } from 'express'
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import {
  CI_INTEGRATION_PROVIDERS,
  type ICiIntegration,
  type CiIntegrationProvider,
} from '@server/db/models/CiIntegration.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { hasWorkspacePermission } from '@ottotester/permissions'
import { validateCallbackUrl } from '@server/application/ci/validation.js'
import { disconnectAppSignIn } from '@server/application/issueTracking/index.js'
import { WORKSPACE_GITHUB_APP_SOURCE } from '@server/application/issueTracking/credentialSources.js'

const router = Router({ mergeParams: true })

/** Plaintext-redacted view safe to return on GET. Strips the
 * encrypted envelope and substitutes a boolean indicator so callers
 * can tell a secret is set without seeing its value. Mirrors how
 * the credentials route handles bearer fields. */
function toRedactedView(doc: ICiIntegration): Record<string, unknown> {
  return {
    id: doc._id,
    workspaceId: doc.workspaceId,
    provider: doc.provider,
    callbackUrl: doc.callbackUrl,
    secretSet: Boolean(doc.secret),
    preferences: doc.preferences,
    providerConfig: doc.providerConfig,
    lastUsedAt: doc.lastUsedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}

/** Redacted view + the freshly-generated plaintext secret. Used by
 * the create + rotate endpoints — the only two surfaces where the
 * plaintext is ever returned to the client, and only when the value
 * was produced server-side (auto-gen path on create, rotation path).
 * Mirrors the AccountTokens "fresh token" return shape so the UI can
 * use the same banner pattern. */
function toFreshSecretView(doc: ICiIntegration, plaintextSecret: string): Record<string, unknown> {
  return {
    ...toRedactedView(doc),
    secret: plaintextSecret,
    secretRevealedOnce: true,
  }
}

/** Why a create names `provider: 'github'` in vain. */
const GITHUB_CONNECTS_THROUGH_CONNECT =
  'A GitHub connection is made with Connect GitHub in workspace settings, not through this route.'

/** Why a body sending `providerConfig` is refused. */
const PROVIDER_CONFIG_IS_SERVER_OWNED = "'providerConfig' is set by OttoTester and can't be sent."

/** Validate a write payload (used by POST + PUT). Returns either a
 * sanitized input ready for the repo or a 400-shaped error response.
 *
 * NB: PUT is partial — `provider` is rejected on PUT (changing it
 * would collide with the unique compound), and `secret` is optional
 * (omitting leaves the stored value untouched). POST requires
 * provider + secret. */
function validateWritePayload(
  body: unknown,
  mode: 'create' | 'update',
): { ok: true; input: Partial<ciIntegrationsRepo.CreateCiIntegrationInput> } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'request body must be a JSON object' }
  }
  const b = body as Record<string, unknown>

  // provider
  let provider: CiIntegrationProvider | undefined
  if (mode === 'create') {
    if (typeof b.provider !== 'string') {
      return { ok: false, error: 'provider is required' }
    }
    if (!(CI_INTEGRATION_PROVIDERS as readonly string[]).includes(b.provider)) {
      return {
        ok: false,
        error: `provider must be one of: ${CI_INTEGRATION_PROVIDERS.join(', ')}`,
      }
    }
    provider = b.provider as CiIntegrationProvider
    // A GitHub connection holds a GitHub App install id, which mints tokens
    // for that install's repositories. Only the install callback, after
    // GitHub's redirect, may create one; a body could name anyone's install.
    if (provider === 'github') {
      return { ok: false, error: GITHUB_CONNECTS_THROUGH_CONNECT }
    }
  } else {
    if (b.provider !== undefined) {
      return {
        ok: false,
        error: 'provider is not updatable — delete and recreate to change provider',
      }
    }
  }

  // callbackUrl (required for the webhook provider on create; optional
  // for managed-provider variants which will use their own SDKs).
  // Shared with the v1 trigger's per-trigger callbackUrl override —
  // both paths use the same `validateCallbackUrl` predicate so a
  // valid URL on one is a valid URL on the other.
  let callbackUrl: string | undefined
  if (b.callbackUrl !== undefined) {
    const v = validateCallbackUrl(b.callbackUrl)
    if (!v.ok) return { ok: false, error: v.error }
    callbackUrl = v.url
  }
  if (mode === 'create' && provider === 'webhook' && !callbackUrl) {
    return { ok: false, error: 'callbackUrl is required when provider is webhook' }
  }

  // secret (optional on both create + update). On create, omitting it
  // asks the server to auto-generate (the new flow used by the UI).
  // The route handler below tracks whether the secret was server-
  // supplied so it can return the plaintext exactly once in that case.
  let secret: string | undefined
  if (b.secret !== undefined) {
    if (typeof b.secret !== 'string' || b.secret.length === 0) {
      return { ok: false, error: 'secret must be a non-empty string when supplied' }
    }
    secret = b.secret
  }

  // preferences
  let preferences: { fireStartedEvent?: boolean } | undefined
  if (b.preferences !== undefined) {
    if (!b.preferences || typeof b.preferences !== 'object') {
      return { ok: false, error: 'preferences must be an object when supplied' }
    }
    const p = b.preferences as Record<string, unknown>
    preferences = {}
    if (p.fireStartedEvent !== undefined) {
      if (typeof p.fireStartedEvent !== 'boolean') {
        return { ok: false, error: 'preferences.fireStartedEvent must be a boolean' }
      }
      preferences.fireStartedEvent = p.fireStartedEvent
    }
  }

  // providerConfig is never the caller's. Its one field in use is the
  // GitHub App install id, which only the install callback writes; no other
  // provider reads anything from it. Accepting it here let any workspace
  // admin point their connection at another customer's install, so a body
  // carrying it is refused outright rather than filtered.
  if (b.providerConfig !== undefined) {
    return { ok: false, error: PROVIDER_CONFIG_IS_SERVER_OWNED }
  }

  return {
    ok: true,
    input: {
      ...(provider !== undefined ? { provider } : {}),
      ...(callbackUrl !== undefined ? { callbackUrl } : {}),
      ...(secret !== undefined ? { secret } : {}),
      ...(preferences !== undefined ? { preferences } : {}),
    },
  }
}

// ── Routes ─────────────────────────────────────────────────────────────

// List integrations for the workspace.
router.get('/', requireWorkspacePermission('ciIntegrations.read'), async (req, res) => {
  try {
    const docs = await ciIntegrationsRepo.listByWorkspace(req.workspaceId!)
    res.json(docs.map(toRedactedView))
  } catch (err) {
    console.error('[ci-integrations] list failed:', err)
    res.status(500).json({ error: 'failed to list CI integrations' })
  }
})

// Get a single integration.
router.get('/:id', requireWorkspacePermission('ciIntegrations.read'), async (req, res) => {
  try {
    const doc = await ciIntegrationsRepo.findOneByIdInWorkspace(
      String(req.params.id),
      req.workspaceId!,
    )
    if (!doc) return res.status(404).json({ error: 'CI integration not found' })
    res.json(toRedactedView(doc))
  } catch (err) {
    console.error('[ci-integrations] get failed:', err)
    res.status(500).json({ error: 'failed to fetch CI integration' })
  }
})

// Create a new integration. When `secret` is omitted from the body,
// the server auto-generates a fresh 32-byte base64url key and returns
// it ONCE in the response (the only time the plaintext is visible
// post-create — subsequent GETs redact). When `secret` is supplied,
// the response uses the redacted view since the caller already knows
// the plaintext.
router.post('/', requireWorkspacePermission('ciIntegrations.write'), async (req, res) => {
  try {
    const validated = validateWritePayload(req.body, 'create')
    if (!validated.ok) return res.status(400).json({ error: validated.error })

    // Enforce unique (workspaceId, provider) BEFORE attempting the
    // insert so the failure mode is a clean 409 instead of a Mongo
    // duplicate-key error bubbling up. The unique index is still the
    // ultimate guard against a race.
    const existing = await ciIntegrationsRepo.findOneByWorkspaceAndProvider(
      req.workspaceId!,
      validated.input.provider!,
    )
    if (existing) {
      return res.status(409).json({
        error: 'integration already exists for this workspace+provider',
        message: `One CI integration per provider per workspace. PUT /api/workspaces/${req.workspaceId}/ci-integrations/${existing._id} to update.`,
      })
    }

    const callerSuppliedSecret = validated.input.secret
    const plaintextSecret = callerSuppliedSecret ?? ciIntegrationsRepo.generateSecret()
    const doc = await ciIntegrationsRepo.create({
      workspaceId: req.workspaceId!,
      provider: validated.input.provider!,
      callbackUrl: validated.input.callbackUrl,
      secret: plaintextSecret,
      preferences: validated.input.preferences,
    })
    // Only return the plaintext when WE generated it — if the caller
    // supplied it via the body, they already know it; echoing back
    // would be an unnecessary leak risk in middleboxes / logs.
    if (!callerSuppliedSecret) {
      // Don't let browsers, proxies, or shared caches retain the
      // plaintext envelope. Matches the precedent in
      // `routes/admin/rag.ts` for sensitive-response no-store.
      res.set('Cache-Control', 'no-store')
    }
    res.status(201).json(
      callerSuppliedSecret
        ? toRedactedView(doc)
        : toFreshSecretView(doc, plaintextSecret),
    )
  } catch (err) {
    console.error('[ci-integrations] create failed:', err)
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: `failed to create CI integration: ${msg}` })
  }
})

// Rotate the integration's HMAC secret. Single-endpoint rotation:
// generates a fresh server-side secret + immediately replaces the
// stored encrypted envelope. Returns the new plaintext ONCE; the
// customer is responsible for receiver-side cutover (adding the new
// secret to their verifier alongside the old before clicking
// rotate, then removing the old after this call returns). Matches
// the GitHub / AWS / Twilio rotation contract; server-side
// dual-signing overlap is a future enhancement.
router.post('/:id/rotate-secret', requireWorkspacePermission('ciIntegrations.write'), async (req, res) => {
  try {
    const result = await ciIntegrationsRepo.rotateSecret(
      String(req.params.id),
      req.workspaceId!,
    )
    if (!result) return res.status(404).json({ error: 'CI integration not found' })
    // Same no-store as the auto-gen create path — plaintext leaves the
    // server here for the first and only time.
    res.set('Cache-Control', 'no-store')
    res.json(toFreshSecretView(result.doc, result.plaintextSecret))
  } catch (err) {
    console.error('[ci-integrations] rotate-secret failed:', err)
    res.status(500).json({ error: 'failed to rotate CI integration secret' })
  }
})

// Update an existing integration (partial; `secret` omitted leaves it
// untouched; `provider` cannot be changed).
router.put('/:id', requireWorkspacePermission('ciIntegrations.write'), async (req, res) => {
  try {
    const validated = validateWritePayload(req.body, 'update')
    if (!validated.ok) return res.status(400).json({ error: validated.error })

    const doc = await ciIntegrationsRepo.updateOneByIdInWorkspace(
      String(req.params.id),
      req.workspaceId!,
      validated.input,
    )
    if (!doc) return res.status(404).json({ error: 'CI integration not found' })
    res.json(toRedactedView(doc))
  } catch (err) {
    console.error('[ci-integrations] update failed:', err)
    res.status(500).json({ error: 'failed to update CI integration' })
  }
})

// Delete an integration. Hard-delete — no soft-delete lifecycle (these
// are trust-boundary credentials; delete means delete). In-flight
// webhook outbox rows survive because they carry snapshotted URL +
// secret.
// ── DELETE /github ─────────────────────────────────────────────────────
//
// Disconnect GitHub from the workspace: the issue trackers signed in through
// the App, then the App install record. Each step is skipped when its record
// is already gone, so a disconnect that failed halfway finishes on a retry,
// and one with nothing left still succeeds. Trackers go first: if the second
// step fails, nothing is left reading issues through an install that the
// screen would no longer show. A tracker signed in with a token is kept.
// Refused with 409, deleting nothing, while an app's issue source reads
// through a tracker the App signs in.
// Registered before `/:id`, which would otherwise read "github" as an id.
async function disconnectGitHub(workspaceId: string, installId: string | null) {
  const trackers = await disconnectAppSignIn(workspaceId, WORKSPACE_GITHUB_APP_SOURCE)
  if (trackers.status === 'inUse') return trackers
  const install = installId === null ? await ciIntegrationsRepo.findOneByWorkspaceAndProvider(workspaceId, 'github') : null
  const id = installId ?? (install ? String(install._id) : null)
  const installRemoved = id ? await ciIntegrationsRepo.deleteOneByIdInWorkspace(id, workspaceId) : false
  return { status: 'removed' as const, trackersRemoved: trackers.removed, installRemoved }
}

router.delete(
  '/github',
  requireWorkspacePermission('ciIntegrations.write'),
  requireWorkspacePermission('issueTrackers.write'),
  async (req, res) => {
    try {
      const result = await disconnectGitHub(req.workspaceId!, null)
      if (result.status === 'inUse') return res.status(409).json({ error: result.message, apps: result.apps })
      res.json({ success: true, trackersRemoved: result.trackersRemoved, installRemoved: result.installRemoved })
    } catch (err) {
      console.error('[ci-integrations] github disconnect failed:', err)
      res.status(500).json({ error: 'failed to disconnect GitHub' })
    }
  },
)

// Deleting the GitHub App install record by id takes the same path as the
// GitHub disconnect, so the trackers that sign in through it can't be left
// signing in through nothing, or an app's source cut off. That path removes
// trackers, so it asks for the tracker permission too, as the GitHub
// disconnect does. Other records need only the CI one.
router.delete('/:id', requireWorkspacePermission('ciIntegrations.write'), async (req, res) => {
  try {
    const id = String(req.params.id)
    const workspaceId = req.workspaceId!
    const record = await ciIntegrationsRepo.findOneByIdInWorkspace(id, workspaceId)
    if (!record) return res.status(404).json({ error: 'CI integration not found' })
    if (record.provider === 'github') {
      if (!hasWorkspacePermission(req.workspaceRole, 'issueTrackers.write')) {
        return res.status(403).json({
          error: `Workspace role '${req.workspaceRole}' cannot perform 'issueTrackers.write'`,
          action: 'issueTrackers.write',
        })
      }
      const result = await disconnectGitHub(workspaceId, id)
      if (result.status === 'inUse') return res.status(409).json({ error: result.message, apps: result.apps })
      if (!result.installRemoved) return res.status(404).json({ error: 'CI integration not found' })
      return res.json({ success: true })
    }
    const deleted = await ciIntegrationsRepo.deleteOneByIdInWorkspace(id, workspaceId)
    if (!deleted) return res.status(404).json({ error: 'CI integration not found' })
    res.json({ success: true })
  } catch (err) {
    console.error('[ci-integrations] delete failed:', err)
    res.status(500).json({ error: 'failed to delete CI integration' })
  }
})

export default router
