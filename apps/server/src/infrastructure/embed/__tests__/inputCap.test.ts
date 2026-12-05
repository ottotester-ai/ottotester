/**
 * Input-length cap for the bundled embedding model.
 *
 * The bundled all-MiniLM model was trained on at most 256 word pieces (its
 * model card truncates longer input), and we serve it with a 512-token
 * window. Long test text therefore either runs outside the trained range or,
 * past 512 tokens, fails to embed and falls back to keyword-only retrieval.
 * The chokepoint trims bundled-model input to a safe character budget so long
 * inputs always embed in-regime. A configured (non-bundled) model is left
 * alone -- the operator owns its limits.
 *
 * These tests inspect the exact string handed to the AI SDK's `embed` /
 * `embedMany`, so a regression that stops trimming (or starts trimming a
 * configured model) fails here. Same `vi.mock('ai', ...)` passthrough idiom as
 * the sibling usage-capture tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, embed: vi.fn(), embedMany: vi.fn() }
})

import { embed, embedMany } from 'ai'
import { embedText, embedTextsMany } from '@server/infrastructure/embed/index.js'

const CAP = 1024

let warnSpy: ReturnType<typeof vi.spyOn>
let savedModel: string | undefined
let savedLegacyModel: string | undefined

/** Route the primitive to the bundled model (default) or away from it. */
function useBundledModel() {
  // Deleting both model names falls resolution through to the built-in
  // default, which is the bundled model -- robust to the default literal
  // changing.
  delete process.env.EMBEDDING_MODEL
  delete process.env.HINT_EMBEDDING_MODEL
}
function useConfiguredModel() {
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
}

beforeEach(() => {
  vi.mocked(embed).mockReset()
  vi.mocked(embedMany).mockReset()
  vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 1 } } as never)
  vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1]], usage: { tokens: 1 } } as never)
  savedModel = process.env.EMBEDDING_MODEL
  savedLegacyModel = process.env.HINT_EMBEDDING_MODEL
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  if (savedModel === undefined) delete process.env.EMBEDDING_MODEL
  else process.env.EMBEDDING_MODEL = savedModel
  if (savedLegacyModel === undefined) delete process.env.HINT_EMBEDDING_MODEL
  else process.env.HINT_EMBEDDING_MODEL = savedLegacyModel
  warnSpy.mockRestore()
})

/** The exact string handed to `embed`. */
function valueSentToEmbed(): string {
  return (vi.mocked(embed).mock.calls[0]![0] as { value: string }).value
}
/** The exact strings handed to `embedMany` (first call). */
function valuesSentToEmbedMany(): string[] {
  return (vi.mocked(embedMany).mock.calls[0]![0] as { values: string[] }).values
}

describe('bundled model — embedText input cap', () => {
  it('trims input longer than the cap to exactly the cap, returning the model vector at full width', async () => {
    useBundledModel()
    // The bundled model's real width -- mock it so the returned vector's
    // length is asserted against the criterion, not left at a stub of 1.
    const vec384 = Array.from({ length: 384 }, (_, i) => i / 384)
    vi.mocked(embed).mockResolvedValue({ embedding: vec384, usage: { tokens: 1 } } as never)
    const long = 'a'.repeat(CAP + 500)

    const result = await embedText(long)

    expect(valueSentToEmbed()).toHaveLength(CAP)
    // Trimming the input must not touch the returned vector's width.
    expect(result.vector).toHaveLength(384)
    expect(result.embeddingDimensions).toBe(384)
  })

  it('leaves input at the cap length unchanged', async () => {
    useBundledModel()
    const exact = 'b'.repeat(CAP)

    await embedText(exact)

    expect(valueSentToEmbed()).toBe(exact)
  })

  it('leaves short input unchanged', async () => {
    useBundledModel()

    await embedText('a short hint')

    expect(valueSentToEmbed()).toBe('a short hint')
  })
})

describe('bundled model — embedTextsMany input cap', () => {
  it('trims each over-long input in the batch, leaving short ones alone', async () => {
    useBundledModel()
    const long = 'x'.repeat(CAP + 300)

    await embedTextsMany([long, 'short one'])

    const values = valuesSentToEmbedMany()
    expect(values[0]).toHaveLength(CAP)
    expect(values[1]).toBe('short one')
  })
})

describe('configured (non-bundled) model — no cap', () => {
  it('sends over-long input unchanged for a configured model', async () => {
    useConfiguredModel()
    const long = 'c'.repeat(CAP + 500)

    await embedText(long)

    expect(valueSentToEmbed()).toBe(long)
    expect(valueSentToEmbed()).toHaveLength(CAP + 500)
  })
})
