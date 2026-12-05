/**
 * Hint embedding reaches the usage sink.
 *
 * This is the defect the slice was opened on. `embedHint` had no options
 * argument at all, so no caller COULD meter a hint embed even wanting to.
 * Every hint written during generation was embedded, every retrieval
 * embedded its query, and none of that spend reached the run's rollup or
 * the org's usage figure. Nothing failed, which is why it survived: an
 * unpassed sink is silent by design.
 *
 * The tests assert the SINK RECEIVED A CALL, not that a parameter exists.
 * A signature can grow an argument that nothing forwards, which would
 * typecheck and still record nothing, so each case drives the real wrapper
 * chain and inspects what came out the other end.
 *
 * The provider boundary is mocked and nothing else. `embedText` is the
 * chokepoint that already knew how to record; what is under test is
 * whether the two wrappers above it hand it the sink.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

/** One embedding response, in the shape the AI SDK returns for `embed`.
 * `usage.tokens` is what the recorder turns into a usage entry. */
const embedResponse = { embedding: Array.from({ length: 8 }, () => 0), usage: { tokens: 42 } }

vi.mock('ai', () => ({
  embed: vi.fn(async () => embedResponse),
  embedMany: vi.fn(async () => ({ embeddings: [], usage: { tokens: 0 } })),
}))

const { embedHint, tryEmbedHint } = await import('@server/domain/hints/retrieval/embed.js')

/** A sink that records what it was handed. The real `TokenTracker` sink is
 * an implementation of this same one-method port. */
function recordingSink() {
  const entries: Array<{ modelSpec?: string; agent?: string; usage: { totalTokens: number } }> = []
  return {
    entries,
    record: (e: { modelSpec?: string; agent?: string; usage: { totalTokens: number } }) =>
      entries.push(e),
  }
}

beforeEach(() => {
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
  delete process.env.EMBEDDING_PROVIDER
})

describe('embedding a hint', () => {
  it('records the call when a sink is passed', async () => {
    const sink = recordingSink()

    await embedHint({ pattern: 'the submit button moved' }, { usageSink: sink })

    expect(sink.entries).toHaveLength(1)
    expect(sink.entries[0]!.usage.totalTokens).toBe(42)
  })

  it('names the model it used, so the spend lands on a model row', async () => {
    // Without `modelSpec` the tracker cannot key `byModel`, and the tokens
    // would land in a run total attributable to nothing.
    const sink = recordingSink()

    await embedHint({ pattern: 'anything' }, { usageSink: sink })

    expect(sink.entries[0]!.modelSpec).toBeTruthy()
  })

  it('still works, and records nothing, with no sink', async () => {
    // Every caller outside a run passes none. Metering is best-effort and
    // must never be the reason an embed fails.
    const result = await embedHint({ pattern: 'anything' })

    expect(result.vector).toHaveLength(8)
  })
})

describe('the best-effort wrapper', () => {
  it('records the call too', async () => {
    // `tryEmbedText` once dropped its options, so this wrapper
    // silently disabled accounting for every caller that used it, which
    // was the hint-write path four times over.
    const sink = recordingSink()

    await tryEmbedHint({ pattern: 'a hint being written' }, undefined, { usageSink: sink })

    expect(sink.entries).toHaveLength(1)
    expect(sink.entries[0]!.usage.totalTokens).toBe(42)
  })

  it('records nothing and returns null when the provider fails', async () => {
    // A failed call bought nothing, so there is nothing to bill. The
    // caller's best-effort contract is unchanged.
    const ai = await import('ai')
    vi.mocked(ai.embed).mockRejectedValueOnce(new Error('provider down'))
    const sink = recordingSink()

    const result = await tryEmbedHint({ pattern: 'x' }, undefined, { usageSink: sink })

    expect(result).toBeNull()
    expect(sink.entries).toHaveLength(0)
  })
})

/**
 * Every in-run caller of `upsertHints` hands it a sink.
 *
 * A source-level check, which is unusual and deliberate. The defect this
 * slice exists to fix is a sink that nobody passes, and no behavioral
 * test can see a call site that was never wired: the code runs, the hints
 * are written, and the spend is simply absent. That is exactly how the
 * original bug survived, and how two further call sites survived the
 * first pass of the fix and had to be caught in review.
 *
 * So this reads the callers and asserts each one names the option. It
 * fails loudly when someone adds a fifth call site without it, which is
 * the only moment anyone would notice.
 */
describe('every in-run hint write is metered', () => {
  /** The files that call `upsertHints` during a run. A new one here is a
   * deliberate edit, which is the point: adding a caller means deciding
   * whether it is in a run, not forgetting the question. */
  const CALLERS = [
    'src/application/agents/generator.ts',
    'src/application/pipeline/orchestrator.ts',
  ]

  it('passes a usage sink at every call site', async () => {
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const root = path.resolve(import.meta.dirname, '../../../..')

    for (const file of CALLERS) {
      const src = await readFile(path.join(root, file), 'utf8')
      // Each `upsertHints({` opens an object literal that must name the
      // option before its closing `})`.
      const calls = src.split('upsertHints({').slice(1)
      expect(calls.length, `${file} should still call upsertHints`).toBeGreaterThan(0)
      for (const [i, call] of calls.entries()) {
        const body = call.slice(0, call.indexOf('})'))
        expect(body, `${file} call ${i + 1} must pass usageSink`).toContain('usageSink')
      }
    }
  })

  it('knows about every file that calls it', async () => {
    // The list above is only as good as its coverage. If a third file
    // starts writing hints, this fails and someone has to decide whether
    // that caller is in a run.
    const { readdir, readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const root = path.resolve(import.meta.dirname, '../../../..')

    const found: string[] = []
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'node_modules') continue
          await walk(rel)
        } else if (entry.name.endsWith('.ts')) {
          const src = await readFile(path.join(root, rel), 'utf8')
          // `split`/`join` rather than a regex: the separator is a
          // backslash on Windows and escaping one here is a foot-gun.
          if (src.includes('upsertHints({')) found.push(rel.split(path.sep).join('/'))
        }
      }
    }
    await walk('src')

    expect(found.sort()).toEqual([...CALLERS].sort())
  })
})
