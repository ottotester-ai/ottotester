/**
 * /api/workspaces/:workspaceId/test-data-sets — CRUD for the
 * unified TestDataSet primitive.
 *
 * Mounted under the workspace-scoped seam in `index.ts`. The
 * surface is always on — the original `TEST_DATA_UNIFY_ENABLED`
 * gate was removed together with the migration framework.
 *
 * Auth: workspace permission `testData.write` for every mutation,
 * `testData.read` is implicit via `requireWorkspaceMember` on the
 * route mount.
 *
 * Audit: every mutation runs through `auditedAction` or a direct
 * `auditRepo.record` so an audit query keyed on a Set surfaces
 * its full lifecycle. Sensitive-cell reveals are recorded by a
 * dedicated POST that does no other work — the audit row IS the
 * write.
 *
 * Cascade: `DELETE /:setId` orphans every referencing DataBinding
 * via the slice-1 `cascadeSetDelete` helper. Bindings preserve
 * their mapper / iteration / consumption so the operator's edits
 * survive the upstream delete; slice 3's binding-config UI
 * surfaces them under "originally bound to <deleted Set>."
 *
 * Scope: full CRUD on Sets + columns + rows + the CSV import
 * pipeline + file-cell upload/clear + sensitive-cell reveal audit.
 * Bindings and their field mappings live in the data-bindings routes.
 */

import { Router } from 'express'
import multer from 'multer'
import { hasWorkspacePermission } from '@ottotester/permissions'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import {
  createTestDataSet,
  findById,
  listForWorkspace,
  deleteTestDataSet,
  addColumn,
  addRow,
  renameSet,
  renameColumn,
  retypeColumn,
  setColumnDefault,
  setColumnFreshPerRun,
  clearColumnNeedsReview,
  deleteColumn,
  updateRowValues,
  deleteRow,
  setRowConsumed,
  updateRowVariationMeta,
  countConsumed,
  resetConsumed,
  appendRowsBulk,
  replaceAllRows,
  mergeRowsByKey,
  setFileCell,
  clearFileCell,
  resolveColumnId,
  normalizeCsvImport,
  isSystemColumnName,
  isTestDataSetColumnType,
  TEST_DATA_SET_COLUMN_TYPES,
  buildSetCsv,
  PAGE_CSV,
  formSchemaSummaryOf,
  type CsvUploadMode,
  type TestDataSetColumnType,
} from '@server/domain/testDataSets/index.js'
import { cascadeSetDelete, cascadeColumnRename } from '@server/domain/dataBindings/index.js'
import { discardFilesIfSetDeleted, uploadFileCell } from '@server/domain/testDataSets/index.js'
import { randomUUID } from 'node:crypto'
import { freshenValue, deriveFreshToken, isFreshenableType } from '@server/application/runs/freshValue.js'
import { importFormSchemas, previewFormSchemas, type FormSchemaRefusal } from '@server/application/testDataSets/formSchemaSets.js'
import {
  auditedAction,
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router({ mergeParams: true })

/** Express route params can resolve to `string | string[]` under
 * mergeParams; every Set route here expects a single string per
 * `:setId` / `:colName` / etc. Coerce at the top of each handler
 * so the rest of the body sees a plain `string`. */
function p(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0] ?? ''
  return ''
}

// ── Catalog list + create ─────────────────────────────────────

/** GET / — workspace catalog. Projection-light response (no
 * `rows` body) so a workspace with large matrices doesn't blow
 * out the catalog read. Optional `?applicationId=` / `?variantId=`
 * narrow the list to one app/variant's Sets. */
