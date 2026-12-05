/**
 * Making and updating Test Data Sets from a form's JSON Schema: the steps
 * behind the import and update dialogs, for one batch of files.
 *
 * Reading the request, planning what each file does, making or updating
 * each form's Set, making or remaking its Set of rows the form should
 * refuse, and recording the audit entries all happen here, in that order.
 * The route keeps only the permission check, the request body and the
 * status codes, so the next change to the import is made in one place.
 *
 * In `application/`, not the Test Data Sets domain: the domain may not
 * record to the audit log, and these steps write two Sets and an audit
 * entry per form. The pure planning stays in the domain
 * (`formSchemaImport`, `refusedRows`), and every write goes through the
 * Set repository; only the steps between them live here.
 */
import { randomUUID } from 'node:crypto'
import {
  alwaysRequiredCount,
  buildFormSet,
  createTestDataSet,
  findById,
  findFormSetsInVariant,
  findRefusedSetOf,
  isFormFieldIdPattern,
  maxRefusedRows,
  planFormSchemaUpdate,
  planRefusedRows,
  readFormSchemas,
  reconcileRefusedRows,
  refusedRowChanges,
  replaceRefusedRows,
  updateFromFormSchema,
  type FormFieldIdPattern,
  type FormSchemaUpload,
  type FormUpdatePlan,
  type ITestDataSet,
  type ITestDataSetColumn,
  type ITestDataSetRow,
  type ReadForm,
  type ReadFormSchemasResult,
  type RefusedRowsPlan,
  type TestDataSetColumnType,
} from '@server/domain/testDataSets/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'
import { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/index.js'

/** Most files one import takes. */
const MAX_FORM_SCHEMA_FILES = 50

/** Why a request was turned away, for the route to answer with: a request
 * that isn't well formed, a variant or Set that isn't there, or a file
 * that conflicts with the Set it is for. The words are the answer's. */
export type FormSchemaRefusal = { ok: false; refusal: 'invalid' | 'notFound' | 'conflict'; error: string }

/** A request's outcome: its result, or why it was turned away. */
export type FormSchemaOutcome<T> = { ok: true; value: T } | FormSchemaRefusal

/** Who is importing: the workspace, the person, and their organization for
 * the audit log. */
export interface FormSchemaActor {
  workspaceId: string
  userId: string
  orgId?: string
}

type FormSchemaRequest =
  | FormSchemaRefusal
  | { ok: true; variantId: string; applicationId: string; files: FormSchemaUpload[]; set?: ITestDataSet }

/** Read and check what both form-schema routes are sent: the variant and
 * its app, the files as text, and, for an update from a Set's page, the
 * Set. The variant must be this workspace's and belong to the app. */
async function readFormSchemaRequest(workspaceId: string, body: Record<string, unknown> | undefined): Promise<FormSchemaRequest> {
  const variantId = typeof body?.variantId === 'string' ? body.variantId.trim() : ''
  const applicationId = typeof body?.applicationId === 'string' ? body.applicationId.trim() : ''
  if (!variantId || !applicationId) return { ok: false, refusal: 'invalid', error: 'variantId and applicationId are required' }
  const variant = await variantRepo.findOneByIdInWorkspace(variantId, workspaceId)
  if (!variant || variant.applicationId !== applicationId) return { ok: false, refusal: 'notFound', error: 'Variant not found' }
  const raw = Array.isArray(body?.files) ? body.files : []
  if (raw.length === 0) return { ok: false, refusal: 'invalid', error: 'Add at least one file.' }
  if (raw.length > MAX_FORM_SCHEMA_FILES) return { ok: false, refusal: 'invalid', error: `Add at most ${MAX_FORM_SCHEMA_FILES} files at once.` }
  const files: FormSchemaUpload[] = []
  for (const f of raw) {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string' || typeof f.text !== 'string') {
      return { ok: false, refusal: 'invalid', error: 'Each file needs a name and its text.' }
    }
    files.push({ name: f.name, text: f.text })
  }
  let set: ITestDataSet | undefined
  if (body?.setId !== undefined) {
    const found = typeof body.setId === 'string' ? await findById(workspaceId, body.setId) : null
    if (!found || found.variantId !== variantId) return { ok: false, refusal: 'notFound', error: 'Test Data Set not found' }
    if (!found.formSchema) return { ok: false, refusal: 'invalid', error: 'This Set was not made from a form schema.' }
    set = found
  }
  return { ok: true, variantId, applicationId, files, set }
}

