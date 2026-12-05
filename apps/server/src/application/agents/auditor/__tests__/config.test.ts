/**
 * Auditor env-var parsing — unit tests.
 *
 * This module once also owned `parseAuditorTemperature` and
 * `resolveAuditorModel`; those have moved to the shared
 * `application/agents/resolveAgentConfig.ts` chain (covered by its own
 * test file). What's left here is `parseAuditorEnabled` — the
 * permissive boolean with the asymmetric "unset → enabled, malformed
 * → disabled" default. The asymmetry matters: a renamed/typo env var
 * should fail closed (auditor off + obvious symptom), not silently
 * re-enable against the operator's intent.
 */
import { describe, it, expect } from 'vitest'
import { parseAuditorEnabled } from '@server/application/agents/auditor/config.js'

describe('parseAuditorEnabled', () => {
  it('treats unset (undefined) as enabled', () => {
    expect(parseAuditorEnabled(undefined)).toBe(true)
  })

  it('treats "true" / "1" as enabled (case-insensitive, whitespace trimmed)', () => {
    expect(parseAuditorEnabled('true')).toBe(true)
    expect(parseAuditorEnabled('TRUE')).toBe(true)
    expect(parseAuditorEnabled('  true  ')).toBe(true)
    expect(parseAuditorEnabled('1')).toBe(true)
  })

  it('treats empty / "false" / typos as disabled', () => {
    expect(parseAuditorEnabled('')).toBe(false)
    expect(parseAuditorEnabled('false')).toBe(false)
    expect(parseAuditorEnabled('FALSE')).toBe(false)
    expect(parseAuditorEnabled('0')).toBe(false)
    expect(parseAuditorEnabled('no')).toBe(false)
    expect(parseAuditorEnabled('yes')).toBe(false)
    expect(parseAuditorEnabled('tru')).toBe(false)
    expect(parseAuditorEnabled('trueish')).toBe(false)
  })
})
