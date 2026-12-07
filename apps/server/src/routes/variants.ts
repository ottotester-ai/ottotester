import { Router } from 'express'
import { v4 as uuid } from 'uuid'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { scanVariantUrl } from '@server/application/agents/scanner.js'
import {
  accountScanUsage,
  requireScanCredits,
  rescanAndWait,
  scanBilling,
  startVariantRescan,
  SCAN_FAILURE,
} from '@server/application/agents/variantScan.js'
import { SsrfBlockedError } from '@server/infrastructure/urlFetch/index.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
// Import PlanError from its own module, not planCapacity.js — the latter
// transitively compiles the plan-capacity Mongoose models, which would
// need mocking in every route test that imports this router.
import { resolveFavicon } from '@server/infrastructure/web/favicon.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { assertCanDeleteCiProtected } from '@server/routes/ciProtectedGuard.js'
import * as slackChannelRoutingRules from '@server/domain/slack/routingRules/index.js'
import { createDefaultRunTemplates } from '@server/domain/variants/variantOnCreate.js'
import { resolveMaxTestCasesHardCap } from '@server/application/budgets/resolver.js'
import {
  APP_SLACK_EVENT_SUBSCRIPTIONS,
  type AppSlackEventSubscription,
} from '@server/domain/applications/applicationRepository.js'
import type { IVariantNotificationOverride } from '@server/domain/variants/variantRepository.js'
import { resolveVariantSlackChannels } from '@server/application/notifications/resolveSlackChannel.js'
import { listWorkspaceSlackChannels } from '@server/application/notifications/workspaceSlackChannels.js'
import { entitlement } from '@server/application/entitlement/index.js'
// From `refusal.js` rather than the port index: this only renders the
// shape, and the index would pull the implementation in.
import { PlanError } from '@server/application/entitlement/refusal.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'
import { findReferenceProblem } from '@server/application/access/workspaceReferences.js'

const router = Router({ mergeParams: true })

// Get all variants for an application.
//
// Archive filter (referential integrity):
//   default            → active only
//   ?archived=true     → archived only (Archived tab)
//   ?archived=all      → active + archived (admin tooling)
router.get('/', async (req, res) => {
  try {
    const { applicationId, archived } = req.query
    const archivedParam = typeof archived === 'string' ? archived : undefined
    const common = {
      workspaceId: req.workspaceId!,
      applicationId: applicationId ? String(applicationId) : undefined,
    }
    const variants = archivedParam === 'true'
      ? await variantRepo.listArchivedByWorkspace(common)
      : await variantRepo.listByWorkspace({ ...common, includeArchived: archivedParam === 'all' })
    res.json(variants)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch variants' })
  }
})

// Get single variant
router.get('/:id', async (req, res) => {
  try {
    const variant = await variantRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!variant) {
      return res.status(404).json({ error: 'Variant not found' })
    }
    res.json(variant)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch variant' })
  }
})

// Create variant
router.post('/', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    // The scan state is the server's: a caller who could write it could
    // clear another scan's claim. The repository refuses it too.
    const serverOwned = variantRepo.serverOwnedFieldIn(req.body)
    if (serverOwned) return res.status(400).json({ error: `'${serverOwned}' is set by OttoTester and can't be sent.` })
    // A run on this variant uses its app's tests and repository, so the
    // app must be this workspace's.
    const problem = await findReferenceProblem(req.workspaceId!, { applicationId: req.body.applicationId })
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const icon = req.body.icon || await resolveFavicon(req.body.baseUrl)
    const variant = await variantRepo.create({
      ...req.body,
      // Always the server's own id, whatever the body says. A variant's
      // logins, hints, tests and runs are keyed by its id and outlive a
      // variant deleted for good, so a new variant given an old id, in any
      // workspace, would inherit them.
      _id: uuid(),
      workspaceId: req.workspaceId!,
      icon,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    // Auto-create the three default RunTemplates bound to this variant.
    // Best-effort: failures are logged
    // but do not tank the 201 — the variant is already committed and
    // the templates can be re-created. The three defaults (generation,
    // resume, replay) appear in TestRunner's existing template list on
    // next render.
    // The default Resume template stores the per-run ceiling, so a new
    // variant's Resume writes up to that many tests a run. Passed in
    // because the domain layer cannot read it from the application layer.
    createDefaultRunTemplates(variant, { resumeMaxTestCases: resolveMaxTestCasesHardCap() }).catch(err => {
      console.error(
        `[variants] Failed to auto-create default RunTemplates for variant ${variant._id}:`,
        err,
      )
    })
    res.status(201).json(variant)
  } catch (error) {
    console.error('Failed to create variant:', error)
    res.status(500).json({ error: 'Failed to create variant' })
  }
})

