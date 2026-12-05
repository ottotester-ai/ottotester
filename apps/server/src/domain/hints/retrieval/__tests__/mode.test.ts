/**
 * Mode-resolution tests.
 *
 * `resolveRetrievalMode` is the single seam where env config decides
 * which retrieval path runs. The defaults are load-bearing — wrong
 * default in prod could ship behavior change unexpectedly — so
 * they're locked in tests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { resolveRetrievalMode } from '@server/domain/hints/retrieval/mode.js'

const ENV_KEYS = ['HINT_RETRIEVAL_MODE', 'NODE_ENV'] as const

describe('resolveRetrievalMode', () => {
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = {}
    for (const k of ENV_KEYS) saved[k] = process.env[k]
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('returns explicit `topk` when env is set to topk', () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    expect(resolveRetrievalMode()).toBe('topk')
  })

  it('returns explicit `rag` when env is set to rag', () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    expect(resolveRetrievalMode()).toBe('rag')
  })

  it('returns explicit `dual` when env is set to dual', () => {
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    expect(resolveRetrievalMode()).toBe('dual')
  })

  it('is case-insensitive and trims whitespace', () => {
    process.env.HINT_RETRIEVAL_MODE = '  Dual '
    expect(resolveRetrievalMode()).toBe('dual')
  })

  it('accepts the legacy `shadow` env value as an alias for `dual` (deprecation window)', () => {
    process.env.HINT_RETRIEVAL_MODE = 'shadow'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(resolveRetrievalMode()).toBe('dual')
    } finally {
      warn.mockRestore()
    }
  })

  it('defaults to `rag` (relevance) in production when env is unset', () => {
    delete process.env.HINT_RETRIEVAL_MODE
    process.env.NODE_ENV = 'production'
    expect(resolveRetrievalMode()).toBe('rag')
  })

  it('still reverts to `topk` when explicitly set (kill switch)', () => {
    process.env.NODE_ENV = 'production'
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    expect(resolveRetrievalMode()).toBe('topk')
  })

  it('defaults to `dual` in non-production when env is unset', () => {
    delete process.env.HINT_RETRIEVAL_MODE
    process.env.NODE_ENV = 'development'
    expect(resolveRetrievalMode()).toBe('dual')
  })

  it('falls back to non-prod default for unknown values', () => {
    process.env.HINT_RETRIEVAL_MODE = 'gibberish'
    process.env.NODE_ENV = 'development'
    expect(resolveRetrievalMode()).toBe('dual')
  })
})
