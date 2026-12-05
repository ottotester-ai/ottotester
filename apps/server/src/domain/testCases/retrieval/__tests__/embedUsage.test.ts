/**
 * The test and suggestion embed helpers hand the options they are given,
 * a usage sink included, to the shared `tryEmbedText`, so a caller's sink
 * meters the embed. They once dropped it, and the planner's and the
 * proposers' embeds went uncounted.
 */
import { describe, it, expect, vi } from 'vitest'

const tryEmbedText = vi.fn(async () => null)
vi.mock('@server/infrastructure/embed/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/embed/index.js')>()),
  tryEmbedText,
}))

const { tryEmbedTestCase } = await import('@server/domain/testCases/retrieval/embed.js')
const { tryEmbedCandidate } = await import('@server/domain/candidateTests/retrieval/embed.js')

describe('the embed helpers forward their options', () => {
  const usageSink = { record: () => {} }

  it('tryEmbedTestCase', async () => {
    await tryEmbedTestCase({ name: 'Pay', description: 'pays', mcpSteps: [] }, undefined, { usageSink })
    expect(tryEmbedText).toHaveBeenLastCalledWith(expect.any(String), undefined, { usageSink })
  })

  it('tryEmbedCandidate', async () => {
    await tryEmbedCandidate({ name: 'Pay', description: 'pays', stepsText: '' }, undefined, { usageSink })
    expect(tryEmbedText).toHaveBeenLastCalledWith(expect.any(String), undefined, { usageSink })
  })
})
