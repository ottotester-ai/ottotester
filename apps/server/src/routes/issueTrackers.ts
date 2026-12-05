/**
 * `/api/workspaces/:workspaceId/issue-trackers` — connect + discovery for
 * **inbound** issue-tracker connections (Jira, ...) that apps bind to for
 * requirement/defect coverage.
 *
 * Workspace-scoped, so it lives at `routes/` top-level (not under
 * `admin/`) per the project's trust-boundary convention. `requireWorkspace
 * Member` is applied once at the mount in `index.ts`; each handler adds the
 * per-action gate `requireWorkspacePermission('issueTrackers.<read|write>')`
 * — admin-only, matching `ciIntegrations` (connecting stores a workspace-
 * wide provider token).
 *
 * **Secret handling.** The submitted credential map (Jira: base URL +
 * email + API token) is validated against the live tracker BEFORE persist
 * (stage-1), then the token is stored encrypted by the model setter. A
 * secret is required only when the tracker's descriptor lists one; the
 * service enforces that, so connect, update and re-check here need no
 * per-tracker branch. GET
 * responses use the domain's redacted view (`hasSecret`, never the token).
 * The decrypt seam is the application service, invoked only at the moment
 * it authenticates a request — never on a response path.
 *
 * The connect / validate / discovery orchestration (resolve a stored
 * connection → decrypt → dispatch to the provider adapter) lives in
 * `application/issueTracking`; this router is a thin HTTP mapping over it.
 */
import { Router } from 'express'
import * as issueTrackersRepo from '@server/domain/issueTrackers/index.js'
import * as issueTrackerService from '@server/application/issueTracking/index.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'

const router = Router({ mergeParams: true })

/** Pull a `Record<string,string>` from a request body field, or `null`
 * when it isn't a plain object of string values. */
function asStringMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') return null
    out[k] = v
  }
  return out
}

// ── Providers (static descriptor list — drives the connect UI) ────────────

// The inbound providers a user can connect + their credential schema, so
// the frontend renders the provider picker + per-provider sub-form without
// hard-coding any provider's fields. MUST be registered before `/:id` so
// "providers" isn't captured as an id.
//
// Open to every workspace member (the mount's `requireWorkspaceMember` still
// applies), not just `issueTrackers.read` holders: the list is the
// product's own static description of each tracker (name, logo, nouns,
// form labels) and holds nothing about this workspace or its secrets. Every
// screen that names a tracker reads it, including ones a tester sees, such
// as the badge on a test suggested from an issue.
router.get('/providers', (_req, res) => {
  res.json(issueTrackerService.listProviders())
})

// ── Connection CRUD ───────────────────────────────────────────────────────

// List the workspace's connections (redacted — never the token).
router.get('/', requireWorkspacePermission('issueTrackers.read'), async (req, res) => {
  try {
    const docs = await issueTrackersRepo.listByWorkspace(req.workspaceId!)
    res.json(docs.map(issueTrackersRepo.toRedactedView))
  } catch (err) {
    console.error('[issue-trackers] list failed:', err)
    res.status(500).json({ error: 'failed to list issue-tracker connections' })
  }
})

// Get a single connection (redacted).
router.get('/:id', requireWorkspacePermission('issueTrackers.read'), async (req, res) => {
  try {
    const doc = await issueTrackersRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!doc) return res.status(404).json({ error: 'issue-tracker connection not found' })
    res.json(issueTrackersRepo.toRedactedView(doc))
  } catch (err) {
    console.error('[issue-trackers] get failed:', err)
    res.status(500).json({ error: 'failed to fetch issue-tracker connection' })
  }
})

// Connect a tracker: validate the credentials (stage 1) then persist.
// Body: `{ provider, signIn?, credentials: { <credentialSchema fields> } }`.
// `signIn` ('app' | 'token') picks the way in for a tracker that offers
// both; absent means its default. Fields the chosen way doesn't take are
// refused with a 400.
router.post('/', requireWorkspacePermission('issueTrackers.write'), async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    if (typeof body.provider !== 'string') {
      return res.status(400).json({ error: 'provider is required' })
    }
    const credentials = asStringMap(body.credentials)
    if (!credentials) {
      return res.status(400).json({ error: 'credentials must be an object of string values' })
    }
    if (body.signIn !== undefined && body.signIn !== 'app' && body.signIn !== 'token') {
      return res.status(400).json({ error: "signIn must be 'app' or 'token'" })
    }

    const outcome = await issueTrackerService.connect(req.workspaceId!, body.provider, credentials, body.signIn)
    switch (outcome.status) {
      case 'unsupported':
        return res.status(400).json({ error: outcome.message })
      case 'exists':
        return res.status(409).json({
          error: 'a connection already exists for this workspace and provider',
          message: 'One connection per provider per workspace — update the existing one instead.',
        })
      case 'invalid':
        // Not persisted. Typed reason so the UI shows a specific message.
        return res.status(422).json(outcome.validation)
      case 'created':
        return res.status(201).json(outcome.connection)
    }
  } catch (err) {
    console.error('[issue-trackers] connect failed:', err)
    res.status(500).json({ error: 'failed to connect issue tracker' })
  }
})

