/**
 * A fixed list of parts: the model puts every candidate on one of them.
 *
 * When a document's parts are already decided, the model is handed them
 * and must give every candidate a `partIndex` inside the list. An answer
 * that does not is retried once, told what was wrong; a second bad answer
 * fails the read, so it never invents a part or quietly drops candidates.
 * Pinned here with the model call replaced; the prompt block is pinned in
 * `proposerPrompt.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlm: vi.fn(),
  buildProposerUserPrompt: vi.fn((_input: Record<string, unknown>) => 'user'),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlm }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: vi.fn(() => ({ model: 'test-model', temperature: 0 })),
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(async () => ({ body: 'sys', version: 1, versionId: 'v1', additionalSources: [] })),
  buildProposerUserPrompt: hoisted.buildProposerUserPrompt,
  buildProposerPartsPrompt: vi.fn(async () => ({ body: 'parts', version: 1, versionId: 'v1', additionalSources: [] })),
  PROPOSER_VERSION: 'propose-candidates@2',
}))
vi.mock('@server/application/candidateProposer/refineCandidates.js', () => ({
  refineCandidates: vi.fn(async ({ candidates }: { candidates: unknown[] }) => ({
    refined: candidates,
    refinedSourceOrdinals: candidates.map((_, i) => i),
    removals: [],
  })),
}))

const { proposeCandidates, proposeDocumentParts, keepQuotedParts, countInvalidPartAssignments, PartAssignmentError } = await import(
  '@server/application/candidateProposer/proposeCandidates.js'
)

const step = { expect: [{ kind: 'freeform' as const, description: 'it happens' }] }
const candidate = (name: string, partIndex?: number) => ({
  name,
  description: 'd',
  intent: 'happy-path' as const,
  tags: [],
  steps: [step, step],
  ...(partIndex !== undefined ? { partIndex } : {}),
})
const answer = (...candidates: ReturnType<typeof candidate>[]) => ({
  object: { candidates, backgroundContext: '', parts: [{ title: 'A part the model made up' }] },
})
const FIXED = ['REQ-1 Log in', 'REQ-2 Log out']

beforeEach(() => {
  vi.clearAllMocks()
})

const TEXT = 'Search databases\nYou can query three  databases.\n\nExport\nResults can be exported as “CSV” files – one per search.'

describe('proposeDocumentParts', () => {
  it('returns each part with its quote, in order, dropping blank and repeated titles', async () => {
    hoisted.callLlm.mockResolvedValueOnce({ object: { parts: [
      { title: 'Search', quote: 'You can query three databases.' },
      { title: '  ', quote: 'Export' },
      { title: 'search ', quote: 'You can query three databases.' },
      { title: 'Export', quote: 'Results can be exported as "CSV" files - one per search.' },
    ] } })
    expect(await proposeDocumentParts({ filename: 'guide.pdf', extractedText: TEXT, billing: { orgId: 'org-test' } })).toEqual([
      { title: 'Search', quote: 'You can query three databases.' },
      { title: 'Export', quote: 'Results can be exported as "CSV" files - one per search.' },
    ])
    expect(hoisted.callLlm.mock.calls[0]![0]).toMatchObject({ agent: 'agent:candidate-proposer:parts' })
  })
})

describe('keepQuotedParts', () => {
  it('drops a part whose quote is not in the document, so no saved part rests on made-up words', () => {
    expect(keepQuotedParts([
      { title: 'Search', quote: 'You can query three databases.' },
      { title: 'XOR', quote: 'Use XOR to match exactly one term.' },
      { title: 'Paraphrase', quote: 'Three databases can be searched.' },
    ], TEXT).map(p => p.title)).toEqual(['Search'])
  })

  it('matches across extra spaces, curly quote marks and dashes, which copying often changes', () => {
    expect(keepQuotedParts([{ title: 'Export', quote: 'exported as "CSV" files - one per' }], TEXT)).toHaveLength(1)
  })

  it('cuts a long quote to 300 characters, which is still found in the text', () => {
    const long = 'word '.repeat(100).trim()
    const kept = keepQuotedParts([{ title: 'Long', quote: long }], `Intro. ${long} End.`)
    expect(kept[0]!.quote.length).toBeLessThanOrEqual(300)
    expect(`Intro. ${long} End.`).toContain(kept[0]!.quote)
  })

  it('drops a long quote whose copied start is followed by made-up words past the cut', () => {
    const long = 'word '.repeat(100).trim()
    expect(keepQuotedParts([{ title: 'Long', quote: `${long} and also invented text` }], `Intro. ${long} End.`)).toEqual([])
  })
})

describe('countInvalidPartAssignments', () => {
  it('counts a missing, negative or out-of-range partIndex', () => {
    const list = [candidate('ok', 0), candidate('last', 1), candidate('missing'), candidate('neg', -1), candidate('past', 2)]
    expect(countInvalidPartAssignments(list, { start: 0, end: 2 })).toBe(3)
  })

  it('counts every candidate when the list is empty', () => {
    expect(countInvalidPartAssignments([candidate('a', 0)], { start: 0, end: 0 })).toBe(1)
  })
})

describe('proposeCandidates with a fixed list of parts', () => {
  it('hands the model the list, and drops any parts it returned anyway', async () => {
    hoisted.callLlm.mockResolvedValueOnce(answer(candidate('a', 0), candidate('b', 1)))

    const result = await proposeCandidates({ filename: 'spec.md', extractedText: 'text', fixedParts: FIXED, billing: { orgId: 'org-test' } })

    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(hoisted.buildProposerUserPrompt.mock.calls[0]![0]).toMatchObject({ fixedParts: FIXED })
    expect(result.output.parts).toBeUndefined()
    expect(result.output.candidates.map(c => c.partIndex)).toEqual([0, 1])
  })

  it('retries once, saying what was wrong, when a candidate names no part in the list', async () => {
    hoisted.callLlm
      .mockResolvedValueOnce(answer(candidate('a', 0), candidate('b', 5)))
      .mockResolvedValueOnce(answer(candidate('a', 0), candidate('b', 1)))

    const result = await proposeCandidates({ filename: 'spec.md', extractedText: 'text', fixedParts: FIXED, billing: { orgId: 'org-test' } })

    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    const retry = hoisted.buildProposerUserPrompt.mock.calls[1]![0] as { retryNote?: string }
    expect(retry.retryNote).toMatch(/1 candidate\(s\).*from 0 to 1/)
    expect(result.output.candidates.map(c => c.partIndex)).toEqual([0, 1])
  })

  it('fails the read when the retry is wrong too', async () => {
    hoisted.callLlm.mockResolvedValue(answer(candidate('a')))

    await expect(proposeCandidates({ filename: 'spec.md', extractedText: 'text', fixedParts: FIXED, billing: { orgId: 'org-test' } }))
      .rejects.toBeInstanceOf(PartAssignmentError)
    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
  })

  it('tells the model attached images are source only when images were sent', async () => {
    hoisted.callLlm.mockResolvedValue(answer(candidate('a')))
    await proposeCandidates({ filename: 'PROJ-1', extractedText: 'text', userImageAttachments: [{ image: new Uint8Array([1]) }], billing: { orgId: 'org-test' } })
    await proposeCandidates({ filename: 'spec.md', extractedText: 'text', billing: { orgId: 'org-test' } })
    expect(hoisted.buildProposerUserPrompt.mock.calls[0]![0]).toMatchObject({ hasImages: true })
    expect(hoisted.buildProposerUserPrompt.mock.calls[1]![0]).not.toHaveProperty('hasImages')
  })

  it('in a round, sends the round and rejects a candidate placed outside it', async () => {
    hoisted.callLlm
      .mockResolvedValueOnce(answer(candidate('a', 2), candidate('b', 0)))
      .mockResolvedValueOnce(answer(candidate('a', 2), candidate('b', 3)))
    const parts = ['P0', 'P1', 'P2', 'P3', 'P4']
    const result = await proposeCandidates({ filename: 'spec.md', extractedText: 'text', fixedParts: parts, partRound: { start: 2, end: 4 }, billing: { orgId: 'org-test' } })
    expect(hoisted.buildProposerUserPrompt.mock.calls[0]![0]).toMatchObject({ fixedParts: parts, partRound: { start: 2, end: 4 } })
    expect((hoisted.buildProposerUserPrompt.mock.calls[1]![0] as { retryNote: string }).retryNote).toMatch(/from 2 to 3/)
    expect(result.output.candidates.map(c => c.partIndex)).toEqual([2, 3])
  })

  it('without a list, keeps the model split and never retries', async () => {
    hoisted.callLlm.mockResolvedValueOnce(answer(candidate('a')))

    const result = await proposeCandidates({ filename: 'spec.md', extractedText: 'text', billing: { orgId: 'org-test' } })

    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(result.output.parts).toEqual([{ title: 'A part the model made up' }])
  })
})