/** What one file will do: make a Set, or update one with the planned
 * change. */
type FormSchemaItem =
  | { form: ReadForm; action: 'create' }
  | { form: ReadForm; action: 'update'; set: ITestDataSet; plan: FormUpdatePlan }

interface FormSchemaBatch {
  read: ReadFormSchemasResult
  items: FormSchemaItem[]
  /** On a Set's page: the file is another form, named here. */
  differentForm?: string
}

/** Read the files and decide what each does. From a Set's page, the one
 * form updates that Set, unless the file is a different form. From the
 * Data Sets tab, a form whose identity the variant already has updates
 * its Set; any other makes a new one. Two files for one form in a batch:
 * the second is left out. */
async function planFormSchemaBatch(workspaceId: string, variantId: string, files: FormSchemaUpload[], set?: ITestDataSet): Promise<FormSchemaBatch> {
  const read = readFormSchemas(files)
  if (set) {
    const form = read.forms[0]
    if (!form) return { read, items: [] }
    const setFormId = set.formSchema!.formId
    if (form.formId && form.formId !== setFormId) {
      // A Set with no identity takes the file's, unless another Set
      // already has it.
      const taken = setFormId ? true : (await findFormSetsInVariant(workspaceId, variantId, [form.formId])).size > 0
      if (taken) return { read, items: [], differentForm: form.formName ?? form.suggestedSetName }
    }
    return {
      read,
      items: [{ form, action: 'update', set, plan: planFormSchemaUpdate(set, form, set.formSchema!.fieldIdPattern, randomUUID) }],
    }
  }
  const ids = read.forms.map((f) => f.formId).filter((id): id is string => !!id)
  const existing = await findFormSetsInVariant(workspaceId, variantId, ids)
  const seen = new Set<string>()
  const items: FormSchemaItem[] = []
  for (const form of read.forms) {
    if (form.formId) {
      if (seen.has(form.formId)) {
        read.refused.push({
          fileIndex: form.fileIndex,
          fileName: form.fileName,
          reason: 'Another file added here is the same form, by its id. This file will be left out.',
        })
        continue
      }
      seen.add(form.formId)
      const target = existing.get(form.formId)
      if (target) {
        items.push({ form, action: 'update', set: target, plan: planFormSchemaUpdate(target, form, target.formSchema!.fieldIdPattern, randomUUID) })
        continue
      }
    }
    items.push({ form, action: 'create' })
  }
  read.refused.sort((a, b) => a.fileIndex - b.fileIndex)
  return { read, items }
}

const TYPE_NOUNS: Record<TestDataSetColumnType, [string, string]> = {
  string: ['text', 'text'],
  number: ['a number', 'numbers'],
  boolean: ['yes/no', 'yes/no values'],
  date: ['a date', 'dates'],
  file: ['a file', 'files'],
}

/** Why an update can't be saved, in words, after `lead`. */
function updateProblem(plan: FormUpdatePlan, lead: string): string | undefined {
  if (plan.ok) return undefined
  if (plan.problem === 'typeChanged') {
    const [one, many] = TYPE_NOUNS[plan.newType]
    return `${lead} ${plan.column} is now ${one}, and some of its values aren't ${many}. Fix those values, or change the column's type, then update again.`
  }
  return `${lead} the form's new field ${plan.path} needs the column name ${plan.column}, which this Set already uses. Rename that column, then update again.`
}

