/**
 * Dispatcher env-resolution tests.
 *
 * `resolvePollIntervalMs` parses the `CANDIDATE_PROPOSER_POLL_INTERVAL_SECONDS`
 * env var with clamping + invalid-value fallback. Pinning the
 * contract here so a future tightening of the bounds (or a
 * misconfiguration via the typo-prone env var name) surfaces in CI.
 *
 * Pattern mirrors the env-save/restore from
 * `domain/hints/retrieval/__tests__/fetchHints.test.ts:90-118` so
 * the suite is hermetic — a developer with the env var set in their
 * shell won't have the value wiped for the rest of the process.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { resolvePollIntervalMs } from '../dispatcher.js'

const ENV_KEY = 'CANDIDATE_PROPOSER_POLL_INTERVAL_SECONDS'
let saved: string | undefined

beforeEach(() => {
  saved = process.env[ENV_KEY]
  delete process.env[ENV_KEY]
})

afterEach(() => {
  if (saved === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = saved
})

describe('resolvePollIntervalMs', () => {
  it('returns the default (5 s) when the env var is unset', () => {
    expect(resolvePollIntervalMs()).toBe(5_000)
  })

  it('parses a valid integer-second value', () => {
    process.env[ENV_KEY] = '30'
    expect(resolvePollIntervalMs()).toBe(30_000)
  })

  it('parses a fractional-second value', () => {
    process.env[ENV_KEY] = '2.5'
    expect(resolvePollIntervalMs()).toBe(2_500)
  })

  it('clamps below the 1 s floor', () => {
    process.env[ENV_KEY] = '0.1'
    expect(resolvePollIntervalMs()).toBe(1_000)
  })

  it('clamps above the 5 min ceiling', () => {
    process.env[ENV_KEY] = '999'
    expect(resolvePollIntervalMs()).toBe(5 * 60 * 1_000)
  })

  it('falls back to default on non-numeric input', () => {
    process.env[ENV_KEY] = 'not-a-number'
    expect(resolvePollIntervalMs()).toBe(5_000)
  })

  it('falls back to default on zero / negative', () => {
    process.env[ENV_KEY] = '0'
    expect(resolvePollIntervalMs()).toBe(5_000)
    process.env[ENV_KEY] = '-1'
    expect(resolvePollIntervalMs()).toBe(5_000)
  })

  it('treats whitespace-only as unset (falls back to default)', () => {
    process.env[ENV_KEY] = '   '
    // Whitespace-only `parseFloat` returns NaN → Number.isFinite is
    // false → default.
    expect(resolvePollIntervalMs()).toBe(5_000)
  })
})
