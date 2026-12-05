/**
 * The form-schema import's steps, without HTTP: what is saved, in what
 * order, and what is said when a step can't be saved.
 *
 * The planning is the real domain code: the files are read, the Sets built
 * and the rows to refuse planned exactly as an import does. Only the
 * writes, the variant lookup and the audit log are stand-ins, so each case
 * can make a write lose a race on purpose. That the writes themselves hold
 * against a real database is the form-schema route tests' job.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ITestDataSet } from '@server/db/models/TestDataSet.js'

const repo = vi.hoisted(() => ({
  createTestDataSet: vi.fn(),
  findById: vi.fn(),
  findFormSetsInVariant: vi.fn(),
  findRefusedSetOf: vi.fn(),
  replaceRefusedRows: vi.fn(),
  updateFromFormSchema: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('@server/domain/testDataSets/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/testDataSets/index.js')>()),
  createTestDataSet: repo.createTestDataSet,
  findById: repo.findById,
  findFormSetsInVariant: repo.findFormSetsInVariant,
  findRefusedSetOf: repo.findRefusedSetOf,
  replaceRefusedRows: repo.replaceRefusedRows,
  updateFromFormSchema: repo.updateFromFormSchema,
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findOneByIdInWorkspace: async (id: string) => (id === 'v-1' ? { _id: 'v-1', applicationId: 'app-1' } : null),
}))
vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditRepo: { record: repo.audit },
  AUDIT_ACTIONS: { testDataSet: { form_schema_imported: 'testDataSet.form_schema_imported' } },
  AUDIT_TARGET_TYPES: { test_data_set: 'test_data_set' },
}))

const { importFormSchemas, previewFormSchemas } = await import('../formSchemaSets.js')
const { buildFormSet, planRefusedRows, readFormSchemas } = await import('@server/domain/testDataSets/index.js')

const ACTOR = { workspaceId: 'ws-1', userId: 'u-1', orgId: 'org-1' }
const UPDATED_AT = new Date('2026-11-21T09:00:00.000Z')

/** A small form: a required name of at most 10 characters and a kind from
 * a list. `change` edits the schema, for a newer version. */
function formFile(change: (schema: Record<string, any>) => void = () => {}) {
  const schema: Record<string, any> = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'urn:form:a',
    title: 'Form A',
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string', title: 'Name', maxLength: 10 },
      kind: { type: 'string', title: 'Kind', enum: ['X', 'Y'] },
    },
  }
  change(schema)
  return { name: 'form-a.json', text: JSON.stringify(schema) }
}

/** The variant's saved Set for the form, built as an import builds it. */
function savedMainSet(): ITestDataSet {
  const [form] = readFormSchemas([formFile()]).forms
  const built = buildFormSet(form!, 'none')
  return {
    _id: 'set-main', workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1', name: 'Form A', createdBy: 'u-1',
    columns: built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false })),
    rows: built.rows.map((r, i) => ({ id: `r${i}`, values: { ...r.values }, consumed: false })),
    formSchema: { formId: 'urn:form:a', fieldIdPattern: 'none', sourceFiles: [], importedAt: new Date(0), importedByUserId: 'u-1' },
    createdAt: UPDATED_AT, updatedAt: UPDATED_AT,
  } as unknown as ITestDataSet
}

/** That Set's rows to refuse, as an earlier import made them. */
function savedRefusedSet(main: ITestDataSet): ITestDataSet {
  const plan = planRefusedRows(main.columns, main.rows[0], 200)
  return {
    _id: 'set-refused', workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1', name: 'Form A: should be refused', createdBy: 'u-1',
    refusedRowsOf: main._id,
    columns: main.columns.map((c) => ({ ...c })),
    rows: plan.rows.map((r, i) => ({ id: `rr${i}`, values: r.values, consumed: false, variationKey: r.variationKey, label: r.label, refusal: r.refusal })),
    createdAt: UPDATED_AT, updatedAt: UPDATED_AT,
  } as unknown as ITestDataSet
}

/** A save that echoes what it was given, as the repository returns it. */
function savesWhatItIsGiven(id: string) {
  return async (input: Record<string, any>) => ({
    ...input,
    _id: id,
    columns: (input.columns ?? []).map((c: Record<string, unknown>, i: number) => ({ ...c, id: `${id}-c${i}`, system: false })),
    rows: (input.rows ?? []).map((r: Record<string, unknown>, i: number) => ({ id: `${id}-r${i}`, consumed: false, ...r })),
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
  })
}
const duplicateKey = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 })

