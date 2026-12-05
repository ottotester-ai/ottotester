/**
 * Hint RAG retrieval — opt-in smoke test.
 *
 * Skipped by default. Run with:
 *
 *   RUN_HINT_RAG_SMOKE=1 OPENAI_API_KEY=... pnpm --filter @ottotester/server test
 *
 * Hits the real OpenAI embeddings API (`text-embedding-3-small`) once
 * to verify the wrapper round-trips against a real provider, just like
 * `llm.smoke.test.ts` does for the generation side. CI does not run
 * this — it requires an API key and burns a fraction of a cent per run.
 *
 * No Mongo required: the smoke test uses `embedHint` directly + the
 * pure `rankByCosine` helper to verify that real-embedding vectors
 * rank a semantically-related candidate above an unrelated one. That
 * proves the embed call works end-to-end without standing up a DB.
 */
import { describe, it, expect } from 'vitest'
import type { IHint } from '@server/db/models/Hint.js'
import { embedHint } from '@server/domain/hints/retrieval/embed.js'
import { rankByCosine } from '@server/domain/hints/retrieval/rank.js'

// Embedding calls resolve their key from `OPENAI_EMBEDDING_API_KEY`
// first, falling back to `OPENAI_API_KEY`. Accept either here so the
// gate matches the embed provider's own resolution rules — otherwise
// the test never runs in setups that only set the embedding-specific
// var.
const SHOULD_RUN =
  process.env.RUN_HINT_RAG_SMOKE === '1' &&
  (!!process.env.OPENAI_EMBEDDING_API_KEY || !!process.env.OPENAI_API_KEY)

describe.skipIf(!SHOULD_RUN)('Hint RAG retrieval — real OpenAI smoke test', () => {
  it('ranks a semantically-related hint above an unrelated one', async () => {
    // Embed two hint candidates and one query. The "login" hint should
    // rank higher than the "report-export" hint for a "login failed"
    // query. This isn't a fragile string match — it's the whole point
    // of dense embeddings. If this fails, either the embed call is
    // broken or the model has dramatically regressed.
    const loginHint = await embedHint({
      category: 'selector',
      element: 'login form',
      pattern: 'login flow uses email + password fields',
      selector: 'input[name="email"]',
    })
    const reportHint = await embedHint({
      category: 'navigation',
      element: 'reports page',
      pattern: 'report export downloads a CSV in the background',
      selector: 'button.export',
    })
    const query = await embedHint({
      pattern: 'login failed: cannot find email input',
    })

    const candidates = [
      { _id: 'login', vector: loginHint.vector } as unknown as IHint,
      { _id: 'report', vector: reportHint.vector } as unknown as IHint,
    ]

    const ranked = rankByCosine(query.vector, candidates, 2, loginHint.embeddingDimensions)

    expect(ranked).toHaveLength(2)
    const [first, second] = ranked as [typeof ranked[0], typeof ranked[0]]
    expect(first.hint._id).toBe('login')
    expect(second.hint._id).toBe('report')
    // The login hint should be meaningfully above the report hint —
    // not just barely. 0.05 is a soft floor below which the embedding
    // model isn't producing useful separation.
    expect((first.denseScore ?? 0) - (second.denseScore ?? 0)).toBeGreaterThan(0.05)

    // Sanity: dimension count matches the configured default.
    expect(loginHint.embeddingDimensions).toBe(1536)
    expect(loginHint.embeddingModel).toBe('text-embedding-3-small')
  }, 30_000)
})