// Re-validate a stored connection (stage 1). Always 200 with the typed
// result when the connection exists; 404 when it doesn't.
router.post('/:id/validate', requireWorkspacePermission('issueTrackers.write'), async (req, res) => {
  try {
    const result = await issueTrackerService.revalidate(String(req.params.id), req.workspaceId!)
    if (result === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    res.json(result)
  } catch (err) {
    console.error('[issue-trackers] validate failed:', err)
    res.status(500).json({ error: 'failed to validate issue-tracker connection' })
  }
})

// Update a connection's credentials (rotate the token / change base URL).
// Re-validates the merged credentials before persisting. Body:
// `{ credentials: { <fields to change> } }`.
router.patch('/:id', requireWorkspacePermission('issueTrackers.write'), async (req, res) => {
  try {
    const credentials = asStringMap((req.body ?? {}).credentials)
    if (!credentials) {
      return res.status(400).json({ error: 'credentials must be an object of string values' })
    }
    const outcome = await issueTrackerService.updateCredentials(
      String(req.params.id),
      req.workspaceId!,
      credentials,
    )
    if (outcome === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    switch (outcome.status) {
      case 'unsupported':
        return res.status(400).json({ error: outcome.message })
      case 'invalid':
        return res.status(422).json(outcome.validation)
      case 'conflict':
        return res.status(409).json({ error: outcome.message })
      case 'updated':
        return res.json(outcome.connection)
      default:
        // 'created' / 'exists' aren't reachable from an update.
        return res.status(500).json({ error: 'unexpected update outcome' })
    }
  } catch (err) {
    console.error('[issue-trackers] update failed:', err)
    res.status(500).json({ error: 'failed to update issue-tracker connection' })
  }
})

// Move a connection that signs in with a typed-in token onto the app
// install. Checks the install first; on success the stored token is
// deleted and the connection keeps its id, so apps' saved sources stay.
// Body: `{ signIn: 'app' }`, the only move offered.
router.post('/:id/sign-in', requireWorkspacePermission('issueTrackers.write'), async (req, res) => {
  try {
    if ((req.body ?? {}).signIn !== 'app') {
      return res.status(400).json({ error: "signIn must be 'app'" })
    }
    const outcome = await issueTrackerService.switchToApp(String(req.params.id), req.workspaceId!)
    if (outcome === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    switch (outcome.status) {
      case 'unsupported':
        return res.status(400).json({ error: outcome.message })
      case 'invalid':
        return res.status(422).json(outcome.validation)
      case 'conflict':
        return res.status(409).json({ error: outcome.message })
      case 'updated':
        return res.json(outcome.connection)
      default:
        return res.status(500).json({ error: 'unexpected sign-in outcome' })
    }
  } catch (err) {
    console.error('[issue-trackers] sign-in switch failed:', err)
    res.status(500).json({ error: 'failed to change how the connection signs in' })
  }
})

// Delete a connection. Hard-delete (trust-boundary credential). Refused with
// 409 while an app's issue source reads through the connection, naming those
// apps; nothing is deleted then.
router.delete('/:id', requireWorkspacePermission('issueTrackers.write'), async (req, res) => {
  try {
    const result = await issueTrackerService.disconnectConnection(String(req.params.id), req.workspaceId!)
    if (result.status === 'notFound') return res.status(404).json({ error: 'issue-tracker connection not found' })
    if (result.status === 'inUse') return res.status(409).json({ error: result.message, apps: result.apps })
    res.json({ success: true })
  } catch (err) {
    console.error('[issue-trackers] delete failed:', err)
    res.status(500).json({ error: 'failed to delete issue-tracker connection' })
  }
})

// ── Discovery ─────────────────────────────────────────────────────────────
// Read the tracker's projects / issue types / content fields for the bind
// UI. A missing connection is 404; any upstream adapter failure (host
// unreachable, or an error response like 401/403/500, or the pagination
// guard tripping) is 502 — distinct from an empty-but-valid result.

router.get('/:id/projects', requireWorkspacePermission('issueTrackers.read'), async (req, res) => {
  try {
    const projects = await issueTrackerService.listProjects(String(req.params.id), req.workspaceId!)
    if (projects === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    res.json(projects)
  } catch (err) {
    console.error('[issue-trackers] listProjects failed:', err)
    res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

router.get(
  '/:id/projects/:projectKey/issue-types',
  requireWorkspacePermission('issueTrackers.read'),
  async (req, res) => {
    try {
      const types = await issueTrackerService.listProjectIssueTypes(
        String(req.params.id),
        req.workspaceId!,
        String(req.params.projectKey),
      )
      if (types === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
      res.json(types)
    } catch (err) {
      console.error('[issue-trackers] listProjectIssueTypes failed:', err)
      res.status(502).json({ error: 'the issue tracker request failed' })
    }
  },
)

router.get(
  '/:id/projects/:projectKey/fields',
  requireWorkspacePermission('issueTrackers.read'),
  async (req, res) => {
    try {
      const fields = await issueTrackerService.listProjectFields(
        String(req.params.id),
        req.workspaceId!,
        [String(req.params.projectKey)],
      )
      if (fields === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
      res.json(fields)
    } catch (err) {
      console.error('[issue-trackers] listProjectFields failed:', err)
      res.status(502).json({ error: 'the issue tracker request failed' })
    }
  },
)

export default router