const STALE_MESSAGE = 'Nothing was updated: this Set changed since you opened the preview. Open the file again to see the latest changes, then update.'

/** Why a Set's first row stops its rows to refuse, in words: a headline
 * and the cell to fix. Each row to refuse differs from the first row in one
 * cell only, so a first row that already breaks a rule would make every row
 * fail for the wrong reason. Nothing fixes the cell for the tester, since
 * any fix would be a guess. A preview says no rows can be made; after an
 * update, that the update itself held. */
function refusedProblemOf(
  problem: NonNullable<RefusedRowsPlan['problem']>,
  afterUpdate?: { version?: string },
  preview = false,
): { title: string; detail: string } {
  const field = `${problem.label ?? problem.column} (${problem.column})`
  const what = problem.rule === 'required'
    ? 'is empty, and the form requires it'
    : problem.rule === 'notAllowed'
      ? `is "${problem.value}", which isn't one of its allowed values`
      : problem.rule === 'tooLong'
        ? 'is longer than the form allows'
        : `is "${problem.value}", which isn't in the shape the form needs`
  const saved = afterUpdate
    ? (afterUpdate.version ? ` The update to version ${afterUpdate.version} itself was saved.` : ' The update itself was saved.')
    : ''
  return {
    title: `No rows to refuse ${preview ? 'can be' : 'were'} made: the first row of this Set breaks a rule.`,
    detail: `${field} ${what}. Fix that cell, then update again.${saved}`,
  }
}

/** Another import made a Set's rows to refuse at the same moment: this
 * one's rows weren't saved, and updating again makes them from this file. */
function raceProblem(version?: string): { title: string; detail: string } {
  return {
    title: 'The rows to refuse were not made.',
    detail: `Another import made this Set's rows to refuse at the same moment. Update again to make them from this file.${version ? ` The update to version ${version} itself was saved.` : ''}`,
  }
}

/** A form with no rule a row can break on its own gets no second Set: an
 * empty one would only add a Set to pick that checks nothing. */
function noRulesProblem(preview = false): { title: string; detail: string } {
  return {
    title: `No rows to refuse ${preview ? 'can be' : 'were'} made.`,
    detail: 'This form has no rule that one row can break on its own.',
  }
}

/** A form's rows to refuse, as the dialog shows them: counts by rule, the
 * rules that get none and why, and the rows left past the limit. Given the
 * Set's current rows to refuse, also how many are added, removed and kept.
 * With none, a form whose rules give no row is a problem, never an empty
 * second Set. */
function rowsToRefuseSummary(plan: RefusedRowsPlan, existing?: ITestDataSet | null) {
  const problem = plan.problem
    ? refusedProblemOf(plan.problem, undefined, true)
    : !existing && plan.rows.length === 0 ? noRulesProblem(true) : undefined
  return {
    rows: plan.rows.length,
    byRule: plan.byRule,
    skipped: plan.skipped,
    leftOut: plan.leftOut,
    limit: maxRefusedRows(),
    ...(problem ? { problem } : {}),
    ...(existing && !plan.problem ? { changes: refusedRowChanges(existing.rows, plan) } : {}),
  }
}

/** A Set's columns as a refused Set gets them: the same fields, each with
 * its form details. Without the main Set's Please confirm marks, which are
 * about the main Set's made-up values, and without "new value each run":
 * that keeps a saved record from clashing with an earlier run's, and a
 * refused row saves nothing, while a fresh value would fill a cell the row
 * leaves empty on purpose. */
function refusedColumnsOf(columns: readonly ITestDataSetColumn[]): Array<Omit<ITestDataSetColumn, 'system' | 'id'>> {
  return columns.filter((c) => !c.system).map((c) => {
    const { id: _id, system: _system, needsReview: _review, freshPerRun: _fresh, ...rest } = c
    const formField = c.formField ? (({ madeUpCount: _m, ...f }) => f)(c.formField) : undefined
    return { ...rest, ...(formField ? { formField } : {}) }
  })
}

