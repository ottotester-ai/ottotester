/**
 * /api/workspaces/:workspaceId/data-bindings — CRUD for the
 * DataBinding primitive.
 *
 * Mounted under the workspace-scoped seam in `index.ts`. The
 * surface is always on — the original `TEST_DATA_UNIFY_ENABLED`
 * gate was removed together with the migration framework.
 *
 * Auth: workspace permission `testData.write` for every mutation,
 * `testData.read` is implicit via `requireWorkspaceMember` on the
 * route mount.
 *
 * Routes (mirrors the binding-detail page surface):
 *
 *   GET    /by-script/:scriptId                — read or 404
 *   GET    /by-script/:scriptId/script-fields  — the test's data fields
 *   GET    /by-set/:setId                      — list bindings for a Set
 *   GET    /orphaned                           — list orphaned bindings
 *   POST   /                                   — create with single-source cap
 *   PATCH  /:bindingId/mapper                  — update fieldMappings + overrides
 *   PATCH  /:bindingId/consumption             — flip reusable ↔ single-use
 *   DELETE /:bindingId                         — drop the binding
 *
 * A link is found by its test's id. The addresses here name a script,
 * and each reads that script's test and goes by its id.
 *
 * The single-source cap (≤ 1 binding per test) is enforced at
 * the API, repository, AND unique-index layers — defense-in-depth
 * per the slice contract.
 *
 * Sensitive-column audit signal: when a mapper update references
 * a column the bound Set marks `sensitive: true`, the audit row's
 * `meta.sensitiveColumnsMapped` carries the column name list.
 * Routes that read sensitive columns from the bound Set verify
 * the column actually exists on the Set BEFORE recording — a
 * stale mapper pointing at a deleted column shouldn't fire a
 * security signal it can't substantiate.
 */

import { Router } from 'express'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { findById as findSetById } from '@server/domain/testDataSets/index.js'
import {
  createBinding,
  findByTestCaseId,
  findById as findBindingByIdRepo,
  listForSet,
  listOrphanedForWorkspace,
  listBoundTestCaseIdsForWorkspace,
  updateBinding,
  deleteBinding,
  setPendingDiff,
  applyPendingDiff,
  type DataBindingDto,
  type DataBindingConsumption,
} from '@server/domain/dataBindings/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { needsOwnColumn } from '@server/db/models/plannedDataField.js'
import {
  auditedAction,
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router({ mergeParams: true })

/** Coerce route params, same shape as the testDataSets router. */
function p(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0] ?? ''
  return ''
}

// ── Read paths ────────────────────────────────────────────────

/** GET /by-script/:scriptId — fetch the binding of a script's test.
 * Returns 404 when no binding exists; the frontend uses this to
 * decide whether to surface "Add binding" vs the binding-detail
 * page. */