// Update variant
router.put('/:id', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    // The scan state is the server's: a caller who could write it could
    // clear another scan's claim. The repository refuses it too.
    const serverOwned = variantRepo.serverOwnedFieldIn(req.body)
    if (serverOwned) return res.status(400).json({ error: `'${serverOwned}' is set by OttoTester and can't be sent.` })
    const problem = await findReferenceProblem(req.workspaceId!, { applicationId: req.body?.applicationId })
    if (problem) return res.status(problem.status).json({ error: problem.error })
    // Re-resolve favicon if baseUrl changed and no explicit icon provided
    const updates: Record<string, unknown> = { ...req.body }
    if (req.body.baseUrl && !req.body.icon) {
      const existing = await variantRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
      if (existing && existing.baseUrl !== req.body.baseUrl) {
        updates.icon = await resolveFavicon(req.body.baseUrl)
      }
    }
    const variant = await variantRepo.updateOneByIdInWorkspace(
      String(req.params.id),
      req.workspaceId!,
      updates,
    )
    if (!variant) {
      return res.status(404).json({ error: 'Variant not found' })
    }
    res.json(variant)
  } catch (error) {
    res.status(500).json({ error: 'Failed to update variant' })
  }
})

// Clear a discovered sign-in URL from the variant's scan (operator
// dismisses a wrong/noisy detection on the Credentials panel). The full
// stored URL is passed as `?url=` (URLs carry characters awkward in a
// path segment) so the repo's $pull matches the stored value exactly.
// See ADR 0020 — these are the write-back / scanner authCandidates.
//
// Gate is `credentials.write`, NOT `variants.write`: the data lives on
// the Variant, but the ACTOR is a credential manager (owner/admin/tester)
// acting from the Credentials panel — same gate as editing credentials.
// Reviewer stays read-only on test artifacts.
router.delete('/:id/auth-candidates', requireWorkspacePermission('credentials.write'), async (req, res) => {
  try {
    const url = (typeof req.query.url === 'string' ? req.query.url : '').trim()
    if (!url) {
      return res.status(400).json({ error: 'url query parameter is required' })
    }
    const variant = await variantRepo.removeDiscoveredAuthUrl(String(req.params.id), req.workspaceId!, url)
    if (!variant) return res.status(404).json({ error: 'Variant not found' })
    res.json(variant)
  } catch (error) {
    res.status(500).json({ error: 'Failed to clear sign-in address' })
  }
})

// Scan a URL (stateless — used during variant creation before save)
/** What a scan of a refused address answers. The scan refuses only the
 * cloud metadata addresses, which hand out the server's own credentials.
 * The address itself is not echoed back. */
const REFUSED_SCAN_ADDRESS = SCAN_FAILURE.refusedAddress

router.post('/scan', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    const { url } = req.body
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url is required' })
    }
    // Refuse the scan up front when the org is out of AI
    // credits (a scan is billable LLM work). Throws PlanError(402),
    // mapped by the catch below.
    await requireScanCredits(req.workspaceId!)
    // LLM provider configuration (OPENAI_API_KEY etc.) is asserted at
    // boot in `index.ts`; `callLlm` reads its provider creds from env
    // directly, so the scan path no longer needs a client gate here.
    // Scanner is best-effort: per-call LLM failures are caught inside
    // `scanVariantUrl` and surface as empty fields on the returned
    // `IScanResult` (200 OK with a partial scan). The 500 catch below
    // only fires on non-LLM errors (fetch failure, malformed URL, etc.).
    // Scans honor the org's model tier too. Derive once from the
    // workspace; empty map (no org / no config) falls through to env.
    const orgAgentModels = await entitlement().allowedModelsForWorkspace(req.workspaceId!)
    // Account the scan's LLM spend into `OrgUsage`. The tracker
    // collects per-call usage via the sink; `accountScanUsage` summarizes
    // + increments after the scan returns. Best-effort throughout.
    const tracker = new TokenTracker()
    const result = await scanVariantUrl(url, {
      billing: await scanBilling(req.workspaceId!),
      orgAgentModels,
      usageSink: tracker.asUsageSink(),
    })
    await accountScanUsage(req.workspaceId!, tracker, req.user?.id)
    res.json(result)
  } catch (error) {
    // Out of AI credits → 402 with the plain-language message +
    // top-up-aware hint. Checked before the generic 500 below.
    if (error instanceof PlanError) {
      return res.status(error.status).json({
        error: error.message,
        code: error.code,
        upgradeHint: error.upgradeHint,
        ...(error.detail ?? {}),
      })
    }
    if (error instanceof SsrfBlockedError) {
      return res.status(400).json({ error: REFUSED_SCAN_ADDRESS })
    }
    console.error('Variant scan failed:', error)
    const msg = error instanceof Error ? error.message : String(error)
    res.status(500).json({ error: `Scan failed: ${msg}` })
  }
})

