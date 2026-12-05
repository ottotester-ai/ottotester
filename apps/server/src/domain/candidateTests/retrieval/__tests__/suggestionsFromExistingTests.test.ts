/**
 * A proposed test made from a team's own test is never a suggestion: it is
 * made only when it is picked, held to the team's test. Both searches behind
 * the suggestions leave it out, and so does the count of ones not searched.
 *
 * `find` is stood in for by the filter itself, read as MongoDB reads
 * `$exists` on a nested field, over one of each kind of row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = { _id: string; name: string; sourceTest?: { file: string }; vector: number[] }
const rows: Row[] = [
  { _id: 'from-a-document', name: 'Sort results', vector: [1, 0] },
  { _id: 'from-a-suite', name: 'Sort results too', vector: [1, 0], sourceTest: { file: 'e2e/sort.spec.ts' } },
]
const matches = (filter: Record<string, unknown>) => rows.filter(r => {
  const rule = filter['sourceTest.file'] as { $exists?: boolean } | undefined
  return rule?.$exists === undefined || rule.$exists === (r.sourceTest !== undefined)
})

const db = vi.hoisted(() => ({ find: vi.fn(), countDocuments: vi.fn() }))
vi.mock('@server/db/models/CandidateTest.js', () => ({ CandidateTest: db }))
vi.mock('../embed.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../embed.js')),
  resolveEmbeddingModel: () => 'a-model',
  resolveEmbeddingDimensions: () => 2,
  embedCandidate: async () => ({ vector: [1, 0] }),
}))

const { MongoCandidateTestRetriever } = await import('../MongoCandidateTestRetriever.js')
const { LexicalCandidateTestRetriever } = await import('../LexicalCandidateTestRetriever.js')

beforeEach(() => {
  db.find.mockImplementation((filter: Record<string, unknown>) => {
    const answer = { sort: () => answer, limit: () => answer, lean: () => answer, exec: async () => matches(filter) }
    return answer
  })
  db.countDocuments.mockImplementation(async (filter: Record<string, unknown>) => matches(filter).length)
})

describe('suggestions', () => {
  const asked = { applicationId: 'app-1', queryText: 'sort results', k: 5 }

  it('by meaning leave out the ones from existing tests, and count none of them as not searched', async () => {
    const log = vi.fn()
    const found = await new MongoCandidateTestRetriever({ log }).query(asked as never)
    expect(found.map(f => f.candidate._id)).toEqual(['from-a-document'])
    expect(log).not.toHaveBeenCalled()
  })

  it('by words leave them out too', async () => {
    const found = await new LexicalCandidateTestRetriever({}).query(asked as never)
    expect(found.map(f => f.candidate._id)).toEqual(['from-a-document'])
  })
})