const body = (over: Record<string, unknown> = {}) => ({ variantId: 'v-1', applicationId: 'app-1', files: [formFile()], ...over })

beforeEach(() => {
  repo.findFormSetsInVariant.mockResolvedValue(new Map())
  repo.findRefusedSetOf.mockResolvedValue(null)
  repo.audit.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.resetAllMocks()
})

describe('the request', () => {
  it('is turned away when its variant is not this app\'s, or it has no files', async () => {
    expect(await previewFormSchemas('ws-1', body({ variantId: 'v-other' }))).toEqual({ ok: false, refusal: 'notFound', error: 'Variant not found' })
    expect(await importFormSchemas(ACTOR, body({ files: [] }))).toEqual({ ok: false, refusal: 'invalid', error: 'Add at least one file.' })
  })

  it('from a Set\'s page, refuses a file for a different form, in the preview and the import', async () => {
    const other = { ...savedMainSet(), formSchema: { ...savedMainSet().formSchema!, formId: 'urn:form:b' } }
    repo.findById.mockResolvedValue(other)
    const preview = await previewFormSchemas('ws-1', body({ setId: 'set-main' }))
    expect(preview.ok && preview.value.differentForm).toBe('This is a different form: Form A. Import it from the Data Sets tab to make its own Set.')
    expect(await importFormSchemas(ACTOR, body({ setId: 'set-main' }))).toEqual({
      ok: false, refusal: 'conflict', error: 'This is a different form: Form A. Import it from the Data Sets tab to make its own Set.',
    })
    expect(repo.updateFromFormSchema).not.toHaveBeenCalled()
  })
})

describe('an update', () => {
  it('is not saved when the Set changed since its preview', async () => {
    repo.findFormSetsInVariant.mockResolvedValue(new Map([['urn:form:a', savedMainSet()]]))
    const out = await importFormSchemas(ACTOR, body({ expected: { 'set-main': '2026-01-01T00:00:00.000Z' } }))
    expect(out.ok && out.value.failed).toEqual([{
      fileIndex: 0, fileName: 'form-a.json',
      message: 'Nothing was updated: this Set changed since you opened the preview. Open the file again to see the latest changes, then update.',
    }])
    expect(repo.updateFromFormSchema).not.toHaveBeenCalled()
    expect(repo.audit).not.toHaveBeenCalled()
  })

  it('makes no rows to refuse when the first row breaks a rule, and keeps the update saved', async () => {
    const main = savedMainSet()
    repo.findFormSetsInVariant.mockResolvedValue(new Map([['urn:form:a', main]]))
    repo.updateFromFormSchema.mockImplementation(async (_ws: string, _id: string, input: Record<string, any>) => ({
      ok: true,
      set: { ...main, columns: input.columns, rows: input.rows.map((r: Record<string, any>, i: number) => (i === 0 ? { ...r, values: { ...r.values, kind: 'Z' } } : r)) },
    }))
    const out = await importFormSchemas(ACTOR, body({ expected: { 'set-main': UPDATED_AT.toISOString() }, makeRowsToRefuse: true }))
    expect(out.ok && out.value.rowsToRefuseProblems).toEqual([{
      fileIndex: 0, fileName: 'form-a.json',
      title: 'No rows to refuse were made: the first row of this Set breaks a rule.',
      detail: 'Kind (kind) is "Z", which isn\'t one of its allowed values. Fix that cell, then update again. The update itself was saved.',
    }])
    expect(out.ok && out.value.updated).toHaveLength(1)
    expect(repo.createTestDataSet).not.toHaveBeenCalled()
  })
})