// Rescan an existing variant (persists result to Variant.scan)
router.post('/:id/rescan', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    const variant = await variantRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!variant) return res.status(404).json({ error: 'Variant not found' })
    // Refuse the rescan up front when out of AI credits, same
    // gate as the stateless scan route above.
    await requireScanCredits(req.workspaceId!)
    // Scans, saves the result and fills the app's empty context fields
    // (`rescanVariant`), or, when a scan of this variant is already
    // running, waits for that one and answers with its result.
    const outcome = await rescanAndWait(req.workspaceId!, variant, req.user?.id)
    if (!outcome) return res.status(404).json({ error: 'Variant not found' })
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error })
    res.json(outcome.result)
  } catch (error) {
    // Out of AI credits → 402, checked before the generic 500.
    if (error instanceof PlanError) {
      return res.status(error.status).json({
        error: error.message,
        code: error.code,
        upgradeHint: error.upgradeHint,
        ...(error.detail ?? {}),
      })
    }
    if (error instanceof SsrfBlockedError) {
      return res.status(400).json({ error: REFUSED_SCAN_ADDRESS })
    }
    console.error('Variant rescan failed:', error)
    const msg = error instanceof Error ? error.message : String(error)
    res.status(500).json({ error: `Rescan failed: ${msg}` })
  }
})

// Start a rescan in the background and answer at once with its id, for a
// caller that can't hold a request open for a whole scan (a coding agent).
// The scan is the same as the waiting rescan's; read how it went with the
// route below. Only one scan of a variant runs at a time, so a start while
// one is running answers with that scan's id and starts nothing.
router.post('/:id/scans', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    const exists = await variantRepo.existsByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!exists) return res.status(404).json({ error: 'Variant not found' })
    // Refused up front when out of AI credits, as the waiting rescan is.
    await requireScanCredits(req.workspaceId!)
    const started = await startVariantRescan(req.workspaceId!, String(req.params.id), req.user?.id)
    if (!started) return res.status(404).json({ error: 'Variant not found' })
    res.status(started.alreadyRunning ? 200 : 202).json({
      scanId: started.scanId,
      state: 'running',
      ...(started.alreadyRunning ? { alreadyRunning: true } : {}),
    })
  } catch (error) {
    if (error instanceof PlanError) {
      return res.status(error.status).json({
        error: error.message,
        code: error.code,
        upgradeHint: error.upgradeHint,
        ...(error.detail ?? {}),
      })
    }
    console.error('Starting a variant rescan failed:', error)
    res.status(500).json({ error: SCAN_FAILURE.failed })
  }
})

// How a scan started above is going, and once it is done, what it found.
// Only the variant's latest scan can be read. The job and the saved scan
// come from one read, so a finished job is never paired with another
// scan's findings.
router.get('/:id/scans/:scanId', async (req, res) => {
  try {
    const state = await variantRepo.findScanState(String(req.params.id), req.workspaceId!)
    if (state === null) return res.status(404).json({ error: 'Variant not found' })
    const job = state.scanJob
    if (!job || job.id !== String(req.params.scanId)) {
      return res.status(404).json({ error: "OttoTester can't find that scan. Only a variant's latest scan can be read." })
    }
    const found = job.state === 'done' ? state.scan : undefined
    res.json({
      scanId: job.id,
      state: job.state,
      startedAt: job.startedAt,
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      ...(job.state === 'failed' ? { error: job.error ?? SCAN_FAILURE.failed } : {}),
      ...(found
        ? {
            found: {
              applicationSummary: found.applicationSummary,
              applicationDomain: found.applicationDomain,
              applicationUsageContext: found.applicationUsageContext,
              authRequired: found.authRequired,
              scanLimited: found.scanLimited,
              scannedAt: found.scannedAt,
            },
          }
        : {}),
    })
  } catch (error) {
    res.status(500).json({ error: 'Failed to read the scan' })
  }
})

