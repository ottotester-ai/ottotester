/**
 * Tests for the dedup-prompt re-type migration. Mocks
 * `mongoose.connection.db` directly (same pattern as the other migration
 * tests) — the migration is a single filtered updateOne, so a small collection
 * spy matches the production interface.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface PromptDoc { name: string; type: string }

function makePromptsCollection(docs: PromptDoc[]) {
  const updates: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = []
  return {
    docs,
    updates,
    async updateOne(filter: { name: string; type: string }, update: { $set: { type: string } }) {
      updates.push({ filter, update })
      const target = docs.find(d => d.name === filter.name && d.type === filter.type)
      if (target) {
        target.type = update.$set.type
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 }
      }
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
    },
  }
}

const dbMock = { prompts: makePromptsCollection([]) }

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'prompts') return dbMock.prompts
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { retypeDedupJudgePrompt } = await import('@server/db/migrations/retypeDedupJudgePrompt.js')

beforeEach(() => {
  dbMock.prompts = makePromptsCollection([])
})

describe('retypeDedupJudgePrompt', () => {
  it('re-types an existing dedup.judge row from planner to dedupJudge', async () => {
    dbMock.prompts.docs.push({ name: 'dedup.judge', type: 'planner' })
    const res = await retypeDedupJudgePrompt()
    expect(res.retyped).toBe(1)
    expect(dbMock.prompts.docs[0]?.type).toBe('dedupJudge')
  })

  it('idempotent — a row already typed dedupJudge is left untouched', async () => {
    dbMock.prompts.docs.push({ name: 'dedup.judge', type: 'dedupJudge' })
    const res = await retypeDedupJudgePrompt()
    expect(res.retyped).toBe(0)
    expect(dbMock.prompts.docs[0]?.type).toBe('dedupJudge')
  })

  it('no-op when the prompt row is absent (a fresh DB seeds it under the new type directly)', async () => {
    const res = await retypeDedupJudgePrompt()
    expect(res.retyped).toBe(0)
  })
})
