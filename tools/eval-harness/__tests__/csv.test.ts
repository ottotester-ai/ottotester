/**
 * CSV parse / stringify unit tests (eval harness).
 */
import { describe, it, expect } from 'vitest'
import { parseCsv, stringifyCsv } from '../src/csv.js'

describe('parseCsv', () => {
  it('parses a basic CSV into headers + rows', () => {
    const text = 'knob_id,model,maxTestCases\nbaseline,anthropic:sonnet,5\nbigger,anthropic:opus,5'
    const { headers, rows } = parseCsv(text)
    expect(headers).toEqual(['knob_id', 'model', 'maxTestCases'])
    expect(rows).toEqual([
      { knob_id: 'baseline', model: 'anthropic:sonnet', maxTestCases: '5' },
      { knob_id: 'bigger', model: 'anthropic:opus', maxTestCases: '5' },
    ])
  })

  it('handles quoted cells containing commas', () => {
    const text = 'knob_id,aiInstructions\nv1,"Focus on, the, checkout flow"'
    const { rows } = parseCsv(text)
    expect(rows[0]).toEqual({ knob_id: 'v1', aiInstructions: 'Focus on, the, checkout flow' })
  })

  it('handles escaped double quotes inside quoted cells', () => {
    const text = 'knob_id,aiInstructions\nv1,"Say ""hello"" politely"'
    const { rows } = parseCsv(text)
    expect(rows[0]).toEqual({ knob_id: 'v1', aiInstructions: 'Say "hello" politely' })
  })

  it('tolerates trailing newline and CRLF line endings', () => {
    const text = 'a,b\r\n1,2\r\n3,4\r\n'
    const { headers, rows } = parseCsv(text)
    expect(headers).toEqual(['a', 'b'])
    expect(rows).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ])
  })

  it('skips blank lines mid-CSV', () => {
    const text = 'a,b\n1,2\n\n3,4'
    const { rows } = parseCsv(text)
    expect(rows).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ])
  })

  it('fills missing trailing columns with empty string', () => {
    const text = 'a,b,c\n1,2'
    const { rows } = parseCsv(text)
    expect(rows[0]).toEqual({ a: '1', b: '2', c: '' })
  })

  it('returns empty headers and rows when given an empty string', () => {
    const { headers, rows } = parseCsv('')
    expect(headers).toEqual([])
    expect(rows).toEqual([])
  })

  it('returns empty headers and rows when given whitespace-only input', () => {
    const { headers, rows } = parseCsv('   \n  \n')
    expect(headers).toEqual([])
    expect(rows).toEqual([])
  })
})

describe('stringifyCsv', () => {
  it('serializes rows in the supplied column order', () => {
    const out = stringifyCsv(['a', 'b', 'c'], [{ a: '1', b: '2', c: '3' }])
    expect(out).toBe('a,b,c\n1,2,3')
  })

  it('quotes cells containing commas, quotes, or newlines', () => {
    const out = stringifyCsv(['a', 'b'], [{ a: 'with, comma', b: 'say "hi"' }])
    expect(out).toBe('a,b\n"with, comma","say ""hi"""')
  })

  it('treats missing keys as empty cells', () => {
    const out = stringifyCsv(['a', 'b', 'c'], [{ a: '1' }])
    expect(out).toBe('a,b,c\n1,,')
  })

  it('round-trips: parseCsv(stringifyCsv(...)) returns the same data', () => {
    const original = [
      { knob_id: 'baseline', model: 'sonnet', notes: 'simple' },
      { knob_id: 'v1', model: 'opus', notes: 'has, comma and "quotes"' },
    ]
    const csv = stringifyCsv(['knob_id', 'model', 'notes'], original)
    const { rows } = parseCsv(csv)
    expect(rows).toEqual(original)
  })
})
