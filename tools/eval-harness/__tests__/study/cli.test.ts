/**
 * Study CLI arg-parser unit tests.
 *
 * Pin the flag surface so a downstream rename / removal triggers a
 * test rather than a silent behavior change at runtime.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { parseStudyArgs } from '../../src/study/cli.js'

const SAVED = process.env.OTTOTESTER_API_TOKEN
beforeEach(() => { delete process.env.OTTOTESTER_API_TOKEN })
afterEach(() => {
  if (SAVED === undefined) delete process.env.OTTOTESTER_API_TOKEN
  else process.env.OTTOTESTER_API_TOKEN = SAVED
})

describe('parseStudyArgs', () => {
  it('throws when --api-token is missing AND env var unset', () => {
    expect(() => parseStudyArgs([])).toThrow(/api-token/)
  })

  it('reads OTTOTESTER_API_TOKEN as a fallback', () => {
    process.env.OTTOTESTER_API_TOKEN = 'otto_pat_envtoken'
    const args = parseStudyArgs([])
    expect(args.apiToken).toBe('otto_pat_envtoken')
  })

  it('trims whitespace + strips quotes from --api-token', () => {
    const args = parseStudyArgs(['--api-token', '  "otto_pat_x"  '])
    expect(args.apiToken).toBe('otto_pat_x')
  })

  it('accepts --corpus-dir (matches list-cells)', () => {
    const args = parseStudyArgs(['--api-token', 'x', '--corpus-dir', '/some/corpus'])
    expect(args.corpusDir).toBe('/some/corpus')
  })

  it('accepts --corpus as an alias', () => {
    const args = parseStudyArgs(['--api-token', 'x', '--corpus', '/some/corpus'])
    expect(args.corpusDir).toBe('/some/corpus')
  })

  it('--corpus-dir wins when both are supplied', () => {
    const args = parseStudyArgs([
      '--api-token', 'x',
      '--corpus-dir', '/canonical',
      '--corpus', '/alias',
    ])
    expect(args.corpusDir).toBe('/canonical')
  })

  it('parses comma-separated id filters', () => {
    const args = parseStudyArgs([
      '--api-token', 'x',
      '--scenarios', 'a,b,c',
      '--configs', 'd,e',
    ])
    expect(args.scenarios).toEqual(['a', 'b', 'c'])
    expect(args.configs).toEqual(['d', 'e'])
  })

  it('parses numeric flags as positive integers', () => {
    const args = parseStudyArgs([
      '--api-token', 'x',
      '--samples-per-trial', '3',
      '--timeout', '600',
      '--poll-interval', '10',
    ])
    expect(args.samplesPerTrial).toBe(3)
    expect(args.timeoutSeconds).toBe(600)
    expect(args.pollIntervalSeconds).toBe(10)
  })

  it('rejects non-positive numeric flags', () => {
    expect(() => parseStudyArgs(['--api-token', 'x', '--samples-per-trial', '0']))
      .toThrow(/positive integer/)
    expect(() => parseStudyArgs(['--api-token', 'x', '--timeout', 'abc']))
      .toThrow(/positive integer/)
  })

  it('fills in sensible defaults when flags are omitted', () => {
    const args = parseStudyArgs(['--api-token', 'x'])
    expect(args.samplesPerTrial).toBe(1)
    expect(args.baseUrl).toBe('http://localhost:3001')
    expect(args.timeoutSeconds).toBe(1800)
    expect(args.pollIntervalSeconds).toBe(5)
  })
})
