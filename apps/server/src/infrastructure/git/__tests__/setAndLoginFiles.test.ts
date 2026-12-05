/**
 * An export's Set files and `logins.yaml`, written and read back.
 *
 * The Set is built through the real model, so it has the shape a stored
 * Set has (a Map for each row's values and file cells, defaults applied).
 */
import { describe, expect, it } from 'vitest'
import { TestDataSet } from '@server/db/models/TestDataSet.js'
import type { ICredential } from '@server/db/models/TestData.js'
import {
  parseLogins,
  parseTestDataSet,
  serializeLogins,
  serializeTestDataSet,
  setFolderName,
  type SetForExport,
} from '../serializers.js'

const FILE_REF = {
  sha256: 'a'.repeat(64), size: 12, originalName: 'receipt one.pdf', detectedMime: 'application/pdf',
  uploadedMime: 'application/pdf', scanResult: 'clean', scanProvider: 'mock', uploadedAt: new Date('2026-11-20T09:00:00.000Z'),
}
const SECRET_REF = { ...FILE_REF, sha256: 'b'.repeat(64), originalName: 'id card.png' }

function storedSet(): SetForExport {
  return new TestDataSet({
    _id: 'set-11112222', workspaceId: 'ws-1', name: 'Sign-up data', createdBy: 'u1', copiedFromSetId: 'orig-set',
    columns: [
      { id: 'c-consumed', name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
      { id: 'c-email', name: 'email', type: 'string', default: 'default@example.com', sensitive: false, system: false, freshPerRun: true },
      { id: 'c-pw', name: 'password', type: 'string', default: 'default-pw', sensitive: true, system: false },
      { id: 'c-file', name: 'receipt', type: 'file', sensitive: false, system: false },
      { id: 'c-idcard', name: 'idCard', type: 'file', sensitive: true, system: false },
      { id: 'c-note', name: 'note', type: 'string', sensitive: false, system: false, needsReview: true },
    ],
    rows: [
      // An upload saves one file reference; older cells hold `{ files: [...] }`.
      {
        id: 'r1', values: { password: 'pw-1', note: 'has, a comma' }, consumed: true, label: 'First', variationKey: 'email::min',
        fileValues: { 'c-file': FILE_REF, 'c-idcard': { files: [SECRET_REF] } },
      },
      { id: 'r2', values: { email: 'two@example.com', note: 'say "hi"\nthen go' }, consumed: false, needsReview: true },
      { id: 'r3', values: { email: '', password: '' }, consumed: false, fileValues: { 'c-file': { files: [FILE_REF] } } },
    ],
  }).toObject() as unknown as SetForExport
}

/** What a reader should get back for each row: id, values, file cells and
 * notes. Used-up state is never written. */
function rowsOf(set: SetForExport) {
  return set.rows.map((r) => {
    const values = r.values instanceof Map ? Object.fromEntries(r.values) : r.values
    const fileValues = r.fileValues instanceof Map ? Object.fromEntries(r.fileValues) : r.fileValues
    const out: Record<string, unknown> = { id: r.id, values }
    if (fileValues && Object.keys(fileValues).length > 0) out.fileValues = fileValues
    for (const k of ['label', 'variationKey', 'needsReview'] as const) if (r[k] !== undefined) out[k] = r[k]
    return out
  })
}

describe('Set files', () => {
  it('reads back every row, row id, value, default, empty cell and file cell, but not which rows were used up', () => {
    const set = storedSet()
    const out = serializeTestDataSet(set, { secrets: 'keep' })
    const back = parseTestDataSet(out.csv, out.settings)
    expect(back.id).toBe('set-11112222')
    expect(back.originId).toBe('orig-set')
    expect(back.name).toBe('Sign-up data')
    expect(back.secretsLeftOut).toBe(false)
    expect(back.columns).toEqual(set.columns)
    expect(back.rows).toEqual(rowsOf(set))
    expect(out.csv).not.toContain('$CONSUMED')
  })

  it("holds a CSV with row ids and saved values, no defaults filled in, and a settings file for the rest", () => {
    const out = serializeTestDataSet(storedSet(), { secrets: 'keep' })
    expect(out.csv.split('\n')[0]).toBe('$ROW_ID,email,password,note')
    expect(out.csv.split('\n')[1]).toBe('r1,,pw-1,"has, a comma"')
    expect(out.settings).toContain('freshPerRun: true')
    expect(out.settings).toContain('emptyCells:')
    expect(out.folder).toBe('sign-up-data-set-1111')
  })

  it('names each stored file once, beside its Set', () => {
    const out = serializeTestDataSet(storedSet(), { secrets: 'keep' })
    expect(out.files.map((f) => [f.path, f.columnId])).toEqual([
      [`files/${'a'.repeat(16)}-receipt_one.pdf`, 'c-file'],
      [`files/${'b'.repeat(16)}-id_card.png`, 'c-idcard'],
    ])
    expect(parseTestDataSet(out.csv, out.settings).files.map((f) => f.path)).toEqual(out.files.map((f) => f.path))
  })

  it("leaves out a secret column's values, default and files when written without secrets", () => {
    const out = serializeTestDataSet(storedSet(), { secrets: 'blank' })
    for (const secret of ['pw-1', 'default-pw', 'b'.repeat(16), 'id card', 'id_card']) {
      expect(out.csv).not.toContain(secret)
      expect(out.settings).not.toContain(secret)
    }
    expect(out.files.map((f) => f.columnId)).toEqual(['c-file'])
    const back = parseTestDataSet(out.csv, out.settings)
    expect(back.secretsLeftOut).toBe(true)
    expect(back.rows.map((r) => r.values.password)).toEqual([undefined, undefined, undefined])
    expect(back.columns.find((c) => c.name === 'password')).not.toHaveProperty('default')
    expect(back.rows[0].fileValues).toEqual({ 'c-file': FILE_REF })
  })

  it('refuses a CSV that is not one of these, or names a column the settings do not', () => {
    const out = serializeTestDataSet(storedSet(), { secrets: 'keep' })
    expect(() => parseTestDataSet('email,note\nx,y', out.settings)).toThrow('does not start with $ROW_ID')
    expect(() => parseTestDataSet('$ROW_ID,nope\nr1,x', out.settings)).toThrow("has a column its settings don't name: nope")
    expect(() => parseTestDataSet(out.csv, 'name: [')).toThrow('not readable')
  })

  it('reads back a Set whose only columns hold files', () => {
    const set = new TestDataSet({
      _id: 'set-files', workspaceId: 'ws-1', name: 'Uploads', createdBy: 'u1',
      columns: [
        { id: 'c-consumed', name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
        { id: 'c-file', name: 'receipt', type: 'file', sensitive: false, system: false },
      ],
      rows: [{ id: 'r1', values: {}, consumed: false, fileValues: { 'c-file': FILE_REF } }],
    }).toObject() as unknown as SetForExport
    const out = serializeTestDataSet(set, { secrets: 'keep' })
    expect(out.csv).toBe('$ROW_ID\nr1')
    expect(parseTestDataSet(out.csv, out.settings).rows).toEqual(rowsOf(set))
  })

  it('gives a Set with no usable name a folder all the same', () => {
    expect(setFolderName({ _id: 'abcdef123456', name: '!!!' })).toBe('set-abcdef12')
  })

  it('writes a form-schema Set\'s form and its uploaded files beside it, and reads the form back', () => {
    const schema = '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"name":{"type":"string"}}}'
    const set = new TestDataSet({
      _id: 'set-form1234', workspaceId: 'ws-1', name: 'Key Contacts', createdBy: 'u1',
      columns: [
        { id: 'c-consumed', name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
        { id: 'c-name', name: 'name', type: 'string', sensitive: false, system: false, formField: { path: 'name', pageId: 'name', required: 'always', maxLength: 35 } },
      ],
      rows: [{ id: 'r1', values: { name: 'Sue' }, consumed: false }],
      formSchema: {
        formId: 'form-1', name: 'Key Contacts', version: '1.0', fieldIdPattern: 'doubleDash',
        sourceFiles: [{ name: 'json_schema.json', text: schema }, { name: 'json_schema.json', text: '{"$defs":{}}' }],
        importedAt: new Date('2026-11-20T09:00:00.000Z'), importedByUserId: 'u1',
      },
    }).toObject() as unknown as SetForExport
    const out = serializeTestDataSet(set, { secrets: 'blank' })
    // Numbered, so two files with one name don't collide.
    expect(out.formSchemaFiles).toEqual([
      { path: 'form-schema/1-json_schema.json', text: schema },
      { path: 'form-schema/2-json_schema.json', text: '{"$defs":{}}' },
    ])
    // The settings name the files, never hold their text.
    expect(out.settings).not.toContain('$schema')
    const back = parseTestDataSet(out.csv, out.settings)
    expect(back.formSchema).toEqual({
      formId: 'form-1', name: 'Key Contacts', version: '1.0', fieldIdPattern: 'doubleDash',
      importedAt: '2026-11-20T09:00:00.000Z', importedByUserId: 'u1',
      files: [{ name: 'json_schema.json', path: 'form-schema/1-json_schema.json' }, { name: 'json_schema.json', path: 'form-schema/2-json_schema.json' }],
    })
    expect(back.columns.find((c) => c.name === 'name')!.formField).toEqual({ path: 'name', pageId: 'name', required: 'always', maxLength: 35 })
  })

  it('writes no form for a Set not made from one', () => {
    const out = serializeTestDataSet(storedSet(), { secrets: 'keep' })
    expect(out.formSchemaFiles).toEqual([])
    expect(parseTestDataSet(out.csv, out.settings)).not.toHaveProperty('formSchema')
  })

  it("reads back a Set of rows a form should refuse: its main Set, and each row's field and rule", () => {
    const set = new TestDataSet({
      _id: 'set-refused', workspaceId: 'ws-1', name: 'Sign-up: should be refused', createdBy: 'u1', refusedRowsOf: 'set-main',
      columns: [{ id: 'c-name', name: 'name', type: 'string', sensitive: false, system: false, formField: { path: 'name', required: 'always' } }],
      rows: [
        {
          id: 'r1', values: { name: '' }, consumed: false, label: 'Name (name) left empty', variationKey: 'refuse::name::required',
          refusal: { path: 'name', rule: 'required', answer: [{ path: 'country', value: 'USA' }] },
        },
        { id: 'r2', values: { name: '!!' }, consumed: false },
      ],
    }).toObject() as unknown as SetForExport
    const out = serializeTestDataSet(set, { secrets: 'keep' })
    const back = parseTestDataSet(out.csv, out.settings)
    expect(back.refusedRowsOf).toBe('set-main')
    expect(back.rows[0].refusal).toEqual({ path: 'name', rule: 'required', answer: [{ path: 'country', value: 'USA' }] })
    expect(back.rows[1]).not.toHaveProperty('refusal')
    expect(parseTestDataSet(serializeTestDataSet(storedSet(), { secrets: 'keep' }).csv, serializeTestDataSet(storedSet(), { secrets: 'keep' }).settings)).not.toHaveProperty('refusedRowsOf')
  })
})

describe('logins.yaml', () => {
  const LOGINS: ICredential[] = [
    {
      id: 'login-1', label: 'Admin', roles: ['Admin', 'Owner'], key: 'admin',
      steps: [{ name: 'default', method: 'basic', username: 'ada', password: 'pw-secret', totpSecret: 'TOTPSECRET', loginUrl: 'https://app.example.com/login' }],
      loginFixtureBinding: { mode: 'auto' },
    },
    { id: 'login-2', roles: ['Viewer'], steps: [{ name: 'default', method: 'bearer', token: 'tok-secret' }] },
  ] as ICredential[]

  it("reads back each login's id, roles, key, sign-in page and steps", () => {
    const { logins, secretsLeftOut } = parseLogins(serializeLogins(LOGINS, { secrets: 'keep' }))
    expect(secretsLeftOut).toBe(false)
    expect(logins).toEqual([
      LOGINS[0],
      { ...LOGINS[1], key: 'Viewer' },
    ])
  })

  it('leaves out every password, token, one-time-code secret and client secret when written without secrets', () => {
    const text = serializeLogins(LOGINS, { secrets: 'blank' })
    for (const secret of ['pw-secret', 'TOTPSECRET', 'tok-secret']) expect(text).not.toContain(secret)
    const { logins, secretsLeftOut } = parseLogins(text)
    expect(secretsLeftOut).toBe(true)
    expect(logins[0].steps[0]).toEqual({ name: 'default', method: 'basic', username: 'ada', loginUrl: 'https://app.example.com/login' })
  })

  it('refuses a file with no logins', () => {
    expect(() => parseLogins('formatVersion: 1\n')).toThrow('logins.yaml has no logins.')
  })
})
