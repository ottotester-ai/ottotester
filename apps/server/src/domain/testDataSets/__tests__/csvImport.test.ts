/**
 * CSV import normalization — unit tests.
 *
 * Covers the conflict-handling matrix:
 *   - unknown headers reject the upload
 *   - merge mode requires a non-system key column
 *   - duplicate keys in the CSV (merge mode) reject the upload
 *   - blank keys skip with a warning
 *   - type-coercion failures skip the row with a per-cell detail
 *   - $CONSUMED parsing accepts true/false/1/0; unknown text
 *     surfaces as a skip
 *
 * Pure-function — no Mongo, no I/O.
 */
import { describe, it, expect } from 'vitest'
import { normalizeCsvImport, coerceCell } from '@server/domain/testDataSets/csvImport.js'
import type { ITestDataSetColumn } from '@server/db/models/TestDataSet.js'

const SYS: ITestDataSetColumn = {
  name: '$CONSUMED',
  type: 'boolean',
  sensitive: false,
  system: true,
}

function col(name: string, type: ITestDataSetColumn['type'], opts: Partial<ITestDataSetColumn> = {}): ITestDataSetColumn {
  return { name, type, sensitive: false, system: false, ...opts }
}

describe('coerceCell', () => {
  it('round-trips empty strings as empty', () => {
    expect(coerceCell('string', '')).toEqual({ ok: true, value: '' })
    expect(coerceCell('number', '   ')).toEqual({ ok: true, value: '' })
  })

  it('accepts numeric strings for number columns', () => {
    expect(coerceCell('number', '42')).toEqual({ ok: true, value: '42' })
    expect(coerceCell('number', '3.14')).toEqual({ ok: true, value: '3.14' })
  })

  it('rejects non-numeric strings for number columns', () => {
    const r = coerceCell('number', 'abc')
    expect(r.ok).toBe(false)
  })

  it('accepts boolean variants', () => {
    expect(coerceCell('boolean', 'true')).toEqual({ ok: true, value: 'true' })
    expect(coerceCell('boolean', '1')).toEqual({ ok: true, value: 'true' })
    expect(coerceCell('boolean', 'FALSE')).toEqual({ ok: true, value: 'false' })
    expect(coerceCell('boolean', '0')).toEqual({ ok: true, value: 'false' })
  })

  it('rejects file cells from CSV with a clear hint', () => {
    const r = coerceCell('file', 'foo.png')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(/upload files via the cell editor/)
  })

  it('normalizes dates to ISO', () => {
    const r = coerceCell('date', '2026-01-01')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })
})

describe('normalizeCsvImport', () => {
  const columns = [SYS, col('Email', 'string'), col('Age', 'number'), col('Active', 'boolean')]

  it('accepts a clean append upload', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['Email', 'Age'],
      rows: [
        { Email: 'a@x.com', Age: '30' },
        { Email: 'b@x.com', Age: '25' },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.rows).toHaveLength(2)
      expect(result.summary.accepted).toBe(2)
      expect(result.summary.skippedCount).toBe(0)
    }
  })

  it('rejects unknown headers', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['Email', 'Mystery'],
      rows: [{ Email: 'a@x.com', Mystery: 'x' }],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('unknown-headers')
      expect(result.unknownHeaders).toContain('Mystery')
    }
  })

  it("loads an export's CSV, skipping its row id column", () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['$ROW_ID', 'Email', 'Age'],
      rows: [{ $ROW_ID: 'r-export-1', Email: 'a@x.com', Age: '30' }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.rows).toHaveLength(1)
      expect(result.rows[0].values).toEqual({ Email: 'a@x.com', Age: '30' })
      expect(result.rows[0]).not.toHaveProperty('id', 'r-export-1')
    }
  })

  it('still rejects any other $ header', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['Email', '$OTHER'],
      rows: [{ Email: 'a@x.com', $OTHER: 'x' }],
    })
    expect(result.ok).toBe(false)
  })

  it('skips rows with type-coercion failures and surfaces the row number', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['Email', 'Age'],
      rows: [
        { Email: 'a@x.com', Age: 'thirty' }, // skip
        { Email: 'b@x.com', Age: '25' }, // ok
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.rows).toHaveLength(1)
      expect(result.summary.skippedCount).toBe(1)
      expect(result.summary.skipped[0].row).toBe(2)
      expect(result.summary.skipped[0].column).toBe('Age')
    }
  })

  it('merge mode requires a non-system key column', () => {
    const fail = normalizeCsvImport({
      columns,
      mode: 'merge',
      keyColumn: '$CONSUMED',
      headers: ['Email'],
      rows: [{ Email: 'a@x.com' }],
    })
    expect(fail.ok).toBe(false)
    if (!fail.ok) expect(fail.reason).toBe('key-system-locked')
  })

  it('merge mode rejects upload when CSV has duplicate keys', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'merge',
      keyColumn: 'Email',
      headers: ['Email', 'Age'],
      rows: [
        { Email: 'dup@x.com', Age: '20' },
        { Email: 'dup@x.com', Age: '30' },
      ],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('duplicate-keys-in-csv')
      expect(result.duplicates).toContain('dup@x.com')
    }
  })

  it('merge mode skips blank-key rows with a warning entry', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'merge',
      keyColumn: 'Email',
      headers: ['Email', 'Age'],
      rows: [
        { Email: '', Age: '20' }, // skip
        { Email: 'good@x.com', Age: '30' },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.rows).toHaveLength(1)
      expect(result.summary.skipped[0].reason).toBe('blank-key')
    }
  })

  it('$CONSUMED parses true/false/1/0 across rows', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['Email', '$CONSUMED'],
      rows: [
        { Email: 'a', $CONSUMED: 'true' },
        { Email: 'b', $CONSUMED: '1' },
        { Email: 'c', $CONSUMED: 'false' },
        { Email: 'd', $CONSUMED: 'maybe' }, // skip
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.rows).toHaveLength(3)
      expect(result.rows.map((r) => r.consumed)).toEqual([true, true, false])
      expect(result.summary.skippedCount).toBe(1)
    }
  })

  it('append mode tolerates duplicate keys (no key column = no key concept)', () => {
    const result = normalizeCsvImport({
      columns,
      mode: 'append',
      headers: ['Email'],
      rows: [
        { Email: 'a@x.com' },
        { Email: 'a@x.com' }, // ok in append
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.rows).toHaveLength(2)
  })
})
