/**
 * retrieverFactory tests — pins env-parsing + kind→class wiring so a
 * future contributor can't silently regress the factory by deleting
 * a `case` branch or by mistyping a kind in the enum.
 *
 * Mirrors the shape of `mode.test.ts` (also env-driven) for
 * consistency.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  resolveRetrieverKind,
  getHintRetriever,
} from '@server/domain/hints/retrieval/retrieverFactory.js'
import { MongoHintRetriever } from '@server/domain/hints/retrieval/MongoHintRetriever.js'
import { LexicalHintRetriever } from '@server/domain/hints/retrieval/LexicalHintRetriever.js'
import { HybridHintRetriever } from '@server/domain/hints/retrieval/HybridHintRetriever.js'

const ORIGINAL = process.env.HINT_RETRIEVER

beforeEach(() => {
  delete process.env.HINT_RETRIEVER
})

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.HINT_RETRIEVER
  else process.env.HINT_RETRIEVER = ORIGINAL
})

describe('resolveRetrieverKind', () => {
  it('defaults to hybrid when HINT_RETRIEVER is unset', () => {
    expect(resolveRetrieverKind()).toBe('hybrid')
  })

  it('returns "dense" for HINT_RETRIEVER=dense', () => {
    process.env.HINT_RETRIEVER = 'dense'
    expect(resolveRetrieverKind()).toBe('dense')
  })

  it('returns "lexical" for HINT_RETRIEVER=lexical', () => {
    process.env.HINT_RETRIEVER = 'lexical'
    expect(resolveRetrieverKind()).toBe('lexical')
  })

  it('returns "hybrid" for HINT_RETRIEVER=hybrid', () => {
    process.env.HINT_RETRIEVER = 'hybrid'
    expect(resolveRetrieverKind()).toBe('hybrid')
  })

  it('returns "pgvector" for HINT_RETRIEVER=pgvector (factory throws later, but resolution itself succeeds)', () => {
    process.env.HINT_RETRIEVER = 'pgvector'
    expect(resolveRetrieverKind()).toBe('pgvector')
  })

  it('trims + lowercases the env value', () => {
    process.env.HINT_RETRIEVER = '  LEXICAL '
    expect(resolveRetrieverKind()).toBe('lexical')
  })

  it('falls back to hybrid + warns on unknown values (typo guard)', () => {
    process.env.HINT_RETRIEVER = 'gibberish'
    const log = vi.fn()
    expect(resolveRetrieverKind(log)).toBe('hybrid')
    expect(log).toHaveBeenCalledWith(
      'debug',
      expect.stringContaining('Unknown HINT_RETRIEVER value "gibberish"'),
    )
  })
})

describe('getHintRetriever', () => {
  it('returns a MongoHintRetriever for kind="dense"', () => {
    expect(getHintRetriever({ kind: 'dense' })).toBeInstanceOf(MongoHintRetriever)
  })

  it('returns a LexicalHintRetriever for kind="lexical"', () => {
    expect(getHintRetriever({ kind: 'lexical' })).toBeInstanceOf(LexicalHintRetriever)
  })

  it('returns a HybridHintRetriever for kind="hybrid"', () => {
    expect(getHintRetriever({ kind: 'hybrid' })).toBeInstanceOf(HybridHintRetriever)
  })

  it('throws a clear message for kind="pgvector" (not implemented)', () => {
    expect(() => getHintRetriever({ kind: 'pgvector' })).toThrow(/pgvector.*not implemented/i)
  })

  it('resolves from env when kind is omitted (hybrid default)', () => {
    expect(getHintRetriever()).toBeInstanceOf(HybridHintRetriever)
  })

  it('resolves from env when kind is omitted and HINT_RETRIEVER=lexical', () => {
    process.env.HINT_RETRIEVER = 'lexical'
    expect(getHintRetriever()).toBeInstanceOf(LexicalHintRetriever)
  })
})