router.get('/by-script/:scriptId', async (req, res) => {
  try {
    const scriptId = p(req.params.scriptId)
    const script = await testScriptRepo.findOneByIdInWorkspace(scriptId, req.workspaceId!)
    const binding = script ? await findByTestCaseId(req.workspaceId!, script.testCaseId) : null
    if (!binding) return res.status(404).json({ error: 'No binding for script' })
    res.json({ binding })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to read binding',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** GET /unbound-scripts — list TestScripts in the workspace whose
 * test has no DataBinding yet. Backs the "+ Bind a test" picker on a
 * Set's Used-by-Tests tab: the operator picks a test from this
 * list and the next step is to create a binding.
 *
 * The picker doesn't need every script attribute — just the
 * `_id` and a display `name` (the test case name mirrored on the
 * script). Lean projection keeps the workspace-wide read cheap. */
router.get('/unbound-scripts', async (req, res) => {
  try {
    const [scripts, boundTests] = await Promise.all([
      testScriptRepo.listByWorkspaceLean({ workspaceId: req.workspaceId! }),
      listBoundTestCaseIdsForWorkspace(req.workspaceId!),
    ])
    const unbound = scripts
      .filter((s) => !boundTests.has(s.testCaseId))
      .map((s) => ({
        _id: s._id,
        name: s.name,
        applicationId: s.applicationId,
        variantId: s.variantId,
        updatedAt: s.updatedAt,
      }))
    res.json({ scripts: unbound })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to list unbound scripts',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** GET /orphaned — list orphaned bindings. */
router.get('/orphaned', async (req, res) => {
  try {
    const bindings = await listOrphanedForWorkspace(req.workspaceId!)
    res.json({ bindings })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to list orphaned bindings',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** GET /by-set/:setId — list every binding that references a Set.
 * Backs the "Tests using this Set" tab on a Set's view. Each row
 * carries enough metadata for the table to render without a
 * second fetch — the script's display name and the binding's
 * consumption shape are included alongside the raw binding. */
router.get('/by-set/:setId', async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const bindings = await listForSet(req.workspaceId!, setId)
    // Enrich with the bound script's display name. Workspaces
    // with hundreds of bindings would prefer this server-side
    // over N round-trips from the frontend; the cheap loop
    // dominates the network savings on the typical workspace.
    const scriptIds = bindings.map((b) => b.scriptId)
    const scripts = await testScriptRepo.findByIds(scriptIds)
    const scriptNameById = new Map<string, string>()
    for (const s of scripts) scriptNameById.set(s._id, s.name)
    const enriched = bindings.map((b) => ({
      ...b,
      scriptName: scriptNameById.get(b.scriptId) ?? '(unknown script)',
    }))
    res.json({ bindings: enriched })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to list bindings for set',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** GET /by-script/:scriptId/script-fields — the data fields of the
 * script's test, which a first link matches to the Set's columns: the
 * planned fields that get a column (`needsOwnColumn`), as provisioning
 * maps them. Each is what the script reads as `data.<name>`, and `column`
 * is the Set column its plan names, when that isn't the field's own name. */
router.get('/by-script/:scriptId/script-fields', async (req, res) => {
  try {
    const scriptId = p(req.params.scriptId)
    const script = await testScriptRepo.findOneByIdInWorkspace(scriptId, req.workspaceId!)
    if (!script) return res.status(404).json({ error: 'Script not found' })
    // A script can name another workspace's test, whose fields aren't this
    // workspace's to read.
    const testCase = await testCaseRepo.findById(script.testCaseId)
    const planned = testCase?.workspaceId === req.workspaceId ? testCase?.plannedDataFields ?? [] : []
    const fields = planned.filter(needsOwnColumn).map((f) => ({
      name: f.key,
      ...(f.column ? { column: f.column } : {}),
      kind: f.source === 'assertion' ? ('assertion' as const) : ('input' as const),
    }))
    res.json({ scriptId, scriptName: script.name, fields })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to read the test\'s data fields',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Create ───────────────────────────────────────────────────

/** POST / — create a binding. Body: { scriptId, setId,
 * fieldMappings?, consumption? }. Enforces the v1 single-source
 * cap by surfacing the repository's `duplicate` reason as 409. */
router.post('/', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const scriptId = String(req.body?.scriptId ?? '').trim()
    const setId = String(req.body?.setId ?? '').trim()
    if (!scriptId) return res.status(400).json({ error: 'scriptId required' })
    if (!setId) return res.status(400).json({ error: 'setId required' })

    // Cross-validate: script + set must both exist in the workspace
    // before we attempt the create. Catches mistyped ids cheaply
    // with a clean 400 rather than reaching Mongoose with a half-
    // valid input.
    const script = await testScriptRepo.findOneByIdInWorkspace(scriptId, req.workspaceId!)
    if (!script) return res.status(404).json({ error: 'Script not found' })
    // The link is keyed by this id, so it must be a test of this workspace:
    // a script can name another workspace's test, or one since deleted.
    if ((await testCaseRepo.findIdsInWorkspace(req.workspaceId!, [script.testCaseId])).length === 0) {
      return res.status(404).json({ error: 'Test not found' })
    }
    const set = await findSetById(req.workspaceId!, setId)
    if (!set) return res.status(404).json({ error: 'Test Data Set not found' })

    // Consumption defaults to the schema default (reusable). The
    // operator-supplied value overrides; the defense-in-depth
    // validator below catches malformed shapes.
    const consumption = parseConsumptionInput(req.body?.consumption)
    if (consumption.error) return res.status(400).json({ error: consumption.error })

    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.dataBinding.created,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.data_binding,
        // The repository assigns the binding id; captureAfter
        // stamps it onto the audit row.
        targetId: 'pending',
        meta: {
          scriptId,
          scriptName: script.name,
          setId,
          setName: set.name,
        },
      },
      () =>
        createBinding({
          workspaceId: req.workspaceId!,
          scriptId,
          // What runs find the link by.
          testCaseId: script.testCaseId,
          setId,
          fieldMappings: parseMappingsInput(req.body?.fieldMappings),
          consumption: consumption.value,
        }),
      (created) => (created.ok ? { bindingId: created.binding._id } : undefined),
    )
    if (!result.ok) {
      if (result.reason === 'duplicate') {
        return res.status(409).json({
          error: 'This test already reads a Test Data Set. Stop using that one first.',
        })
      }
      return res.status(400).json({ error: result.reason })
    }
    // Clear the operator-deleted marker now that the
    // operator has positively re-bound. Next regeneration WILL
    // recompute the diff (against the new binding's mapping) but
    // won't re-trigger first-time auto-create.
    try {
      await testScriptRepo.clearBindingDeleted(scriptId, req.workspaceId!)
    } catch {
      /* best-effort marker maintenance — don't fail the create */
    }
    res.status(201).json({ binding: result.binding })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to create binding',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Updates ──────────────────────────────────────────────────

/** PATCH /:bindingId/mapper — replace the binding's
 * fieldMappings. Body: { fieldMappings: Record<string,string>,
 * overrides?: Record<string,boolean> }. Sensitive-column audit
 * signal: any mapping pointing at a column the Set marks sensitive
 * lands in the audit row's meta. */
router.patch(
  '/:bindingId/mapper',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const bindingId = p(req.params.bindingId)
      // Require the `fieldMappings` key to be PRESENT on the body
      // — an accidental empty PATCH that defaults to `{}` would
      // otherwise clear every mapping the operator built. The
      // sentinel for "clear all" is an explicit `{}`.
      if (req.body?.fieldMappings === undefined) {
        return res.status(400).json({
          error: 'fieldMappings is required (pass {} to clear every mapping).',
        })
      }
      const fieldMappings = parseMappingsInput(req.body.fieldMappings)
      const overrides = parseOverridesInput(req.body?.overrides)

      // Look up the current binding so we can compute the diff
      // (changed fields) AND verify which mapped columns are
      // sensitive on the bound Set.
      const current = await findBindingById(req.workspaceId!, bindingId)
      if (!current) return res.status(404).json({ error: 'Binding not found' })

      const set = current.setId
        ? await findSetById(req.workspaceId!, current.setId)
        : null
      const sensitiveColumns = new Set(
        (set?.columns ?? []).filter((c) => c.sensitive).map((c) => c.name),
      )
      // Dedupe: when multiple script fields map to the same
      // sensitive column, the audit row should still record that
      // column once, not N times.
      const sensitiveColumnsMapped = Array.from(
        new Set(
          Object.values(fieldMappings).filter((col) => sensitiveColumns.has(col)),
        ),
      ).sort()

      const changedFields = diffMappings(current.fieldMappings, fieldMappings)

      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.dataBinding.mapper_updated,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.data_binding,
          targetId: bindingId,
          meta: {
            changedFields,
            sensitiveColumnsMapped,
            scriptId: current.scriptId,
          },
        },
        () => updateBinding(req.workspaceId!, bindingId, { fieldMappings, overrides }),
      )
      if (!result.ok) {
        return res.status(404).json({ error: result.reason })
      }
      res.json({ binding: result.binding })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to update mapper',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

/** PATCH /:bindingId/consumption — flip reusable ↔ single-use.
 * Body: { consumption }. Its own endpoint so the audit row's meta
 * captures only the consumption change — easier to query the
 * "who turned single-use on for set X" timeline. */
router.patch(
  '/:bindingId/consumption',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const bindingId = p(req.params.bindingId)
      const current = await findBindingById(req.workspaceId!, bindingId)
      if (!current) return res.status(404).json({ error: 'Binding not found' })

      const parsed = parseConsumptionInput(req.body?.consumption)
      if (parsed.error) return res.status(400).json({ error: parsed.error })
      if (!parsed.value) return res.status(400).json({ error: 'consumption required' })

      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.dataBinding.config_updated,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.data_binding,
          targetId: bindingId,
          meta: {
            scriptId: current.scriptId,
            previous: { consumption: current.consumption },
            next: { consumption: parsed.value },
          },
        },
        () => updateBinding(req.workspaceId!, bindingId, { consumption: parsed.value }),
      )
      if (!result.ok) return res.status(404).json({ error: result.reason })
      res.json({ binding: result.binding })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to update consumption',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

/** DELETE /:bindingId — drop a binding.
 *
 * Side effect: stamps `TestScript.bindingDeletedAt` so a
 * subsequent regeneration of this script doesn't silently re-create
 * the Set + Binding under the operator. The marker is cleared by
 * the create-binding route below (a subsequent rebind is the
 * operator's positive signal that auto-create should resume on
 * the NEXT regeneration). The decided rule is "do not
 * auto-create after delete"; this marker is the load-bearing
 * persistence of that intent. */
router.delete(
  '/:bindingId',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const bindingId = p(req.params.bindingId)
      const current = await findBindingById(req.workspaceId!, bindingId)
      if (!current) return res.status(404).json({ error: 'Binding not found' })

      await auditRepo.record({
        action: AUDIT_ACTIONS.dataBinding.deleted,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.data_binding,
        targetId: bindingId,
        result: 'success',
        meta: {
          scriptId: current.scriptId,
          setId: current.setId,
        },
      })

      const result = await deleteBinding(req.workspaceId!, bindingId)
      if (!result.ok) return res.status(404).json({ error: result.reason })

      // Stamp the operator-deleted marker on the parent script so
      // the auto-create hook respects the intent on the next
      // regeneration. Best-effort: a stamp failure doesn't fail
      // the delete (the binding row is already gone).
      try {
        await testScriptRepo.markBindingDeleted(current.scriptId, req.workspaceId!)
      } catch (err) {
        // Log but don't propagate — the delete succeeded; the
        // marker is operator-experience scaffolding.
      }

      res.json({ success: true })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to delete binding',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

// ── Pending regeneration changes ──────────────────────────────

/** GET /:bindingId/pending — read the binding's pending diff.
 * Returns `{ pendingDiff: null }` when no operator action is owed
 * (the steady state). The pending-changes UI page polls this on
 * mount to render the resolution surface. */
router.get('/:bindingId/pending', async (req, res) => {
  try {
    const bindingId = p(req.params.bindingId)
    const current = await findBindingById(req.workspaceId!, bindingId)
    if (!current) return res.status(404).json({ error: 'Binding not found' })
    res.json({
      bindingId: current._id,
      scriptId: current.scriptId,
      setId: current.setId,
      pendingDiff: current.pendingDiff,
    })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to read pending changes',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** POST /:bindingId/pending/apply — persist the operator's resolution.
 *
 * Body: `{ nextFieldMappings: Record<string,string> }`.
 *
 * The frontend has guided the operator through each entry — for each
 * `add` they accepted the suggestion or chose an existing column; for
 * each `remove` they decided to keep the cleanup; for each blocking
 * remap they remapped to an existing column. The frontend computes
 * the next-shape map and posts it here.
 *
 * After apply, `pendingDiff` is cleared (the binding has converged).
 * Run-dispatch is no longer blocked. */
router.post(
  '/:bindingId/pending/apply',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const bindingId = p(req.params.bindingId)
      const current = await findBindingById(req.workspaceId!, bindingId)
      if (!current) return res.status(404).json({ error: 'Binding not found' })
      if (!current.pendingDiff) {
        return res.status(409).json({ error: 'No pending changes to apply' })
      }
      // The apply path MUST require
      // `nextFieldMappings` explicitly AND verify that every
      // referenced column actually exists on the bound Set. An
      // accidental empty PATCH would otherwise clear pendingDiff
      // while persisting nothing; a malformed payload would
      // persist mappings to non-existent columns and bypass the
      // blocking-pending-changes safety the dispatch path enforces.
      if (req.body?.nextFieldMappings === undefined) {
        return res.status(400).json({
          error: 'nextFieldMappings is required (pass {} to drop every mapping).',
        })
      }
      const nextFieldMappings = parseMappingsInput(req.body.nextFieldMappings)
      // Cross-validate every mapped column against the bound Set.
      // Orphaned bindings (no setId) reach here only on a stale
      // route invocation — the pending-changes UI doesn't expose
      // them for apply. Defense-in-depth: 400 with a clear message.
      if (!current.setId) {
        return res.status(400).json({
          error: 'Binding is orphaned — re-bind to a Set before applying pending changes.',
        })
      }
      const set = await findSetById(req.workspaceId!, current.setId)
      if (!set) {
        return res.status(404).json({ error: 'Bound Test Data Set not found' })
      }
      const columnNames = new Set(set.columns.map((c) => c.name))
      const invalidTargets = Object.entries(nextFieldMappings)
        .filter(([, col]) => !columnNames.has(col))
        .map(([field, col]) => `${field} → ${col}`)
      if (invalidTargets.length > 0) {
        return res.status(400).json({
          error:
            `Mapping target(s) do not exist on the bound Set: ${invalidTargets.join(', ')}.` +
            ` Add the column(s) to the Set first, then re-apply.`,
        })
      }
      // Capture diff metadata up front — narrowing is lost inside
      // the auditedAction closure, and we want the lost-update
      // guard to pin against the EXACT timestamp the route saw.
      const expectedComputedAt = current.pendingDiff.computedAt
      const appliedEntryCount = current.pendingDiff.entries.length
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.dataBinding.mapper_updated,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.data_binding,
          targetId: bindingId,
          meta: {
            scriptId: current.scriptId,
            pendingChangesApplied: appliedEntryCount,
          },
        },
        () =>
          applyPendingDiff(
            req.workspaceId!,
            bindingId,
            nextFieldMappings,
            // Lost-update guard — pin
            // the apply to the SPECIFIC diff timestamp the route
            // saw on read. If a concurrent regeneration stamped a
            // newer diff between this read and the write, the
            // apply is rejected and the operator re-reads.
            expectedComputedAt,
          ),
      )
      if (!result.ok) {
        if (result.reason === 'stale-diff') {
          return res.status(409).json({
            error:
              'A newer regeneration arrived while you were reviewing — refresh the pending-changes page and re-apply.',
          })
        }
        return res.status(404).json({ error: result.reason })
      }
      res.json({ binding: result.binding })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to apply pending changes',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

/** POST /:bindingId/pending/discard — clear the pending diff
 * without changing the binding's mappings. The operator chose
 * "ignore" — runs proceed against the existing mapper. Blocking
 * entries are also cleared, so this is the "I know what I'm
 * doing, let it run" escape hatch (the run may fail with an
 * unmapped-field error at runtime; that's the operator's call). */
router.post(
  '/:bindingId/pending/discard',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const bindingId = p(req.params.bindingId)
      const current = await findBindingById(req.workspaceId!, bindingId)
      if (!current) return res.status(404).json({ error: 'Binding not found' })
      if (!current.pendingDiff) {
        return res.status(409).json({ error: 'No pending changes to discard' })
      }
      await auditRepo.record({
        action: AUDIT_ACTIONS.dataBinding.config_updated,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.data_binding,
        targetId: bindingId,
        result: 'success',
        meta: {
          scriptId: current.scriptId,
          pendingChangesDiscarded: current.pendingDiff.entries.length,
        },
      })
      const result = await setPendingDiff(req.workspaceId!, bindingId, null)
      if (!result.ok) return res.status(404).json({ error: result.reason })
      res.json({ success: true })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to discard pending changes',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

// ── Helpers ───────────────────────────────────────────────────

/** Route-local alias around the repository's workspace-scoped
 * `findById`. Keeps the call sites in the mutating handlers
 * readable as `findBindingById(...)` (the route shape) while the
 * repository owns the actual lookup. */
async function findBindingById(
  workspaceId: string,
  bindingId: string,
): Promise<DataBindingDto | null> {
  return findBindingByIdRepo(workspaceId, bindingId)
}

function parseConsumptionInput(raw: unknown): {
  value?: DataBindingConsumption
  error?: string
} {
  if (raw === undefined) return { value: undefined }
  if (raw !== 'reusable' && raw !== 'single-use') {
    return { error: "consumption must be 'reusable' or 'single-use'" }
  }
  return { value: raw }
}

function parseMappingsInput(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length > 0) out[k] = v
  }
  return out
}

function parseOverridesInput(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v
  }
  return out
}

/** List of script-field-names whose mapping changed between two
 * `fieldMappings` shapes. Used by the audit row's meta so the
 * timeline reads as "Bob remapped fields email + phone." */
function diffMappings(
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  const changed = new Set<string>()
  for (const k of Object.keys(before)) {
    if (before[k] !== after[k]) changed.add(k)
  }
  for (const k of Object.keys(after)) {
    if (before[k] !== after[k]) changed.add(k)
  }
  return Array.from(changed).sort()
}

export default router