router.get('/', async (req, res) => {
  try {
    const applicationId = typeof req.query.applicationId === 'string' ? req.query.applicationId : undefined
    const variantId = typeof req.query.variantId === 'string' ? req.query.variantId : undefined
    const summaries = await listForWorkspace(req.workspaceId!, { applicationId, variantId })
    res.json({ sets: summaries })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to list Test Data Sets',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** POST / — create an empty Set. The system `$CONSUMED` column
 * is auto-seeded by the repository. */
router.post('/', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const name = String(req.body?.name ?? '').trim()
    if (!name) return res.status(400).json({ error: 'name required' })
    // Owning app + variant. The catalog is variant-
    // scoped — a Set created from there carries the operator's currently
    // selected app/variant so it appears in the same scoped view it was
    // created from (and not in every other variant's). Optional: the
    // auto-create path stamps these itself; a hand-made Set with neither
    // is a workspace-level orphan (excluded from any scoped list).
    const variantId = typeof req.body?.variantId === 'string' && req.body.variantId.trim() ? req.body.variantId.trim() : undefined
    const applicationId = typeof req.body?.applicationId === 'string' && req.body.applicationId.trim() ? req.body.applicationId.trim() : undefined
    // The two stamps are an ownership PAIR (variant implies its app). A
    // Set stamped with only one would never match the catalog's
    // app+variant-scoped query — it'd vanish. Reject the half-stamp
    // outright rather than persist an invisible Set; callers send both
    // (the scoped catalog) or neither (a workspace-level orphan).
    if ((variantId === undefined) !== (applicationId === undefined)) {
      return res.status(400).json({ error: 'variantId and applicationId must be provided together (or both omitted)' })
    }
    const initialColumns: Array<{ name: string; type: TestDataSetColumnType; default?: string; sensitive?: boolean }>
      = Array.isArray(req.body?.columns) ? req.body.columns : []
    // Validate the initial column shape up front so the operator
    // gets a clean 400 rather than a Mongoose ValidationError.
    for (const c of initialColumns) {
      if (!c.name || typeof c.name !== 'string') {
        return res.status(400).json({ error: 'each column needs a name' })
      }
      if (isSystemColumnName(c.name)) {
        return res.status(400).json({
          error: `Column name "${c.name}" is reserved — $-prefixed names are system-managed`,
        })
      }
      // Validate `type` defensively — Mongoose's `updateOne` skips
      // schema validators, so an unknown type passed via the
      // mutation routes downstream would persist a garbage value.
      // Reject at the route layer.
      if (c.type !== undefined && !isTestDataSetColumnType(c.type)) {
        return res.status(400).json({
          error: `Unknown column type "${c.type}". Allowed: ${TEST_DATA_SET_COLUMN_TYPES.join(', ')}`,
        })
      }
    }

    const set = await auditedAction(
      {
        action: AUDIT_ACTIONS.testDataSet.created,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.test_data_set,
        // The repository assigns the id; we capture it via
        // captureAfter so the audit row carries it.
        targetId: 'pending',
        meta: { name, columnCount: initialColumns.length },
      },
      () =>
        createTestDataSet({
          workspaceId: req.workspaceId!,
          name,
          createdBy: req.user!.id,
          variantId,
          applicationId,
          columns: initialColumns.map((c) => ({
            name: c.name,
            type: (c.type ?? 'string') as TestDataSetColumnType,
            default: c.default,
            sensitive: c.sensitive ?? false,
          })),
        }),
      (created) => ({ setId: created._id }),
    )

    res.status(201).json({ set })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to create Test Data Set',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Sets from a form's JSON Schema ────────────────────────────

// The import itself, the main Set and its rows to refuse together, is
// `formSchemaSets` in the application layer. These routes keep the
// permission check and turn its answer into a status code.

/** The status code for each reason an import or its preview is turned
 * away. */
const FORM_SCHEMA_STATUS: Record<FormSchemaRefusal['refusal'], number> = { invalid: 400, notFound: 404, conflict: 409 }

/** POST /form-schemas/preview — read the files and say what each will
 * do, saving nothing. Behind `testData.write`, like the import itself. */
router.post('/form-schemas/preview', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const out = await previewFormSchemas(req.workspaceId!, req.body)
    if (!out.ok) return res.status(FORM_SCHEMA_STATUS[out.refusal]).json({ error: out.error })
    res.json(out.value)
  } catch (error) {
    res.status(500).json({
      error: 'Failed to read the form schemas',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** POST /form-schemas — make or update the Sets, and with
 * `makeRowsToRefuse` each form's Set of rows to refuse. The files are read
 * again, never trusted from the preview. */
router.post('/form-schemas', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const out = await importFormSchemas({ workspaceId: req.workspaceId!, userId: req.user!.id, orgId: req.org?._id }, req.body)
    if (!out.ok) return res.status(FORM_SCHEMA_STATUS[out.refusal]).json({ error: out.error })
    res.json(out.value)
  } catch (error) {
    res.status(500).json({
      error: 'Failed to import the form schemas',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Single-Set read ───────────────────────────────────────────

/** GET /:setId — full Set including rows. Used by the matrix
 * editor. */
router.get('/:setId', async (req, res) => {
  try {
    const set = await findById(req.workspaceId!, p(req.params.setId))
    if (!set) return res.status(404).json({ error: 'Test Data Set not found' })
    // A form's uploaded files go by name only: their text can run to
    // megabytes and the page never shows it.
    // A Set of rows a form should refuse names the Set it was made from.
    const main = set.refusedRowsOf ? await findById(req.workspaceId!, set.refusedRowsOf) : null
    res.json({
      set: {
        ...set,
        ...(set.formSchema ? { formSchema: formSchemaSummaryOf(set.formSchema) } : {}),
        ...(main ? { refusedFrom: { setId: main._id, name: main.name, ...(main.formSchema?.version ? { version: main.formSchema.version } : {}) } } : {}),
      },
    })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to read Test Data Set',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** PATCH /:setId/name — rename. */
router.patch('/:setId/name', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const newName = String(req.body?.name ?? '').trim()
    if (!newName) return res.status(400).json({ error: 'name required' })

    const before = await findById(req.workspaceId!, setId)
    if (!before) return res.status(404).json({ error: 'Test Data Set not found' })

    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.testDataSet.renamed,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.test_data_set,
        targetId: setId,
        meta: { from: before.name, to: newName },
      },
      () => renameSet(req.workspaceId!, setId, newName, req.user!.id),
    )
    if (!result.ok) {
      return res.status(result.reason === 'not-found' ? 404 : 400).json({
        error: result.reason,
      })
    }
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to rename Test Data Set',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** DELETE /:setId — delete the Set and orphan its bindings. */
router.delete('/:setId', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const set = await findById(req.workspaceId!, setId)
    if (!set) return res.status(404).json({ error: 'Test Data Set not found' })

    // Orphan bindings FIRST so a failure after the delete doesn't
    // leave bindings pointing at a missing setId.
    const orphan = await cascadeSetDelete(req.workspaceId!, setId)

    await auditedAction(
      {
        action: AUDIT_ACTIONS.testDataSet.deleted,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.test_data_set,
        targetId: setId,
        meta: {
          name: set.name,
          rowCount: set.rows.length,
          orphanedBindings: orphan.orphaned,
        },
      },
      () => deleteTestDataSet(req.workspaceId!, setId),
    )

    // Then its uploaded files. The record is already gone, so a failure
    // here is only logged: the daily unused-file cleanup deletes the
    // files of any set that no longer exists.
    const orgId = req.org?._id
    if (orgId) {
      try {
        await discardFilesIfSetDeleted(req.workspaceId!, orgId, setId)
      } catch (err) {
        console.warn(`[testDataSets] set ${setId}: deleting its files failed, left for the daily cleanup: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    res.json({ success: true, orphanedBindings: orphan.orphaned })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to delete Test Data Set',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Columns ───────────────────────────────────────────────────

/** POST /:setId/columns — add a user column. */
router.post('/:setId/columns', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const name = String(req.body?.name ?? '').trim()
    const rawType = String(req.body?.type ?? 'string')
    const defaultValue = req.body?.default !== undefined ? String(req.body.default) : undefined
    const sensitive = Boolean(req.body?.sensitive ?? false)
    const freshPerRun = Boolean(req.body?.freshPerRun ?? false)

    if (!name) return res.status(400).json({ error: 'name required' })
    if (!isTestDataSetColumnType(rawType)) {
      return res.status(400).json({
        error: `Unknown column type "${rawType}". Allowed: ${TEST_DATA_SET_COLUMN_TYPES.join(', ')}`,
      })
    }
    const type: TestDataSetColumnType = rawType
    // "New value each run" only makes sense for the types the freshener
    // transforms — reject it elsewhere so the flag can't persist as a
    // no-op.
    if (freshPerRun && !isFreshenableType(type)) {
      return res.status(400).json({
        error: `"New value each run" is only available for text and number columns, not "${type}".`,
      })
    }

    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.testDataSet.column_added,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.test_data_set,
        targetId: setId,
        meta: { name, type, sensitive, freshPerRun },
      },
      () =>
        addColumn(
          req.workspaceId!,
          setId,
          {
            name,
            type,
            default: defaultValue,
            sensitive,
            freshPerRun,
          },
          req.user!.id,
        ),
    )
    if (!result.ok) {
      const status = result.reason === 'not-found' ? 404 : 400
      return res.status(status).json({ error: result.reason })
    }
    res.status(201).json({ success: true })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to add column',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** PATCH /:setId/columns/:colName — rename / retype / setDefault.
 * Each mutation is its own audit action keyed by the field
 * touched. Rename cascades to bindings via
 * `dataBindings.cascadeColumnRename`. */
router.patch('/:setId/columns/:colName', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const colName = p(req.params.colName)
    if (isSystemColumnName(colName)) {
      return res.status(403).json({
        error: `${colName} is system-managed; rename/retype/default are not editable`,
      })
    }
    const body = req.body ?? {}

    // Rename
    if (typeof body.newName === 'string' && body.newName.trim() && body.newName.trim() !== colName) {
      const newName = body.newName.trim()
      if (isSystemColumnName(newName)) {
        return res.status(400).json({ error: '$-prefixed names are reserved' })
      }
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.testDataSet.column_renamed,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.test_data_set,
          targetId: setId,
          meta: { from: colName, to: newName },
        },
        () => renameColumn(req.workspaceId!, setId, colName, newName, req.user!.id),
      )
      if (!result.ok) {
        const status = result.reason === 'not-found' ? 404 : result.reason === 'duplicate' ? 409 : 400
        return res.status(status).json({ error: result.reason })
      }
      // Cascade to bindings — the slice-1 helper already enforces
      // workspace-scope + bulk-update efficiency.
      await cascadeColumnRename(req.workspaceId!, setId, colName, newName)
    }

    // Retype
    if (typeof body.newType === 'string') {
      if (!isTestDataSetColumnType(body.newType)) {
        return res.status(400).json({
          error: `Unknown column type "${body.newType}". Allowed: ${TEST_DATA_SET_COLUMN_TYPES.join(', ')}`,
        })
      }
      const newType: TestDataSetColumnType = body.newType
      const set = await findById(req.workspaceId!, setId)
      const fromType = set?.columns.find((c) => c.name === (body.newName ?? colName))?.type ?? 'string'
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.testDataSet.column_retyped,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.test_data_set,
          targetId: setId,
          meta: { name: body.newName ?? colName, fromType, toType: newType },
        },
        () =>
          retypeColumn(
            req.workspaceId!,
            setId,
            body.newName ?? colName,
            newType,
            req.user!.id,
          ),
      )
      if (!result.ok) {
        const status = result.reason === 'not-found' ? 404 : 400
        return res.status(status).json({ error: result.reason })
      }
    }

    // Set default
    if (body.default !== undefined) {
      const targetColName = body.newName ?? colName
      const toDefault = body.default === null ? undefined : String(body.default)
      const beforeSet = await findById(req.workspaceId!, setId)
      const fromDefault = beforeSet?.columns.find((c) => c.name === targetColName)?.default
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.testDataSet.column_default_set,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.test_data_set,
          targetId: setId,
          meta: {
            name: targetColName,
            fromDefault: fromDefault ?? null,
            toDefault: toDefault ?? null,
          },
        },
        () => setColumnDefault(req.workspaceId!, setId, targetColName, toDefault, req.user!.id),
      )
      if (!result.ok) {
        const status = result.reason === 'not-found' ? 404 : 400
        return res.status(status).json({ error: result.reason })
      }
    }

    // Clear "Please confirm" on a column a run added. Only clearing: a
    // person never marks a column; a run does. Not audited, like clearing
    // the same mark on a row.
    if ('needsReview' in body) {
      if (body.needsReview !== false) {
        return res.status(400).json({ error: 'needsReview can only be cleared (false)' })
      }
      const result = await clearColumnNeedsReview(req.workspaceId!, setId, body.newName ?? colName, req.user!.id)
      if (!result.ok) {
        const status = result.reason === 'not-found' ? 404 : 400
        return res.status(status).json({ error: result.reason })
      }
    }

    // Toggle "new value each run"
    if (typeof body.freshPerRun === 'boolean') {
      const targetColName = body.newName ?? colName
      // Enabling it only makes sense for the types the freshener
      // transforms; reject on an unsupported type so it can't persist as
      // a no-op. The effective type is the
      // just-set newType if valid, else the column's current type.
      if (body.freshPerRun === true) {
        const setNow = await findById(req.workspaceId!, setId)
        const effectiveType =
          (typeof body.newType === 'string' && isTestDataSetColumnType(body.newType))
            ? body.newType
            : setNow?.columns.find((c) => c.name === targetColName)?.type
        if (effectiveType && !isFreshenableType(effectiveType)) {
          return res.status(400).json({
            error: `"New value each run" is only available for text and number columns, not "${effectiveType}".`,
          })
        }
      }
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.testDataSet.column_fresh_per_run_set,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.test_data_set,
          targetId: setId,
          meta: { name: targetColName, freshPerRun: body.freshPerRun },
        },
        () => setColumnFreshPerRun(req.workspaceId!, setId, targetColName, body.freshPerRun, req.user!.id),
      )
      if (!result.ok) {
        const status = result.reason === 'not-found' ? 404 : 400
        return res.status(status).json({ error: result.reason })
      }
    }

    res.json({ success: true })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to update column',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** POST /:setId/columns/preview-fresh — return one example of what a
 * "new value each run" column would produce for a given seed + type.
 * Powers the editor's "See a sample" affordance.
 *
 * Runs the EXACT same `freshenValue` helper the runtime resolver uses,
 * with a random sample token — so the preview matches real behavior and
 * never drifts (no re-implemented client-side copy). Each call uses a
 * fresh token, so re-clicking shows a different value, which is how the
 * operator learns the "changes each run" behavior. Read-only: touches
 * no Set state; the `testData.write` gate matches the sibling column
 * routes (this is a column-authoring aid). `setId` scopes the route for
 * consistency but the sample depends only on the posted seed + type. */
router.post('/:setId/columns/preview-fresh', requireWorkspacePermission('testData.write'), (req, res) => {
  const rawType = String(req.body?.type ?? 'string')
  if (!isTestDataSetColumnType(rawType)) {
    return res.status(400).json({
      error: `Unknown column type "${rawType}". Allowed: ${TEST_DATA_SET_COLUMN_TYPES.join(', ')}`,
    })
  }
  // Only preview types the freshener actually changes — the UI never
  // asks for others, but reject them so the endpoint's answer always
  // matches what a run would produce.
  if (!isFreshenableType(rawType)) {
    return res.status(400).json({
      error: `"New value each run" is only available for text and number columns, not "${rawType}".`,
    })
  }
  const seed = req.body?.seed !== undefined ? String(req.body.seed) : ''
  const sample = freshenValue(seed, rawType, deriveFreshToken([randomUUID()]))
  res.json({ sample })
})

/** DELETE /:setId/columns/:colName — delete a user column. */
router.delete(
  '/:setId/columns/:colName',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const setId = p(req.params.setId)
      const colName = p(req.params.colName)
      if (isSystemColumnName(colName)) {
        return res.status(403).json({
          error: `${colName} is system-managed; cannot be deleted`,
        })
      }
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.testDataSet.column_deleted,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.test_data_set,
          targetId: setId,
          meta: { name: colName },
        },
        () => deleteColumn(req.workspaceId!, setId, colName, req.user!.id),
      )
      if (!result.ok) {
        const status = result.reason === 'not-found' ? 404 : 400
        return res.status(status).json({ error: result.reason })
      }
      res.json({ success: true })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to delete column',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

// ── Rows ──────────────────────────────────────────────────────

/** POST /:setId/rows — append a row. Body shape: { values?:
 * Record<string,string> }. */
router.post('/:setId/rows', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const values: Record<string, string> = (req.body?.values && typeof req.body.values === 'object')
      ? Object.fromEntries(
          Object.entries(req.body.values as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]),
        )
      : {}
    const result = await addRow(req.workspaceId!, setId, { values }, req.user!.id)
    if (!result.ok) {
      const status = result.reason === 'not-found' ? 404 : 400
      return res.status(status).json({ error: result.reason })
    }
    res.status(201).json({ success: true, rowId: result.rowId })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to add row',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** PATCH /:setId/rows/:rowId — update row cells. Body shape:
 * { values: Record<string,string> }. Partial — unspecified
 * cells stay as-is. */
router.patch('/:setId/rows/:rowId', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const rowId = p(req.params.rowId)
    const values: Record<string, string> = (req.body?.values && typeof req.body.values === 'object')
      ? Object.fromEntries(
          Object.entries(req.body.values as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]),
        )
      : {}
    const result = await updateRowValues(req.workspaceId!, setId, rowId, values, req.user!.id)
    if (!result.ok) {
      const status = result.reason === 'not-found' ? 404 : 400
      return res.status(status).json({ error: result.reason })
    }
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to update row',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** DELETE /:setId/rows/:rowId — delete a row. */
router.delete('/:setId/rows/:rowId', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const result = await deleteRow(req.workspaceId!, p(req.params.setId), p(req.params.rowId), req.user!.id)
    if (!result.ok) return res.status(404).json({ error: result.reason })
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to delete row',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** POST /:setId/rows/:rowId/consumed — operator toggle of the
 * per-row `$CONSUMED` checkbox. Body: { consumed: boolean }. */
router.post(
  '/:setId/rows/:rowId/consumed',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const consumed = Boolean(req.body?.consumed)
      const result = await setRowConsumed(
        req.workspaceId!,
        p(req.params.setId),
        p(req.params.rowId),
        consumed,
        req.user!.id,
      )
      if (!result.ok) return res.status(404).json({ error: result.reason })
      res.json({ success: true })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to update $CONSUMED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

/** PATCH /:setId/rows/:rowId/variation — update a row's input-variation
 * metadata: { label?: string, needsReview?: boolean }. Renaming a
 * class label or clearing a "Please confirm" badge. The hidden
 * `variationKey` is not writable through this route. */
router.patch(
  '/:setId/rows/:rowId/variation',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const meta: { label?: string; needsReview?: boolean } = {}
      // Validate types up front — a wrong-typed field is a 400, not a
      // silent drop; and require at least one field so a no-op body can't
      // return success (which would also mask a not-found row).
      if ('label' in body) {
        if (typeof body.label !== 'string') {
          return res.status(400).json({ error: 'label must be a string' })
        }
        meta.label = body.label
      }
      if ('needsReview' in body) {
        if (typeof body.needsReview !== 'boolean') {
          return res.status(400).json({ error: 'needsReview must be a boolean' })
        }
        meta.needsReview = body.needsReview
      }
      if (meta.label === undefined && meta.needsReview === undefined) {
        return res.status(400).json({ error: 'provide label and/or needsReview' })
      }
      const result = await updateRowVariationMeta(
        req.workspaceId!,
        p(req.params.setId),
        p(req.params.rowId),
        meta,
        req.user!.id,
      )
      if (!result.ok) return res.status(404).json({ error: result.reason })
      res.json({ success: true })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to update row',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

/** POST /:setId/reset-consumed — bulk reset every row's
 * `$CONSUMED`. The slice-2 matrix editor's header action. */
router.post('/:setId/reset-consumed', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.testDataSet.consumed_reset,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.test_data_set,
        targetId: setId,
        meta: {},
      },
      () => resetConsumed(req.workspaceId!, setId, req.user!.id),
      (r) => (r.ok ? { reset: r.reset } : undefined),
    )
    if (!result.ok) return res.status(404).json({ error: result.reason })
    res.json({ success: true, reset: result.reset })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to reset $CONSUMED',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── CSV import + export ───────────────────────────────────────

/** POST /:setId/csv — CSV import. Client posts the already-parsed
 * shape (headers + rows + mode) so the server doesn't bundle a CSV
 * parser dep. The server applies the conflict-handling matrix via
 * `normalizeCsvImport` and writes via the mode-appropriate
 * repository helper. */
router.post('/:setId/csv', requireWorkspacePermission('testData.write'), async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const body = req.body ?? {}
    const mode = String(body.mode ?? 'append') as CsvUploadMode
    if (!['append', 'replace', 'merge'].includes(mode)) {
      return res.status(400).json({ error: `Unknown mode "${mode}"` })
    }
    const headers: string[] = Array.isArray(body.headers) ? body.headers.map((h: unknown) => String(h)) : []
    const rows: Array<Record<string, string>> = Array.isArray(body.rows) ? body.rows : []
    const keyColumn = body.keyColumn ? String(body.keyColumn) : undefined

    const set = await findById(req.workspaceId!, setId)
    if (!set) return res.status(404).json({ error: 'Test Data Set not found' })

    const normalized = normalizeCsvImport({
      columns: set.columns,
      headers,
      rows,
      mode,
      keyColumn,
    })
    if (!normalized.ok) {
      return res.status(400).json({
        error: normalized.reason,
        detail: normalized.detail,
        unknownHeaders: normalized.unknownHeaders,
        duplicates: normalized.duplicates,
      })
    }

    // Per-mode write. Each helper is workspace-scoped + idempotent
    // at the array-replace seam.
    let writeSummary: { appended?: number; updated?: number; total: number }
    if (mode === 'append') {
      const result = await appendRowsBulk(req.workspaceId!, setId, normalized.rows, req.user!.id)
      if (!result.ok) return res.status(400).json({ error: result.reason })
      writeSummary = { appended: result.appended, total: set.rows.length + result.appended }
    } else if (mode === 'replace') {
      const result = await replaceAllRows(req.workspaceId!, setId, normalized.rows, req.user!.id)
      if (!result.ok) return res.status(400).json({ error: result.reason })
      writeSummary = { total: result.total }
    } else {
      if (!keyColumn) return res.status(400).json({ error: 'merge mode requires keyColumn' })
      const result = await mergeRowsByKey(req.workspaceId!, setId, keyColumn, normalized.rows, req.user!.id)
      if (!result.ok) return res.status(400).json({ error: result.reason })
      writeSummary = { appended: result.appended, updated: result.updated, total: result.total }
    }

    // Audit once per upload — the per-row skip detail lives in
    // the response, not in the audit row (which would inflate
    // the audit table; the import-summary toast is the
    // operator-facing surface).
    await auditRepo.record({
      action: AUDIT_ACTIONS.testDataSet.csv_imported,
      actorUserId: req.user!.id,
      actorOrgId: req.org?._id,
      targetType: AUDIT_TARGET_TYPES.test_data_set,
      targetId: setId,
      result: 'success',
      meta: {
        mode,
        keyColumn: keyColumn ?? null,
        accepted: normalized.summary.accepted,
        skipped: normalized.summary.skippedCount,
        ...writeSummary,
      },
    })

    res.json({
      success: true,
      summary: normalized.summary,
      write: writeSummary,
    })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to import CSV',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** GET /:setId/csv — CSV export. Generates the CSV server-side so
 * sensitive columns can be flagged with a top-of-file warning
 * (per slice spec) and the export is audit-logged centrally
 * regardless of how a client downloaded it. */
router.get('/:setId/csv', async (req, res) => {
  try {
    const set = await findById(req.workspaceId!, p(req.params.setId))
    if (!set) return res.status(404).json({ error: 'Test Data Set not found' })

    // File columns can't round-trip through CSV (cells hold a
    // FileRef pointing at S3, not a string the spreadsheet can
    // carry). Exclude them from the export with a clear top-of-
    // file warning so the operator knows which columns are
    // missing.
    const sensitiveCols = set.columns.filter((c) => c.sensitive && c.type !== 'file').map((c) => c.name)
    const fileCols = set.columns.filter((c) => c.type === 'file').map((c) => c.name)
    const lines: string[] = []
    if (sensitiveCols.length > 0) {
      lines.push(
        `# WARNING: this export contains cleartext values for sensitive columns (${sensitiveCols.join(', ')}). Handle accordingly.`,
      )
    }
    if (fileCols.length > 0) {
      lines.push(
        `# NOTE: file-typed columns are not exported (CSV cannot carry their content). Skipped: ${fileCols.join(', ')}.`,
      )
    }
    // The shared builder, with the page's rules: defaults filled in, the
    // used-up column, secret values in clear under the warning above.
    lines.push(buildSetCsv(set, PAGE_CSV))

    await auditRepo.record({
      action: AUDIT_ACTIONS.testDataSet.csv_exported,
      actorUserId: req.user!.id,
      actorOrgId: req.org?._id,
      targetType: AUDIT_TARGET_TYPES.test_data_set,
      targetId: p(req.params.setId),
      result: 'success',
      meta: {
        rowCount: set.rows.length,
        includedSensitive: sensitiveCols.length > 0,
        sensitiveColumns: sensitiveCols,
      },
    })

    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${set.name.replace(/[^\w.-]+/g, '_')}.csv"`,
    )
    res.send(lines.join('\n'))
  } catch (error) {
    res.status(500).json({
      error: 'Failed to export CSV',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Consumed-state summary (for CSV-modal warning) ────────────

/** GET /:setId/consumed-summary — read-only count of how many
 * rows are currently `$CONSUMED`. The CSV upload modal calls this
 * to surface the "replacing will drop N consumed rows" warning
 * before the operator picks replace. */
router.get('/:setId/consumed-summary', async (req, res) => {
  try {
    const result = await countConsumed(req.workspaceId!, p(req.params.setId))
    if (!result.ok) return res.status(404).json({ error: result.reason })
    res.json({ consumed: result.consumed, total: result.total })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to read consumed summary',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── Sensitive-cell reveal audit ───────────────────────────────

/** POST /:setId/audit/cell-reveal — log a click-to-reveal on a
 * masked sensitive cell. The endpoint does nothing but record the
 * audit row; the masked → cleartext transition happens client-
 * side off of data the client already has.
 *
 * Body: { rowId: string, columnName: string }. The audit row IS
 * the write. The route is workspace-permission-gated so an
 * operator without `testData.read` can't fire reveal-audit rows
 * for content they couldn't see anyway. */
router.post('/:setId/audit/cell-reveal', async (req, res) => {
  try {
    const setId = p(req.params.setId)
    const rowId = String(req.body?.rowId ?? '')
    const columnName = String(req.body?.columnName ?? '')
    if (!rowId || !columnName) {
      return res.status(400).json({ error: 'rowId and columnName required' })
    }
    // Defense-in-depth: verify the column actually exists and is
    // sensitive before recording. Don't leak audit rows for non-
    // sensitive cells (no security signal there, just noise).
    const set = await findById(req.workspaceId!, setId)
    if (!set) return res.status(404).json({ error: 'Test Data Set not found' })
    const col = set.columns.find((c) => c.name === columnName)
    if (!col) return res.status(404).json({ error: 'column not found' })
    if (!col.sensitive) {
      return res.status(400).json({ error: 'column is not marked sensitive' })
    }

    await auditRepo.record({
      action: AUDIT_ACTIONS.testDataSet.sensitive_revealed,
      actorUserId: req.user!.id,
      actorOrgId: req.org?._id,
      targetType: AUDIT_TARGET_TYPES.test_data_set,
      targetId: setId,
      result: 'success',
      meta: { columnName, rowId, setName: set.name },
    })
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({
      error: 'Failed to record reveal',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

// ── File cell upload + clear ──────────────────────────────────
//
// Reuses the existing upload pipeline end-to-end:
// `multer.memoryStorage` → `uploadFileCell` (size cap → ext
// allowlist → magic-byte sniff → MIME allowlist → virus scan
// → S3 write) → repository's `setFileCell` persists the
// returned FileRef. No second file-upload primitive.

function fileCellMaxBytes(): number {
  const raw = process.env.MAX_SHARED_SET_FILE_MB
  const fallback = 25
  if (!raw) return fallback * 1024 * 1024
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback * 1024 * 1024
  return parsed * 1024 * 1024
}

function uploadWithErrorMapping(
  req: import('express').Request,
  res: import('express').Response,
  next: import('express').NextFunction,
): void {
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: fileCellMaxBytes(), files: 1 },
  }).single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      res.status(400).json({
        error: err.code,
        message:
          err.code === 'LIMIT_FILE_SIZE'
            ? `File exceeds the ${fileCellMaxBytes()}-byte per-file cap (MAX_SHARED_SET_FILE_MB).`
            : err.message,
      })
      return
    }
    if (err) {
      res.status(500).json({
        error: 'Upload failed',
        message: err instanceof Error ? err.message : String(err),
      })
      return
    }
    next()
  })
}

/** Strip path components / control chars / cap length. Mirrors
 * the legacy testData.ts helper — kept inline rather than
 * extracted to avoid a third cross-cut import (route filename is
 * stable across renames). */
function sanitizeFilename(raw: string): string {
  const stripped = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1)
  // eslint-disable-next-line no-control-regex
  const controlsStripped = stripped.replace(/[\x00-\x1F\x7F]+/g, '')
  return controlsStripped.slice(0, 200)
}

router.post(
  '/:setId/rows/:rowId/cells/:columnName/file',
  requireWorkspacePermission('testData.write'),
  uploadWithErrorMapping,
  async (req, res) => {
    try {
      const setId = p(req.params.setId)
      const rowId = p(req.params.rowId)
      const columnName = p(req.params.columnName)
      const orgId = req.org?._id
      if (!orgId) return res.status(401).json({ error: 'Authentication required' })
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' })

      const set = await findById(req.workspaceId!, setId)
      if (!set) return res.status(404).json({ error: 'Test Data Set not found' })
      const col = set.columns.find((c) => c.name === columnName)
      if (!col) return res.status(404).json({ error: 'column not found' })
      if (col.type !== 'file') {
        return res.status(400).json({ error: 'column is not file-typed' })
      }
      // Resolve the column's stable id BEFORE uploading bytes —
      // `uploadFileCell` writes to S3 under a key derived from
      // `(orgId, setId, columnId)` where columnId MUST be UUID-
      // shape (assertSafePathSegment gate). Lazy-backfill stamps
      // an id on legacy columns that predate slice 2.
      const resolved = await resolveColumnId(req.workspaceId!, setId, columnName)
      if (!resolved) return res.status(404).json({ error: 'column not found' })

      const originalName = sanitizeFilename(req.file.originalname)
      const result = await uploadFileCell({
        orgId,
        setId,
        columnId: resolved.id,
        originalName,
        uploadedMime: req.file.mimetype,
        buffer: req.file.buffer,
      })

      if (result.kind === 'scannerUnavailable') {
        return res.status(503).json({ error: 'Virus scanner unavailable', message: result.detail })
      }
      if (result.kind === 'rejected') {
        return res.status(400).json({
          error: `file-rejected:${result.stage}`,
          message: result.detail,
          ...(result.signatures ? { signatures: result.signatures } : {}),
        })
      }

      const write = await setFileCell(
        req.workspaceId!,
        setId,
        rowId,
        columnName,
        result.ref,
        req.user!.id,
        { fileGeneration: result.fileGeneration },
      )
      if (!write.ok) {
        // The set may have been deleted while the file was uploading.
        if (write.reason === 'not-found') await discardFilesIfSetDeleted(req.workspaceId!, orgId, setId)
        // The daily cleanup is deleting this exact stored file right now,
        // because no row used it. Uploading again a moment later stores
        // it afresh.
        if (write.reason === 'file-being-deleted') {
          return res.status(409).json({
            error: write.reason,
            message: 'This file is being cleaned up. Upload it again in a minute.',
          })
        }
        return res.status(write.reason === 'not-found' ? 404 : 400).json({
          error: write.reason,
        })
      }

      res.json({ success: true, file: result.ref, dedupHit: result.dedupHit })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to upload file cell',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

router.delete(
  '/:setId/rows/:rowId/cells/:columnName/file',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const result = await clearFileCell(
        req.workspaceId!,
        p(req.params.setId),
        p(req.params.rowId),
        p(req.params.columnName),
        req.user!.id,
      )
      if (!result.ok) {
        return res.status(result.reason === 'not-found' ? 404 : 400).json({
          error: result.reason,
        })
      }
      res.json({ success: true })
    } catch (error) {
      res.status(500).json({
        error: 'Failed to clear file cell',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

// hasWorkspacePermission imported for future fine-grained checks;
// silence unused-import warning here since the in-route gates
// use the middleware variant.
void hasWorkspacePermission

export default router