/** Columns with ids, for planning on a Set not saved yet. */
function withIds(columns: ReadonlyArray<Omit<ITestDataSetColumn, 'system' | 'id'>>): ITestDataSetColumn[] {
  return columns.map((c, i) => ({ ...c, id: `planned-${i}`, system: false }))
}

function differentFormMessage(name: string): string {
  return `This is a different form: ${name}. Import it from the Data Sets tab to make its own Set.`
}

/**
 * Read the files and say what each will do, saving nothing: the preview
 * the import and update dialogs show. The answer is what the preview route
 * sends.
 */
export async function previewFormSchemas(
  workspaceId: string,
  body: Record<string, unknown> | undefined,
): Promise<FormSchemaOutcome<Record<string, unknown>>> {
  const request = await readFormSchemaRequest(workspaceId, body)
  if (!request.ok) return request
  const batch = await planFormSchemaBatch(workspaceId, request.variantId, request.files, request.set)
  const forms = await Promise.all(batch.items.map(async (item) => {
    const { form } = item
    const base = {
      fileIndex: form.fileIndex,
      fileName: form.fileName,
      foundInside: form.foundInside,
      ...(form.formId ? { formId: form.formId } : {}),
      ...(form.formName ? { formName: form.formName } : {}),
      ...(form.version ? { version: form.version } : {}),
      suggestedSetName: form.suggestedSetName,
      fieldCount: form.fields.length,
      requiredCount: alwaysRequiredCount(form),
      exampleRowCount: form.examples.length,
      lists: form.lists,
      blankFields: form.fields.filter((f) => f.blank).map((f) => ({ column: f.column, kind: f.blank! })),
      untypedFields: form.fields.filter((f) => f.untyped).map((f) => f.column),
    }
    if (item.action === 'create') {
      const built = buildFormSet(form, 'none')
      return {
        ...base,
        action: 'create' as const,
        madeUpCount: built.madeUpCount,
        rowsToRefuse: rowsToRefuseSummary(planRefusedRows(withIds(built.columns), built.rows[0], maxRefusedRows())),
      }
    }
    const refusedSet = await findRefusedSetOf(workspaceId, item.set._id)
    const madeUpCount = item.plan.ok
      ? item.plan.columns.reduce((n, c) => n + (c.formField?.madeUpCount && !item.set.columns.some((old) => old.id === c.id) ? c.formField.madeUpCount : 0), 0)
      : 0
    return {
      ...base,
      action: 'update' as const,
      madeUpCount,
      target: {
        setId: item.set._id,
        setName: item.set.name,
        ...(item.set.formSchema?.version ? { version: item.set.formSchema.version } : {}),
        updatedAt: item.set.updatedAt,
        fieldIdPattern: item.set.formSchema!.fieldIdPattern,
      },
      ...(item.plan.ok ? { changes: item.plan.changes } : {}),
      ...(updateProblem(item.plan, "This Set can't be updated:") ? { problem: updateProblem(item.plan, "This Set can't be updated:") } : {}),
      ...(item.plan.ok
        ? { rowsToRefuse: rowsToRefuseSummary(planRefusedRows(item.plan.columns, item.plan.rows[0], maxRefusedRows()), refusedSet) }
        : {}),
      // The dialog's "Also make a Set of rows the form should refuse"
      // starts selected when the Set already has one.
      hasRowsToRefuse: refusedSet !== null,
    }
  }))
  return {
    ok: true,
    value: {
      forms,
      refused: batch.read.refused,
      supporting: batch.read.supporting,
      ...(batch.differentForm ? { differentForm: differentFormMessage(batch.differentForm) } : {}),
    },
  }
}

type RowsToRefuseResult = { setId: string; name: string; rows: number; added?: number; removed?: number; kept?: number }

