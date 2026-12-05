/**
 * Making and updating Test Data Sets from a form's JSON Schema, through
 * the routes, against real Mongo.
 *
 * Real Mongo because what this has to prove only exists against real
 * rows: the one-Set-per-form unique index, the guarded update that refuses
 * a stale preview, row values stored in a map, and a copy to another
 * variant finding that variant's own Set for the form. The real forms are
 * simpler.grants.gov's, from the importer's fixtures.
 *
 * The permission middleware is stubbed, so this proves the routes ASK for
 * `testData.write` (which a Reviewer lacks); the permission matrix itself
 * is tested where it lives.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-form-schema-route'
const ORG = 'c1b2c3d4-0000-4000-8000-00000000000c'

const requestedActions: string[] = []
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: (action: string) => {
    requestedActions.push(action)
    return (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'casey@example.test', name: 'Casey Morgan', isSuperadmin: false } as never
      ;(req as unknown as { org: { _id: string } }).org = { _id: ORG }
      next()
    }
  },
}))

// A Set write keeps the repositories current; here it only records which
// Sets were reported.
const reported = vi.hoisted(() => ({ setIds: [] as string[] }))
vi.mock('@server/infrastructure/git/appRepo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/git/appRepo.js')>()),
  keepTestDataCurrent: async (_ws: string, refs: { setIds?: string[] }) => {
    reported.setIds.push(...(refs.setIds ?? []))
  },
}))

let available = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

const FIXTURES = join(__dirname, '..', '..', 'domain', 'testDataSets', '__tests__', 'fixtures', 'form-schemas')
const fixture = (path: string) => ({ name: path.split('/').pop()!, text: readFileSync(join(FIXTURES, path), 'utf8') })
const keyContacts = fixture('key_contacts/json_schema.json')
const narrative = fixture('project_narrative_attachment/json_schema.json')
const sf424 = fixture('sf424-api.json')

/** SF-424 as a newer version: a new required field, one gone, and a longer
 * limit on another. */
function sf424Version(version: string, change: (schema: any) => void) {
  const doc = JSON.parse(sf424.text)
  doc.form_version = version
  change(doc.json_schema)
  return { name: 'sf424-api.json', text: JSON.stringify(doc) }
}

let server: Server
let baseUrl = ''

