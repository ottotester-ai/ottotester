/**
 * Env-var resolution tests for `infrastructure/embed/`. The lift
 * from `domain/hints/retrieval/embed.ts` added a
 * neutral canonical name + legacy fallback for the model and
 * dimensions vars, mirroring the existing pattern for the API key
 * and base URL:
 *
 *   EMBEDDING_MODEL       → HINT_EMBEDDING_MODEL (legacy, warn-once)
 *   EMBEDDING_DIMENSIONS  → HINT_EMBEDDING_DIMENSIONS (legacy, warn-once)
 *
 * These tests pin the resolution chain + the warn-once semantics so
 * a future change to the env layout (or accidental deletion of the
 * legacy fallback before deployments migrate) gets caught here.
 *
 * The underlying `embedText` / `tryEmbedText` / `embedTextsMany`
 * primitives are covered transparently via the hint-adapter wrapper
 * tests (`domain/hints/retrieval/__tests__/embed.test.ts`) — the
 * wrapper is now a one-liner over the infrastructure primitive, so
 * those tests double as primitive coverage. No need to duplicate.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  __resetEmbeddingDeprecationWarns,
} from '@server/infrastructure/embed/index.js'

const ENV_KEYS = [
  'EMBEDDING_MODEL',
  'EMBEDDING_DIMENSIONS',
  'HINT_EMBEDDING_MODEL',
  'HINT_EMBEDDING_DIMENSIONS',
] as const

// Save/restore any pre-existing env values so the test suite is
// hermetic. A developer (or CI step) that sets EMBEDDING_MODEL in
// their .env would otherwise have it wiped for the rest of the
// process when these tests run. Pattern mirrors
// `domain/hints/retrieval/__tests__/fetchHints.test.ts`.
const SAVED_ENV: Record<string, string | undefined> = {}

let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  for (const k of ENV_KEYS) {
    SAVED_ENV[k] = process.env[k]
    delete process.env[k]
  }
  __resetEmbeddingDeprecationWarns()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k]
    else process.env[k] = SAVED_ENV[k]
  }
  warnSpy.mockRestore()
})

describe('resolveEmbeddingModel', () => {
  it('returns the default model when neither env var is set', () => {
    expect(resolveEmbeddingModel()).toBe('second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('prefers the canonical EMBEDDING_MODEL over the legacy name', () => {
    process.env.EMBEDDING_MODEL = 'custom-model'
    process.env.HINT_EMBEDDING_MODEL = 'legacy-model'
    expect(resolveEmbeddingModel()).toBe('custom-model')
    // Canonical hit → no deprecation warning even when legacy is also set.
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('falls back to legacy HINT_EMBEDDING_MODEL and warns once', () => {
    process.env.HINT_EMBEDDING_MODEL = 'legacy-model'
    expect(resolveEmbeddingModel()).toBe('legacy-model')
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toMatch(/HINT_EMBEDDING_MODEL is deprecated/)
    // Second call should NOT re-warn (warn-once latch).
    resolveEmbeddingModel()
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('treats whitespace-only env values as unset', () => {
    process.env.EMBEDDING_MODEL = '   '
    process.env.HINT_EMBEDDING_MODEL = '   '
    expect(resolveEmbeddingModel()).toBe('second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16')
  })
})

describe('resolveEmbeddingDimensions', () => {
  it('returns the default 384 when neither env var is set', () => {
    expect(resolveEmbeddingDimensions()).toBe(384)
  })

  it('prefers the canonical EMBEDDING_DIMENSIONS over the legacy name', () => {
    process.env.EMBEDDING_DIMENSIONS = '512'
    process.env.HINT_EMBEDDING_DIMENSIONS = '256'
    expect(resolveEmbeddingDimensions()).toBe(512)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('falls back to legacy HINT_EMBEDDING_DIMENSIONS and warns once', () => {
    process.env.HINT_EMBEDDING_DIMENSIONS = '768'
    expect(resolveEmbeddingDimensions()).toBe(768)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toMatch(/HINT_EMBEDDING_DIMENSIONS is deprecated/)
    resolveEmbeddingDimensions()
    expect(warnSpy).toHaveBeenCalledTimes(1) // warn-once
  })

  it('falls back to the default when the env value is non-numeric (defense)', () => {
    // A deployment misconfiguration (e.g. EMBEDDING_DIMENSIONS=abc)
    // should not crash the embedder — it should land on the default
    // and let the next-startup config-check surface the typo. Same
    // defense applied to both canonical and legacy paths.
    process.env.EMBEDDING_DIMENSIONS = 'not-a-number'
    expect(resolveEmbeddingDimensions()).toBe(384)
    delete process.env.EMBEDDING_DIMENSIONS
    process.env.HINT_EMBEDDING_DIMENSIONS = 'not-a-number'
    expect(resolveEmbeddingDimensions()).toBe(384)
  })

  it('rejects zero or negative values (uses default instead)', () => {
    process.env.EMBEDDING_DIMENSIONS = '0'
    expect(resolveEmbeddingDimensions()).toBe(384)
    process.env.EMBEDDING_DIMENSIONS = '-1'
    expect(resolveEmbeddingDimensions()).toBe(384)
  })
})