/** What an import saved, Set by Set: what the import route sends. */
export interface FormSchemaImportResult {
  made: Array<{ fileIndex: number; setId: string; name: string; madeUpCount: number; rowsToRefuse?: RowsToRefuseResult }>
  updated: Array<{ fileIndex: number; setId: string; name: string; version?: string; added: number; gone: number; rowsToRefuse?: RowsToRefuseResult }>
  failed: Array<{ fileIndex: number; fileName: string; message: string }>
  refused: ReadFormSchemasResult['refused']
  rowsToRefuseProblems: Array<{ fileIndex: number; fileName: string; title: string; detail: string }>
}

/**
 * Make or update the Sets. The files are read again here, never trusted
 * from the preview. Each new Set is named by the tester (`names`, by file
 * position) and uses the naming choice; an existing Set keeps its own. An
 * update is saved only if its Set hasn't changed since the preview
 * (`expected`, by Set id), and only in one write. With
 * `makeRowsToRefuse`, each form's Set of rows to refuse is made or made
 * again after its main Set is saved. Each Set saved is audited.
 */
export async function importFormSchemas(
  actor: FormSchemaActor,
  body: Record<string, unknown> | undefined,
): Promise<FormSchemaOutcome<FormSchemaImportResult>> {
  const { workspaceId, userId } = actor
  const request = await readFormSchemaRequest(workspaceId, body)
  if (!request.ok) return request
  const pattern: FormFieldIdPattern = isFormFieldIdPattern(body?.fieldIdPattern) ? body.fieldIdPattern : 'none'
  const names = (body?.names && typeof body.names === 'object' ? body.names : {}) as Record<string, unknown>
  const expected = (body?.expected && typeof body.expected === 'object' ? body.expected : {}) as Record<string, unknown>
  // "Also make a Set of rows the form should refuse".
  const makeRowsToRefuse = body?.makeRowsToRefuse === true
  const batch = await planFormSchemaBatch(workspaceId, request.variantId, request.files, request.set)
  if (batch.differentForm) return { ok: false, refusal: 'conflict', error: differentFormMessage(batch.differentForm) }

  const made: FormSchemaImportResult['made'] = []
  const updated: FormSchemaImportResult['updated'] = []
  const failed: FormSchemaImportResult['failed'] = []
  const rowsToRefuseProblems: FormSchemaImportResult['rowsToRefuseProblems'] = []

  /** Make the Set of rows a form should refuse beside its main Set.
   * Undefined when another import made that main Set's rows to refuse at
   * the same moment: a main Set has one, which the database holds to. */
  const makeRefusedSet = async (main: ITestDataSet, plan: RefusedRowsPlan): Promise<RowsToRefuseResult | undefined> => {
    try {
      const refused = await createTestDataSet({
        workspaceId,
        name: `${main.name}: should be refused`.slice(0, 200),
        createdBy: userId,
        variantId: request.variantId,
        applicationId: request.applicationId,
        columns: refusedColumnsOf(main.columns),
        rows: plan.rows.map((r) => ({ values: r.values, variationKey: r.variationKey, label: r.label, refusal: r.refusal })),
        refusedRowsOf: main._id,
      })
      return { setId: refused._id, name: refused.name, rows: plan.rows.length }
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err
      return undefined
    }
  }

  /** Make a main Set's rows to refuse again after it changed: rows keep
   * their identity, the tester's edits to other cells, and rows the tester
   * added. A Set changed meanwhile is read again, once. */
  const remakeRefusedSet = async (
    main: ITestDataSet,
    plan: RefusedRowsPlan,
    before: ITestDataSet,
    existing: ITestDataSet,
  ): Promise<RowsToRefuseResult | undefined> => {
    // The main Set as it was before this update: its first row tells the
    // tester's edits from the values the rows were made with, and its plan
    // tells a renamed row from one still as it was made.
    const oldBaseline = { ...(before.rows[0]?.values ?? {}) }
    const oldPlan = planRefusedRows(before.columns, before.rows[0], Number.MAX_SAFE_INTEGER)
    let current: ITestDataSet | null = existing
    for (let attempt = 0; attempt < 2 && current; attempt++) {
      const rows: ITestDataSetRow[] = reconcileRefusedRows(current.rows, oldBaseline, plan, randomUUID, oldPlan)
      const ids = new Map(current.columns.map((c) => [c.name, c.id]))
      const columns: ITestDataSetColumn[] = [
        ...current.columns.filter((c) => c.system),
        ...refusedColumnsOf(main.columns).map((c) => ({ ...c, id: ids.get(c.name) ?? randomUUID(), system: false })),
      ]
      if (await replaceRefusedRows(workspaceId, current, columns, rows, userId) === 'saved') {
        return { setId: current._id, name: current.name, rows: rows.length, ...refusedRowChanges(current.rows, plan) }
      }
      current = await findById(workspaceId, existing._id)
    }
    return undefined
  }
  const audit = (setId: string, meta: Record<string, unknown>) => auditRepo.record({
    action: AUDIT_ACTIONS.testDataSet.form_schema_imported,
    actorUserId: userId,
    actorOrgId: actor.orgId,
    targetType: AUDIT_TARGET_TYPES.test_data_set,
    targetId: setId,
    result: 'success',
    meta,
  })
  const formMeta = (form: ReadForm) => ({
    formId: form.formId ?? null,
    formName: form.formName ?? null,
    version: form.version ?? null,
    fileName: form.fileName,
  })

  for (const item of batch.items) {
    const { form } = item
    const now = new Date()
    if (item.action === 'create') {
      const rawName = names[String(form.fileIndex)]
      const name = (typeof rawName === 'string' && rawName.trim() ? rawName.trim() : form.suggestedSetName).slice(0, 200)
      const built = buildFormSet(form, pattern)
      try {
        const set = await createTestDataSet({
          workspaceId,
          name,
          createdBy: userId,
          variantId: request.variantId,
          applicationId: request.applicationId,
          columns: built.columns,
          rows: built.rows,
          formSchema: {
            ...(form.formId ? { formId: form.formId } : {}),
            ...(form.formName ? { name: form.formName } : {}),
            ...(form.version ? { version: form.version } : {}),
            fieldIdPattern: pattern,
            sourceFiles: form.sourceFiles,
            importedAt: now,
            importedByUserId: userId,
          },
        })
        let rowsToRefuse: RowsToRefuseResult | undefined
        if (makeRowsToRefuse) {
          const refusedPlan = planRefusedRows(set.columns, set.rows[0], maxRefusedRows())
          const where = { fileIndex: form.fileIndex, fileName: form.fileName }
          if (refusedPlan.problem) rowsToRefuseProblems.push({ ...where, ...refusedProblemOf(refusedPlan.problem) })
          else if (refusedPlan.rows.length === 0) rowsToRefuseProblems.push({ ...where, ...noRulesProblem() })
          else {
            rowsToRefuse = await makeRefusedSet(set, refusedPlan)
            if (!rowsToRefuse) rowsToRefuseProblems.push({ ...where, ...raceProblem() })
          }
        }
        made.push({ fileIndex: form.fileIndex, setId: set._id, name: set.name, madeUpCount: built.madeUpCount, ...(rowsToRefuse ? { rowsToRefuse } : {}) })
        await audit(set._id, { made: 'created', setName: set.name, ...formMeta(form), ...(rowsToRefuse ? { rowsToRefuse: rowsToRefuse.rows } : {}) })
      } catch (err) {
        // Another import made this form's Set first.
        if (!isDuplicateKeyError(err)) throw err
        failed.push({ fileIndex: form.fileIndex, fileName: form.fileName, message: 'Nothing was saved for this file: this variant got a Set for this form since you opened the preview. Add the file again to update that Set.' })
      }
      continue
    }
    const { set, plan } = item
    // The update's own problem first: it is the true reason, whether or
    // not the Set also changed since the preview.
    if (!plan.ok) {
      failed.push({ fileIndex: form.fileIndex, fileName: form.fileName, message: updateProblem(plan, 'Nothing was updated:')! })
      continue
    }
    const expectedAt = expected[set._id]
    if (typeof expectedAt !== 'string' || new Date(expectedAt).getTime() !== new Date(set.updatedAt).getTime()) {
      failed.push({ fileIndex: form.fileIndex, fileName: form.fileName, message: STALE_MESSAGE })
      continue
    }
    const result = await updateFromFormSchema(workspaceId, set._id, {
      expectedUpdatedAt: set.updatedAt,
      columns: plan.columns,
      rows: plan.rows,
      formSchema: {
        ...set.formSchema!,
        ...(set.formSchema!.formId ?? form.formId ? { formId: set.formSchema!.formId ?? form.formId } : {}),
        ...(form.formName ? { name: form.formName } : {}),
        ...(form.version ? { version: form.version } : { version: undefined }),
        sourceFiles: form.sourceFiles,
        importedAt: now,
        importedByUserId: userId,
      },
      actorUserId: userId,
    })
    if (!result.ok) {
      failed.push({ fileIndex: form.fileIndex, fileName: form.fileName, message: result.reason === 'stale' ? STALE_MESSAGE : 'Nothing was updated: this Set was deleted.' })
      continue
    }
    let rowsToRefuse: RowsToRefuseResult | undefined
    // Cleared, the Set of rows to refuse is left as it is.
    if (makeRowsToRefuse) {
      const refusedPlan = planRefusedRows(result.set.columns, result.set.rows[0], maxRefusedRows())
      const where = { fileIndex: form.fileIndex, fileName: form.fileName }
      if (refusedPlan.problem) {
        rowsToRefuseProblems.push({ ...where, ...refusedProblemOf(refusedPlan.problem, { version: form.version }) })
      } else {
        const existing = await findRefusedSetOf(workspaceId, set._id)
        if (!existing && refusedPlan.rows.length === 0) {
          rowsToRefuseProblems.push({ ...where, ...noRulesProblem() })
        } else if (!existing) {
          rowsToRefuse = await makeRefusedSet(result.set, refusedPlan)
          if (!rowsToRefuse) rowsToRefuseProblems.push({ ...where, ...raceProblem(form.version) })
        } else {
          rowsToRefuse = await remakeRefusedSet(result.set, refusedPlan, set, existing)
          if (!rowsToRefuse) {
            rowsToRefuseProblems.push({
              ...where,
              title: 'The rows to refuse were not made again.',
              detail: `Someone changed that Set while this update ran. Update again to try once more.${form.version ? ` The update to version ${form.version} itself was saved.` : ' The update itself was saved.'}`,
            })
          }
        }
      }
    }
    updated.push({
      fileIndex: form.fileIndex,
      setId: set._id,
      name: set.name,
      ...(form.version ? { version: form.version } : {}),
      added: plan.changes.newFields.length,
      gone: plan.changes.goneFields.length,
      ...(rowsToRefuse ? { rowsToRefuse } : {}),
    })
    await audit(set._id, {
      made: 'updated',
      setName: set.name,
      ...formMeta(form),
      added: plan.changes.newFields.length,
      gone: plan.changes.goneFields.length,
      ...(rowsToRefuse ? { rowsToRefuse: rowsToRefuse.rows } : {}),
    })
  }

  // From a Set's page there is one Set, so its refusal is the answer.
  if (request.set && failed.length > 0 && updated.length === 0) {
    return { ok: false, refusal: 'conflict', error: failed[0].message }
  }
  return { ok: true, value: { made, updated, failed, refused: batch.read.refused, rowsToRefuseProblems } }
}