// ── Notification overrides ────────────────────────────────────────────
//
// Two endpoints power the variant Automation page's Notifications
// section:
//   - GET  .../notification-overrides/resolved — feeds the inheritance
//     hint ("App default: #webapp-qa for run.failed, run.errored")
//     AND the overrides list shown below it. The resolver is the
//     single source of truth for both the runtime dispatch and this
//     read — same answer, same code path. See
//     `application/notifications/resolveSlackChannel.ts`.
//   - PATCH .../notification-overrides — full-replace update of the
//     variant's `notificationOverrides` array. Partial / row-level
//     diffing happens client-side; the wire shape is the whole list.

/** Validate an inbound notification-overrides patch. Returns the
 * normalized list (deduped on `event`, drops empty `channelId`) or a
 * 400-style error string. Mirrors the
 * `validateSlackBinding` shape in `routes/applications.ts`. */
function validateNotificationOverridesPatch(
  raw: unknown,
): { ok: true; value: IVariantNotificationOverride[] }
  | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: 'notificationOverrides must be an array',
    }
  }
  // Dedup with LAST-WRITE-WINS semantics: a customer can't override
  // the same event to two different channels in one variant. If the
  // wire payload contains duplicates (a stale client, a copy-paste
  // mistake), the LAST entry's channelId is the one that lands —
  // matches the customer's most recent expressed intent. The
  // client-side add modal also enforces uniqueness (it pre-fills
  // the existing row for edit), so the duplicate case only fires
  // on malformed clients. Map iteration order preserves insertion
  // order in JS, so the final array reflects the input ordering
  // with each event collapsed to its last occurrence's channel.
  const byEvent = new Map<string, IVariantNotificationOverride>()
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i] as Record<string, unknown> | undefined
    if (!entry || typeof entry !== 'object') {
      return {
        ok: false,
        error: `notificationOverrides[${i}] must be an object`,
      }
    }
    const event = entry.event
    const channelId = entry.channelId
    if (typeof event !== 'string') {
      return {
        ok: false,
        error: `notificationOverrides[${i}].event must be a string`,
      }
    }
    if (!(APP_SLACK_EVENT_SUBSCRIPTIONS as readonly string[]).includes(event)) {
      return {
        ok: false,
        error: `notificationOverrides[${i}].event "${event}" is not one of ${APP_SLACK_EVENT_SUBSCRIPTIONS.join(', ')}`,
      }
    }
    if (typeof channelId !== 'string' || channelId.trim() === '') {
      return {
        ok: false,
        error: `notificationOverrides[${i}].channelId must be a non-empty string`,
      }
    }
    byEvent.set(event, {
      event: event as AppSlackEventSubscription,
      channelId: channelId.trim(),
    })
  }
  return { ok: true, value: Array.from(byEvent.values()) }
}

router.get('/:id/notification-overrides/resolved', async (req, res) => {
  try {
    const resolved = await resolveVariantSlackChannels({
      workspaceId: req.workspaceId!,
      variantId: String(req.params.id),
    })
    if (!resolved) {
      return res.status(404).json({ error: 'Variant not found' })
    }
    res.json(resolved)
  } catch (err) {
    console.error(
      'GET /variants/%s/notification-overrides/resolved failed:', req.params.id,
      err,
    )
    res.status(500).json({ error: 'Failed to resolve notification overrides' })
  }
})