describe('the rows to refuse', () => {
  it('when another import made them first, says so, and the main Set stays made', async () => {
    repo.createTestDataSet
      .mockImplementationOnce(savesWhatItIsGiven('set-new'))
      .mockRejectedValueOnce(duplicateKey())
    const out = await importFormSchemas(ACTOR, body({ makeRowsToRefuse: true }))
    expect(out.ok && out.value.made).toEqual([{ fileIndex: 0, setId: 'set-new', name: 'Form A', madeUpCount: expect.any(Number) }])
    expect(out.ok && out.value.rowsToRefuseProblems).toEqual([{
      fileIndex: 0, fileName: 'form-a.json',
      title: 'The rows to refuse were not made.',
      detail: "Another import made this Set's rows to refuse at the same moment. Update again to make them from this file.",
    }])
    expect(repo.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'set-new', meta: expect.not.objectContaining({ rowsToRefuse: expect.anything() }) }))
  })

  // A newer version: a required zip is added, and the kind is gone, so the
  // rows to refuse gain one row and lose one.
  const newer = formFile((s) => {
    s.properties.zip = { type: 'string', title: 'Zip' }
    s.required = ['name', 'zip']
    delete s.properties.kind
  })

  function updateTo() {
    const main = savedMainSet()
    const refused = savedRefusedSet(main)
    repo.findFormSetsInVariant.mockResolvedValue(new Map([['urn:form:a', main]]))
    repo.findRefusedSetOf.mockResolvedValue(refused)
    repo.findById.mockResolvedValue(refused)
    repo.updateFromFormSchema.mockImplementation(async (_ws: string, _id: string, input: Record<string, any>) => ({
      ok: true, set: { ...main, columns: input.columns, rows: input.rows },
    }))
    return { main, refused }
  }

  it('show the rows added, removed and kept, in the preview', async () => {
    updateTo()
    const out = await previewFormSchemas('ws-1', body({ files: [newer] }))
    const [form] = (out.ok ? out.value.forms : []) as Array<Record<string, any>>
    expect(form).toMatchObject({ action: 'update', hasRowsToRefuse: true, rowsToRefuse: { changes: { added: 1, removed: 1, kept: 2 } } })
  })

  it('are made again on the retry from the Set as read again, keeping what changed meanwhile', async () => {
    const { refused } = updateTo()
    // Meanwhile the tester edited a cell the "too long" row doesn't break,
    // and added a row of their own.
    const later = new Date(UPDATED_AT.getTime() + 60_000)
    const reread = {
      ...refused,
      updatedAt: later,
      rows: [
        ...refused.rows.map((r) => (r.variationKey === 'refuse::name::tooLong' ? { ...r, values: { ...r.values, kind: 'Y' } } : r)),
        { id: 'mine', values: { name: '!!' }, consumed: false },
      ],
    }
    repo.findById.mockResolvedValue(reread)
    repo.replaceRefusedRows.mockResolvedValueOnce('changed').mockResolvedValueOnce('saved')
    const out = await importFormSchemas(ACTOR, body({ files: [newer], expected: { 'set-main': UPDATED_AT.toISOString() }, makeRowsToRefuse: true }))
    expect(out.ok && out.value.updated[0]!.rowsToRefuse).toEqual({ setId: 'set-refused', name: 'Form A: should be refused', rows: 4, added: 1, removed: 1, kept: 2 })
    expect(out.ok && out.value.rowsToRefuseProblems).toEqual([])
    expect(repo.replaceRefusedRows).toHaveBeenCalledTimes(2)
    // The second write is guarded by the version read again, and keeps the
    // edit and the added row.
    const [, current, , rows] = repo.replaceRefusedRows.mock.calls[1]!
    expect(current.updatedAt).toEqual(later)
    expect(rows.find((r: { variationKey?: string }) => r.variationKey === 'refuse::name::tooLong').values.kind).toBe('Y')
    expect(rows.find((r: { id: string }) => r.id === 'mine')).toMatchObject({ values: { name: '!!' } })
  })

  it('give up after the Set changed twice, with the update itself still saved', async () => {
    updateTo()
    repo.replaceRefusedRows.mockResolvedValue('changed')
    const out = await importFormSchemas(ACTOR, body({ files: [newer], expected: { 'set-main': UPDATED_AT.toISOString() }, makeRowsToRefuse: true }))
    expect(out.ok && out.value.rowsToRefuseProblems).toEqual([{
      fileIndex: 0, fileName: 'form-a.json',
      title: 'The rows to refuse were not made again.',
      detail: 'Someone changed that Set while this update ran. Update again to try once more. The update itself was saved.',
    }])
    expect(out.ok && out.value.updated).toEqual([expect.objectContaining({ setId: 'set-main', added: 1, gone: 1 })])
    expect(out.ok && out.value.updated[0]).not.toHaveProperty('rowsToRefuse')
    expect(repo.updateFromFormSchema).toHaveBeenCalledTimes(1)
    expect(repo.replaceRefusedRows).toHaveBeenCalledTimes(2)
  })
})
