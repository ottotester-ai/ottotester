/**
 * The floor holds when the refiner does not.
 *
 * `refineCandidates` swallows its own failures: an LLM error or an
 * unparseable response returns every candidate unrefined from its catch
 * block. That is deliberate — a broken refiner must not lose a proposal —
 * but it means anything placed INSIDE the refiner is skipped on exactly
 * the runs where output is least reviewed.
 *
 * Not hypothetical. The run that measured this issue logged
 * `[candidate-refiner] refine failed, returning unrefined: No object
 * generated: could not parse the response`, and shipped nine unrefined
 * candidates. So the floor is applied to the refiner's RESULT, and this
 * pins that it survives both of the refiner's paths.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlm: vi.fn(),
  refineCandidates: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlm }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: vi.fn(() => ({ model: 'test-model', temperature: 0 })),
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(async () => ({ body: 'sys', version: 1, versionId: 'v1', additionalSources: [] })),
  buildProposerUserPrompt: vi.fn(() => 'user'),
  PROPOSER_VERSION: 'propose-candidates@2',
}))
vi.mock('@server/application/candidateProposer/refineCandidates.js', () => ({
  refineCandidates: hoisted.refineCandidates,
}))

const { proposeCandidates, listRemovedBeforeSave } = await import(
  '@server/application/candidateProposer/proposeCandidates.js'
)

const step = { expect: [{ kind: 'freeform' as const, description: 'something happens' }] }
function candidate(name: string, steps: number) {
  return {
    name,
    description: 'd',
    intent: 'happy-path' as const,
    tags: [],
    steps: Array.from({ length: steps }, () => step),
  }
}

const PROPOSED = [candidate('real search test', 3), candidate('open the preview', 1)]

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.callLlm.mockResolvedValue({
    object: { candidates: PROPOSED, backgroundContext: '' },
  })
})

describe('the single-step floor', () => {
  it('drops a single-step candidate on the refiner happy path', async () => {
    hoisted.refineCandidates.mockResolvedValue({
      refined: PROPOSED,
      refinedSourceOrdinals: [0, 1],
      removals: [],
    })

    const result = await proposeCandidates({ filename: 'doc.pdf', extractedText: 'text', billing: { orgId: 'org-test' } })

    expect(result.output.candidates.map(c => c.name)).toEqual(['real search test'])
  })

  it('still drops it when the refiner failed and returned everything unrefined', async () => {
    // Exactly what `refineCandidates`' catch block returns. A floor inside
    // the refiner would never run here, and this is the branch where an
    // unreviewed single-step candidate would otherwise reach the user.
    hoisted.refineCandidates.mockResolvedValue({
      refined: [...PROPOSED],
      refinedSourceOrdinals: PROPOSED.map((_, i) => i),
      removals: [],
    })

    const result = await proposeCandidates({ filename: 'doc.pdf', extractedText: 'text', billing: { orgId: 'org-test' } })

    expect(result.output.candidates.map(c => c.name)).toEqual(['real search test'])
    expect(result.grading?.refinedSourceOrdinals).toEqual([0])
    // the drop is recorded against the one-step rule, not the refiner.
    expect(result.grading?.removedBeforeSave).toEqual([{ ordinal: 1, by: 'oneStep' }])
  })

  it('keeps it when the source is a defect, on either path', async () => {
    hoisted.refineCandidates.mockResolvedValue({
      refined: [...PROPOSED],
      refinedSourceOrdinals: [0, 1],
      removals: [],
    })

    const result = await proposeCandidates({
      billing: { orgId: 'org-test' },
      filename: 'PROJ-9 (defect)',
      extractedText: 'preview opens blank',
      sourceDimension: 'defect',
    })

    expect(result.output.candidates.map(c => c.name)).toEqual([
      'real search test',
      'open the preview',
    ])
    expect(result.grading?.removedBeforeSave).toEqual([])
  })
})

describe('whether a refiner read the tests', () => {
  it.each([true, false])('is what the refiner said: %s', async used => {
    hoisted.refineCandidates.mockResolvedValue({ refined: PROPOSED, refinedSourceOrdinals: [0, 1], removals: [], used })
    const result = await proposeCandidates({ filename: 'doc.pdf', extractedText: 'text', billing: { orgId: 'org-test' } })
    expect(result.grading?.refinerUsed).toBe(used)
  })
})

describe('which step removed each test', () => {
  it('blames the refiner only for a whole candidate it removed, with its reason', async () => {
    // The refiner removed candidate 1 outright and trimmed a step from
    // candidate 0, which it kept. Only 1 is the refiner's.
    hoisted.refineCandidates.mockResolvedValue({
      refined: [PROPOSED[0]],
      refinedSourceOrdinals: [0],
      removals: [
        { candidateIndex: 0, candidateName: 'real search test', kind: 'step', reason: 'checks a download' },
        { candidateIndex: 1, candidateName: 'open the preview', kind: 'candidate', reason: 'no basis in the source' },
      ],
    })

    const result = await proposeCandidates({ filename: 'doc.pdf', extractedText: 'text', billing: { orgId: 'org-test' } })

    expect(result.grading?.removedBeforeSave).toEqual([
      { ordinal: 1, by: 'refiner', reason: 'no basis in the source' },
    ])
  })
})

describe('listRemovedBeforeSave', () => {
  it('records a refiner removal with no reason when it gave none', () => {
    expect(
      listRemovedBeforeSave({ keptCount: 2, afterRefiner: [0], afterOneStepRule: [0], refinerRemovals: [] }),
    ).toEqual([{ ordinal: 1, by: 'refiner' }])
  })

  it('records each test once, under the first step that removed it', () => {
    expect(
      listRemovedBeforeSave({
        keptCount: 3,
        afterRefiner: [0, 2],
        afterOneStepRule: [0],
        refinerRemovals: [
          { candidateIndex: 1, candidateName: 'b', kind: 'step', reason: 'cut a step' },
          { candidateIndex: 1, candidateName: 'b', kind: 'candidate', reason: '  nothing left  ' },
        ],
      }),
    ).toEqual([
      { ordinal: 1, by: 'refiner', reason: 'nothing left' },
      { ordinal: 2, by: 'oneStep' },
    ])
  })
})