beforeAll(async () => {
  if (!available) return
  await mongoose.connection.dropDatabase()
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  await TestDataSet.syncIndexes()
  const { default: router } = await import('@server/routes/testDataSets.js')
  const app = express()
  app.use(express.json({ limit: '10mb' }))
  app.use('/api/test-data-sets', (req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-a'
    next()
  }, router)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  if (!available) return
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

async function call(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}
const preview = (body: Record<string, unknown>) => call('POST', '/api/test-data-sets/form-schemas/preview', { variantId: 'v-local', applicationId: 'app-1', ...body })
const importForms = (body: Record<string, unknown>) => call('POST', '/api/test-data-sets/form-schemas', { variantId: 'v-local', applicationId: 'app-1', fieldIdPattern: 'doubleDash', names: {}, expected: {}, ...body })

async function sets(variantId = 'v-local') {
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  return TestDataSet.find({ workspaceId: 'ws-a', variantId }).lean<any[]>()
}

beforeEach(async () => {
  if (!available) return
  reported.setIds.length = 0
  const db = mongoose.connection.db!
  for (const c of ['testdatasets', 'variants', 'auditEvents']) await db.collection(c).deleteMany({})
  await db.collection('variants').insertMany([
    { _id: 'v-local' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Local', status: 'development', baseUrl: 'http://localhost:3000' },
    { _id: 'v-stg' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Staging', status: 'development', baseUrl: 'https://stg.example.test' },
    { _id: 'v-dev' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Hosted dev', status: 'development', baseUrl: 'https://dev.example.test' },
    { _id: 'v-other' as never, workspaceId: 'ws-a', applicationId: 'app-2', name: 'Other', status: 'development', baseUrl: 'https://other.example.test' },
  ])
})

describe.skipIf(!available)('form schema routes', () => {
  it('both routes ask for permission to change Test Data, which a Reviewer lacks', () => {
    expect(requestedActions.filter((a) => a === 'testData.write').length).toBeGreaterThanOrEqual(2)
  })

  it('refuses a variant of another app', async () => {
    const res = await preview({ variantId: 'v-other', files: [keyContacts] })
    expect(res.status).toBe(404)
  })

  it('previews three real forms without saving anything', async () => {
    const res = await preview({ files: [sf424, keyContacts, narrative] })
    expect(res.status).toBe(200)
    expect(res.body.refused).toEqual([])
    expect(res.body.forms.map((f: any) => [f.fileIndex, f.action, f.suggestedSetName, f.fieldCount, f.requiredCount, f.exampleRowCount, f.madeUpCount])).toEqual([
      [0, 'create', 'Application for Federal Assistance (SF-424)', 71, 36, 0, 36],
      [1, 'create', 'json_schema', 20, 9, 1, 0],
      [2, 'create', 'json_schema', 1, 0, 2, 0],
    ])
    expect(res.body.forms[0]).toMatchObject({ foundInside: true, version: '4.0', formId: '1623b310-85be-496a-b84b-34bdee22a68a' })
    expect(res.body.forms[1].lists).toEqual([{ column: 'key_contacts', maxItems: 4 }])
    expect(res.body.forms[2].blankFields).toEqual([{ column: 'attachments[0]', kind: 'appAssignedId' }])
    expect(await sets()).toHaveLength(0)
  })

  it('makes one Set per form, named by the tester, with columns, rows and the form kept', async () => {
    const res = await importForms({ files: [sf424, keyContacts, narrative], names: { 1: 'Key Contacts', 2: 'Project Narrative Attachment' } })
    expect(res.status).toBe(200)
    expect(res.body.failed).toEqual([])
    expect(res.body.made.map((m: any) => [m.name, m.madeUpCount])).toEqual([
      ['Application for Federal Assistance (SF-424)', 36],
      ['Key Contacts', 0],
      ['Project Narrative Attachment', 0],
    ])
    const all = await sets()
    const sf = all.find((s) => s.name.startsWith('Application'))!
    expect(sf.formSchema).toMatchObject({ formId: '1623b310-85be-496a-b84b-34bdee22a68a', version: '4.0', fieldIdPattern: 'doubleDash', importedByUserId: 'u-1' })
    expect(sf.formSchema.sourceFiles).toEqual([{ name: 'sf424-api.json', text: sf424.text }])
    expect(sf.columns.filter((c: any) => !c.system)).toHaveLength(71)
    expect(sf.rows).toHaveLength(1)
    const first = sf.columns.find((c: any) => c.name === 'contact_person--first_name')
    expect(first).toMatchObject({ needsReview: true, formField: { pageId: 'contact_person--first_name', required: 'always', maxLength: 35, madeUpCount: 1 } })
    const kc = all.find((s) => s.name === 'Key Contacts')!
    expect(kc.rows[0].values['key_contacts[0]--name--first_name']).toBe('Sue')
    expect(all.find((s) => s.name === 'Project Narrative Attachment')!.rows).toHaveLength(2)

    // The Set's page gets the uploaded files by name only.
    const page = await call('GET', `/api/test-data-sets/${sf._id}`)
    expect(page.body.set.formSchema).toMatchObject({ version: '4.0', sourceFileNames: ['sf424-api.json'] })
    expect(JSON.stringify(page.body)).not.toContain('"text"')
    // The catalog says which form each came from.
    const list = await call('GET', '/api/test-data-sets?variantId=v-local')
    expect(list.body.sets.find((s: any) => s._id === sf._id).formSchema).toMatchObject({ version: '4.0', fieldIdPattern: 'doubleDash' })

    const audits = await mongoose.connection.db!.collection('auditEvents').find({ action: 'testDataSet.form_schema_imported' }).toArray()
    expect(audits.map((a: any) => a.meta.made)).toEqual(['created', 'created', 'created'])
    // The audit rows come back in no set order: find SF-424's by its file.
    expect(audits.find((a: any) => a.meta.fileName === 'sf424-api.json')!.meta).toMatchObject({ formId: '1623b310-85be-496a-b84b-34bdee22a68a', version: '4.0', setName: 'Application for Federal Assistance (SF-424)', fileName: 'sf424-api.json' })
  })

  it('updates the form\'s Set on a newer version: new and gone fields, a changed rule, edited and renamed columns kept', async () => {
    await importForms({ files: [sf424] })
    const [set] = await sets()
    const { renameColumn, updateRowValues } = await import('@server/domain/testDataSets/index.js')
    await updateRowValues('ws-a', set._id, set.rows[0].id, { organization_name: 'Casey Research Institute' }, 'u-1')
    await renameColumn('ws-a', set._id, 'contact_person--first_name', 'Contact first name', 'u-1')
    const fresh = (await sets())[0]

    const v41 = sf424Version('4.1', (s) => {
      s.properties.applicant.properties.zip_plus4 = { type: 'string', title: 'Zip + 4' }
      s.properties.applicant.required = [...s.properties.applicant.required, 'zip_plus4']
      delete s.properties.revision_other_specify
      s.properties.contact_person.properties.first_name.maxLength = 40
    })
    const pre = await preview({ files: [v41] })
    expect(pre.body.forms[0]).toMatchObject({ action: 'update', version: '4.1', target: { setId: set._id, version: '4.0' } })
    expect(pre.body.forms[0].changes.newFields).toEqual([{ column: 'applicant--zip_plus4', required: 'always', filled: 'madeUp' }])
    expect(pre.body.forms[0].changes.goneFields).toEqual(['revision_other_specify'])
    expect(pre.body.forms[0].changes.changedRules).toEqual([{ column: 'Contact first name', changes: ['Now up to 40 characters, was 35.'] }])

    const res = await importForms({ files: [v41], expected: { [set._id]: pre.body.forms[0].target.updatedAt } })
    expect(res.body.failed).toEqual([])
    expect(res.body.updated).toEqual([{ fileIndex: 0, setId: set._id, name: set.name, version: '4.1', added: 1, gone: 1 }])
    const after = (await sets())[0]
    expect(await sets()).toHaveLength(1)
    expect(after.formSchema.version).toBe('4.1')
    expect(after.rows[0].values.organization_name).toBe('Casey Research Institute')
    expect(after.rows[0].values['Contact first name']).toBe(fresh.rows[0].values['Contact first name'])
    expect(after.columns.find((c: any) => c.name === 'Contact first name').formField.maxLength).toBe(40)
    expect(after.columns.find((c: any) => c.name === 'revision_other_specify').formField.notInForm).toBe(true)
    expect(after.columns.find((c: any) => c.name === 'applicant--zip_plus4')).toMatchObject({ needsReview: true })
    expect(after.rows[0].values['applicant--zip_plus4']).toBeTruthy()
    // Tests may read the Set, so its repositories are kept current.
    expect(reported.setIds).toContain(set._id)
  })

  it('refuses an update saved after the Set changed since its preview, changing nothing', async () => {
    await importForms({ files: [sf424] })
    const [set] = await sets()
    const v41 = sf424Version('4.1', (s) => { s.properties.extra_note = { type: 'string' } })
    const pre = await preview({ files: [v41] })
    const { updateRowValues } = await import('@server/domain/testDataSets/index.js')
    await updateRowValues('ws-a', set._id, set.rows[0].id, { organization_name: 'Changed meanwhile' }, 'u-1')

    const res = await importForms({ files: [v41], expected: { [set._id]: pre.body.forms[0].target.updatedAt } })
    expect(res.body.updated).toEqual([])
    expect(res.body.failed[0].message).toBe('Nothing was updated: this Set changed since you opened the preview. Open the file again to see the latest changes, then update.')
    const after = (await sets())[0]
    expect(after.formSchema.version).toBe('4.0')
    expect(after.columns.some((c: any) => c.name === 'extra_note')).toBe(false)
  })

  it('stops an update when a field\'s type changed and a stored value no longer fits', async () => {
    await importForms({ files: [sf424] })
    const [set] = await sets()
    const { updateRowValues } = await import('@server/domain/testDataSets/index.js')
    await updateRowValues('ws-a', set._id, set.rows[0].id, { project_title: 'Not a number' }, 'u-1')
    const fresh = (await sets())[0]
    const v42 = sf424Version('4.2', (s) => { s.properties.project_title = { type: 'number', title: 'Project Title' } })

    const pre = await preview({ files: [v42] })
    expect(pre.body.forms[0].problem).toBe("This Set can't be updated: project_title is now a number, and some of its values aren't numbers. Fix those values, or change the column's type, then update again.")
    const res = await importForms({ files: [v42], expected: { [set._id]: new Date(fresh.updatedAt).toISOString() } })
    expect(res.body.failed[0].message).toBe("Nothing was updated: project_title is now a number, and some of its values aren't numbers. Fix those values, or change the column's type, then update again.")
    expect((await sets())[0].formSchema.version).toBe('4.0')
  })

  it('holds one Set per form even when two imports race', async () => {
    const [a, b] = await Promise.all([importForms({ files: [sf424] }), importForms({ files: [sf424] })])
    expect(await sets()).toHaveLength(1)
    const failed = [...a.body.failed, ...b.body.failed]
    expect(failed).toHaveLength(1)
    // Which refusal the second import gets depends on when it reads. Read
    // before the first one's Set exists, it tries to make one and the index
    // refuses it. Read after, it takes the update path, and with no
    // preview of that Set it is refused as out of date. Either way nothing
    // is saved twice.
    expect([
      'Nothing was saved for this file: this variant got a Set for this form since you opened the preview. Add the file again to update that Set.',
      'Nothing was updated: this Set changed since you opened the preview. Open the file again to see the latest changes, then update.',
    ]).toContain(failed[0].message)
  })

  it('from a Set\'s page, refuses a file for a different form', async () => {
    await importForms({ files: [sf424] })
    const [set] = await sets()
    const other = { name: 'other.json', text: JSON.stringify({ $id: 'https://forms.test/key-contacts', title: 'Key Contacts', type: 'object', properties: { name: { type: 'string' } } }) }
    const pre = await preview({ files: [other], setId: set._id })
    expect(pre.body.differentForm).toBe('This is a different form: Key Contacts. Import it from the Data Sets tab to make its own Set.')
    const res = await importForms({ files: [other], setId: set._id, expected: { [set._id]: new Date(set.updatedAt).toISOString() } })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('This is a different form: Key Contacts. Import it from the Data Sets tab to make its own Set.')
  })

  it('a copy to another variant carries the form, its naming choice and each column\'s field details', async () => {
    await importForms({ files: [sf424] })
    const [source] = await sets()
    const { copySetToVariant } = await import('@server/domain/testDataSets/index.js')
    const result = await copySetToVariant({ workspaceId: 'ws-a', source, sourceVariantId: 'v-local', target: { variantId: 'v-dev', applicationId: 'app-1' }, actorUserId: 'u-1' })
    expect(result.kind).toBe('copied')
    const [copy] = await sets('v-dev')
    expect(copy.formSchema).toMatchObject({ formId: source.formSchema.formId, version: '4.0', fieldIdPattern: 'doubleDash' })
    expect(copy.columns.find((c: any) => c.name === 'contact_person--first_name').formField).toMatchObject({ pageId: 'contact_person--first_name', maxLength: 35 })
  })

  it('a copy into a variant that has its own Set for the form uses that Set, keeping its values', async () => {
    await importForms({ files: [sf424] })
    await importForms({ variantId: 'v-stg', files: [sf424Version('4.0', (s) => { delete s.properties.project_title }) ] })
    const [source] = await sets()
    const [staging] = await sets('v-stg')
    const { updateRowValues, copySetToVariant, findCopyOf } = await import('@server/domain/testDataSets/index.js')
    await updateRowValues('ws-a', staging._id, staging.rows[0].id, { organization_name: 'Staging value' }, 'u-1')

    const result = await copySetToVariant({ workspaceId: 'ws-a', source, sourceVariantId: 'v-local', target: { variantId: 'v-stg', applicationId: 'app-1' }, actorUserId: 'u-1' })
    expect(result.kind).toBe('columnsAdded')
    expect(result.copy._id).toBe(staging._id)
    if (result.kind === 'columnsAdded') expect(result.columns).toEqual(['project_title'])
    const after = await sets('v-stg')
    expect(after).toHaveLength(1)
    expect(after[0].rows[0].values.organization_name).toBe('Staging value')
    // A copied test that reads the source Set reads staging's.
    expect((await findCopyOf('ws-a', source._id, 'v-stg'))!._id).toBe(staging._id)
  })
})

describe.skipIf(!available)('rows the form should refuse', () => {
  const refusedOf = async (mainId: string) => (await sets()).find((s) => s.refusedRowsOf === mainId)

  it('makes no second Set unless asked', async () => {
    const res = await importForms({ files: [sf424] })
    expect(res.body.made[0]).not.toHaveProperty('rowsToRefuse')
    expect(await sets()).toHaveLength(1)
  })

  it('previews the rows, then makes a second Set beside the main one, one row per rule', async () => {
    const pre = await preview({ files: [sf424] })
    expect(pre.body.forms[0].rowsToRefuse).toMatchObject({
      rows: 98, byRule: { required: 39, notAllowed: 5, tooLong: 47, wrongFormat: 7 }, leftOut: 0, limit: 200,
    })
    expect(await sets()).toHaveLength(0)

    const res = await importForms({ files: [sf424], makeRowsToRefuse: true })
    const main = (await sets()).find((s) => s.formSchema)!
    const refused = (await refusedOf(main._id))!
    expect(res.body.made[0].rowsToRefuse).toEqual({ setId: refused._id, name: 'Application for Federal Assistance (SF-424): should be refused', rows: 98 })
    expect(refused.name).toBe('Application for Federal Assistance (SF-424): should be refused')
    // Only the main Set holds the form's id, so the one-Set-per-form rule still holds.
    expect(refused.formSchema).toBeUndefined()
    // Made by a person, so input variations never add rows to it.
    expect(refused.createdBy).toBe('u-1')
    expect(refused.rows).toHaveLength(98)
    for (const row of refused.rows) {
      expect(row.variationKey).toBe(`refuse::${row.refusal.path}::${row.refusal.rule}`)
      expect(row.label).toBeTruthy()
    }
    expect(refused.columns.some((c: any) => c.needsReview || c.freshPerRun)).toBe(false)
    expect(refused.columns.find((c: any) => c.name === 'contact_person--first_name').formField).toMatchObject({ pageId: 'contact_person--first_name', maxLength: 35 })

    const page = await call('GET', `/api/test-data-sets/${refused._id}`)
    expect(page.body.set.refusedFrom).toEqual({ setId: main._id, name: main.name, version: '4.0' })
    const list = await call('GET', '/api/test-data-sets?variantId=v-local')
    expect(list.body.sets.find((s: any) => s._id === refused._id).refusedRowsOf).toBe(main._id)
  })

  it('on an update, makes the rows again by field and rule, keeping edits, renamed labels and rows the tester added', async () => {
    await importForms({ files: [sf424], makeRowsToRefuse: true })
    const main = (await sets()).find((s) => s.formSchema)!
    const refused = (await refusedOf(main._id))!
    const { updateRowValues, updateRowVariationMeta, addRow } = await import('@server/domain/testDataSets/index.js')
    const empty = refused.rows.find((r: any) => r.variationKey === 'refuse::contact_person--first_name::required')
    const long = refused.rows.find((r: any) => r.variationKey === 'refuse::contact_person--first_name::tooLong')
    const renamed = refused.rows.find((r: any) => r.variationKey === 'refuse::organization_name::required')
    await updateRowValues('ws-a', refused._id, empty.id, { organization_name: 'Edited by the tester' }, 'u-1')
    await updateRowVariationMeta('ws-a', refused._id, renamed.id, { label: 'My own name for it' }, 'u-1')
    const mine = await addRow('ws-a', refused._id, { values: { organization_name: '!!' } }, 'u-1')
    const goneRows = refused.rows.filter((r: any) => r.refusal.path === 'project_title').length
    expect(goneRows).toBeGreaterThan(0)

    const v41 = sf424Version('4.1', (s) => {
      s.properties.applicant.properties.zip_plus4 = { type: 'string', title: 'Zip + 4' }
      s.properties.applicant.required = [...s.properties.applicant.required, 'zip_plus4']
      delete s.properties.project_title
      s.properties.contact_person.properties.first_name.maxLength = 40
    })
    const pre = await preview({ files: [v41] })
    expect(pre.body.forms[0].hasRowsToRefuse).toBe(true)
    expect(pre.body.forms[0].rowsToRefuse.changes).toEqual({ added: 1, removed: goneRows, kept: 98 - goneRows })

    const res = await importForms({ files: [v41], expected: { [main._id]: pre.body.forms[0].target.updatedAt }, makeRowsToRefuse: true })
    expect(res.body.rowsToRefuseProblems).toEqual([])
    expect(res.body.updated[0].rowsToRefuse).toEqual({ setId: refused._id, name: refused.name, rows: 98 + 1 - goneRows + 1, added: 1, removed: goneRows, kept: 98 - goneRows })
    const after = (await refusedOf(main._id))!
    expect(after.rows.filter((r: any) => r.refusal?.path === 'project_title')).toEqual([])
    expect(after.rows.find((r: any) => r.variationKey === 'refuse::applicant--zip_plus4::required')).toBeTruthy()
    const emptyAfter = after.rows.find((r: any) => r.id === empty.id)
    expect(emptyAfter.values.organization_name).toBe('Edited by the tester')
    expect(emptyAfter.values['contact_person--first_name']).toBe('')
    const longAfter = after.rows.find((r: any) => r.id === long.id)
    expect(longAfter.values['contact_person--first_name']).toHaveLength(41)
    expect(longAfter.label).toMatch(/over 40 characters$/)
    expect(after.rows.find((r: any) => r.id === renamed.id).label).toBe('My own name for it')
    expect(mine.ok && after.rows.find((r: any) => r.id === mine.rowId)).toMatchObject({ values: { organization_name: '!!' } })
    expect(reported.setIds).toContain(refused._id)
  })

  it('makes no empty second Set for a form with no rule a row can break', async () => {
    const notes = { name: 'notes.json', text: JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'Notes', type: 'object', properties: { note: { type: 'string' } } }) }
    const pre = await preview({ files: [notes] })
    expect(pre.body.forms[0].rowsToRefuse).toMatchObject({ rows: 0, problem: { title: 'No rows to refuse can be made.' } })
    const res = await importForms({ files: [notes], makeRowsToRefuse: true })
    expect(res.body.rowsToRefuseProblems).toEqual([{ fileIndex: 0, fileName: 'notes.json', title: 'No rows to refuse were made.', detail: 'This form has no rule that one row can break on its own.' }])
    expect(await sets()).toHaveLength(1)
  })

  it("names the cell to fix when the first row breaks a rule, and still saves the form's update", async () => {
    await importForms({ files: [sf424] })
    const [main] = await sets()
    const { updateRowValues } = await import('@server/domain/testDataSets/index.js')
    await updateRowValues('ws-a', main._id, main.rows[0].id, { submission_type: 'Draft' }, 'u-1')
    const v41 = sf424Version('4.1', (s) => { s.properties.extra_note = { type: 'string' } })
    const pre = await preview({ files: [v41] })
    expect(pre.body.forms[0].rowsToRefuse.problem.title).toBe('No rows to refuse can be made: the first row of this Set breaks a rule.')

    const res = await importForms({ files: [v41], expected: { [main._id]: pre.body.forms[0].target.updatedAt }, makeRowsToRefuse: true })
    expect(res.body.rowsToRefuseProblems).toEqual([{
      fileIndex: 0,
      fileName: 'sf424-api.json',
      title: 'No rows to refuse were made: the first row of this Set breaks a rule.',
      detail: 'Submission Type (submission_type) is "Draft", which isn\'t one of its allowed values. Fix that cell, then update again. The update to version 4.1 itself was saved.',
    }])
    expect((await sets()).find((s) => s._id === main._id).formSchema.version).toBe('4.1')
    expect(await refusedOf(main._id)).toBeUndefined()
  })

  it("a copy points at the target's copy of the main Set, or the target's own Set for the form", async () => {
    await importForms({ files: [sf424], makeRowsToRefuse: true })
    await importForms({ variantId: 'v-stg', files: [sf424] })
    const main = (await sets()).find((s) => s.formSchema)!
    const refused = (await refusedOf(main._id))!
    const [staging] = await sets('v-stg')
    const { copySetToVariant } = await import('@server/domain/testDataSets/index.js')
    const copy = (source: any, variantId: string) =>
      copySetToVariant({ workspaceId: 'ws-a', source, sourceVariantId: 'v-local', target: { variantId, applicationId: 'app-1' }, actorUserId: 'u-1' })

    await copy(main, 'v-dev')
    const toDev = await copy(refused, 'v-dev')
    const mainOnDev = (await sets('v-dev')).find((s) => s.formSchema)!
    expect(toDev.copy.refusedRowsOf).toBe(mainOnDev._id)
    expect(toDev.copy.rows[0].refusal).toEqual(refused.rows[0].refusal)

    const toStaging = await copy(refused, 'v-stg')
    expect(toStaging.copy.refusedRowsOf).toBe(staging._id)
  })

  it("a copy uses the rows to refuse the target's Set already has, and a copy made before its main Set is linked once it is there", async () => {
    await importForms({ files: [sf424], makeRowsToRefuse: true })
    await importForms({ variantId: 'v-stg', files: [sf424], makeRowsToRefuse: true })
    const main = (await sets()).find((s) => s.formSchema)!
    const refused = (await refusedOf(main._id))!
    const stagingMain = (await sets('v-stg')).find((s) => s.formSchema)!
    const stagingRefused = (await sets('v-stg')).find((s) => s.refusedRowsOf === stagingMain._id)!
    const { copySetToVariant } = await import('@server/domain/testDataSets/index.js')
    const copy = (source: any, variantId: string) =>
      copySetToVariant({ workspaceId: 'ws-a', source, sourceVariantId: 'v-local', target: { variantId, applicationId: 'app-1' }, actorUserId: 'u-1' })

    const toStaging = await copy(refused, 'v-stg')
    expect(toStaging.copy._id).toBe(stagingRefused._id)
    expect(await sets('v-stg')).toHaveLength(2)

    const early = await copy(refused, 'v-dev')
    expect(early.copy.refusedRowsOf).toBeUndefined()
    await copy(main, 'v-dev')
    const mainOnDev = (await sets('v-dev')).find((s) => s.formSchema)!
    const again = await copy(refused, 'v-dev')
    expect(again.copy._id).toBe(early.copy._id)
    expect((await sets('v-dev')).find((s) => s._id === early.copy._id).refusedRowsOf).toBe(mainOnDev._id)
  })

  it('holds a Set to one Set of rows to refuse in the database', async () => {
    await importForms({ files: [sf424], makeRowsToRefuse: true })
    const main = (await sets()).find((s) => s.formSchema)!
    const { createTestDataSet } = await import('@server/domain/testDataSets/index.js')
    await expect(createTestDataSet({
      workspaceId: 'ws-a', name: 'A second one', createdBy: 'u-1', variantId: 'v-local', applicationId: 'app-1', columns: [], refusedRowsOf: main._id,
    })).rejects.toThrow(/duplicate key/i)
  })
})
