/**
 * The one CSV builder for a Set. The page's download must come out as it
 * did before the builder moved out of its route, and an export's CSV must
 * hold row ids and saved values only.
 */
import { describe, expect, it } from 'vitest'
import { buildSetCsv, PAGE_CSV, ROW_ID_COLUMN } from '../csvExport.js'
import type { ITestDataSetColumn, ITestDataSetRow } from '@server/db/models/TestDataSet.js'

const col = (name: string, over: Partial<ITestDataSetColumn> = {}): ITestDataSetColumn =>
  ({ id: `c-${name}`, name, type: 'string', sensitive: false, system: false, ...over })

const SET = {
  columns: [
    col('$CONSUMED', { type: 'boolean', system: true }),
    col('email', { default: 'default@example.com' }),
    col('password', { sensitive: true }),
    col('receipt', { type: 'file' }),
    col('note'),
  ],
  rows: [
    { id: 'r1', values: { password: 'pw-1', note: 'has, a comma' }, consumed: true },
    { id: 'r2', values: { email: 'two@example.com', note: 'say "hi"\nthen go' }, consumed: false },
    { id: 'r3', values: { email: '' }, consumed: false },
  ] as ITestDataSetRow[],
}

describe('buildSetCsv', () => {
  it("writes the page's download as before: defaults filled in, used-up column, secrets in clear, no file columns", () => {
    expect(buildSetCsv(SET, PAGE_CSV)).toBe([
      '$CONSUMED,email,password,note',
      'true,default@example.com,pw-1,"has, a comma"',
      'false,two@example.com,,"say ""hi""\nthen go"',
      'false,,,',
    ].join('\n'))
  })

  it("writes an export's CSV: row ids first, saved values only, no used-up column, secret cells blank when asked", () => {
    const csv = buildSetCsv(SET, { fillDefaults: false, includeUsedUp: false, includeRowIds: true, secretCells: 'blank' })
    expect(csv).toBe([
      `${ROW_ID_COLUMN},email,password,note`,
      'r1,,,"has, a comma"',
      'r2,two@example.com,,"say ""hi""\nthen go"',
      'r3,,,',
    ].join('\n'))
  })
})