router.patch(
  '/:id/notification-overrides',
  requireWorkspacePermission('variants.write'),
  async (req, res) => {
    try {
      const body = (req.body ?? {}) as { overrides?: unknown }
      if (!('overrides' in body)) {
        return res.status(400).json({
          error: 'Request body must include `overrides` (an array)',
        })
      }
      const patch = validateNotificationOverridesPatch(body.overrides)
      if (!patch.ok) {
        return res.status(400).json({ error: patch.error })
      }

      // Cross-collection channel-visibility check. Mirror the App
      // Integrations PATCH validator: when
      // the customer is binding a channel, confirm it actually
      // appears in the workspace's Slack install's bot-visible list.
      // Defense in depth — the picker UI only renders available
      // channels, but a stale or malicious client could PATCH an
      // override pointing at an inaccessible channel, which would
      // silent-drop at delivery with no signal to the operator.
      //
      // Same trade-off as the app validator: when `channels.length
      // === 0` (Slack-side outage, can't fetch the list) we let the
      // patch through rather than penalize the customer for a
      // transient Slack failure.
      if (patch.value.length > 0) {
        const slackSource = await listWorkspaceSlackChannels(req.workspaceId!)
        if (!slackSource.connected) {
          return res.status(400).json({
            error:
              'Slack is not connected on this workspace. Connect Slack in Workspace Settings before adding channel overrides.',
          })
        }
        if (slackSource.channels.length > 0) {
          const visibleIds = new Set(slackSource.channels.map((c) => c.id))
          for (const o of patch.value) {
            if (!visibleIds.has(o.channelId)) {
              return res.status(400).json({
                error: `Channel "${o.channelId}" for ${o.event} is not visible to the workspace's Slack bot. Pick a channel the bot can see.`,
              })
            }
          }
        }
      }

      const updated = await variantRepo.updateNotificationOverrides(
        String(req.params.id),
        req.workspaceId!,
        patch.value,
      )
      if (!updated) {
        return res.status(404).json({ error: 'Variant not found' })
      }
      // Re-resolve so the response carries the same shape the GET
      // endpoint returns — the frontend doesn't need a second
      // round-trip to refresh the inheritance hint after save.
      const resolved = await resolveVariantSlackChannels({
        workspaceId: req.workspaceId!,
        variantId: String(req.params.id),
      })
      return res.json(resolved)
    } catch (err) {
      const status = (err as { name?: string })?.name === 'ValidationError'
        ? 400
        : 500
      const msg = err instanceof Error ? err.message : String(err)
      console.error(
        'PATCH /variants/%s/notification-overrides failed:', req.params.id,
        err,
      )
      return res.status(status).json({ error: msg })
    }
  },
)

// Note: the variant-level auth fixture binding routes
// (`GET /:id/auth-binding/resolved` and `PUT /:id/auth-binding`) were
// deleted — the canonical surface is now per-credential
// on `TestData.credentials[i].loginFixtureBinding`, configured from the
// Test Data page picker. The `match_library_fixture` MCP tool reads
// directly from the credential.

// Archive (soft-delete) a variant. Hard-delete happens via the sweep
// job after the recovery window. ciProtected variants require the
// loud-acknowledgment guard (?force=true + X-OttoTester-Confirm-Delete
// header) — see routes/ciProtectedGuard.ts and ADR 0015 § integrity.
router.delete('/:id', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    const existing = await variantRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!existing) {
      return res.status(404).json({ error: 'Variant not found' })
    }
    if (!assertCanDeleteCiProtected(req, res, existing)) return
    const archived = await variantRepo.archiveOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    // Null = race (another caller archived first) OR already archived.
    // Re-fetch the persisted timestamp instead of fabricating
    // `new Date()` which wouldn't match the database row. Mirrors the
    // testSuites DELETE handler shape.
    const finalArchivedAt = archived?.archivedAt
      ?? (await variantRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!))?.archivedAt
    // Cascade Slack routing rules — an archived variant cannot receive
    // events, so its routing rule rows would point at a no-op. Log +
    // continue on failure (the archive succeeded; a stale rule row is
    // operationally harmless until the next cleanup pass). If the
    // customer later restores the variant they re-add the routing row
    // explicitly, matching the no-defaults principle.
    try {
      await slackChannelRoutingRules.cascadeVariantArchive(String(req.params.id))
    } catch (cascadeErr) {
      console.warn(
        '[variants] slack routing rule cascade failed after archiving variant %s:', req.params.id,
        cascadeErr,
      )
    }
    res.json({
      success: true,
      archived: true,
      ...(finalArchivedAt ? { archivedAt: finalArchivedAt } : {}),
    })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete variant' })
  }
})

// Restore an archived variant. Idempotent — restoring an already-active
// variant is a no-op and returns the live doc.
router.post('/:id/restore', requireWorkspacePermission('variants.write'), async (req, res) => {
  try {
    const restored = await variantRepo.restoreOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!restored) {
      return res.status(404).json({ error: 'Variant not found' })
    }
    res.json(restored)
  } catch (error) {
    res.status(500).json({ error: 'Failed to restore variant' })
  }
})

export default router
