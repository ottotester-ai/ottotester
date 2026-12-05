/**
 * The candidate refiner.
 *
 * `applyRefinerEdits` is the half that holds: it only FILTERS, so the
 * refined set is always a subset of the input — the structural
 * no-fabrication guarantee. The download-repo case (unzip + git steps removed,
 * the download-surface steps kept) is the motivating fixture.
 *
 * Mocks the LLM gate + prompt builders so this runs without Mongo or a
 * live model; the apply logic is exercised for real.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: vi.fn() }))
vi.mock('@server/application/candidateProposer/refinerPrompt.js', () => ({
  buildRefinerSystemPrompt: vi.fn(async () => ({ body: 'sys', versionId: null })),
  buildRefinerUserPrompt: vi.fn(() => 'user'),
  REFINER_VERSION: 'refine-candidates@1',
}))

const { applyRefinerEdits, refineCandidates } = await import(
  '@server/application/candidateProposer/refineCandidates.js'
)
const { callLlm } = await import('@server/infrastructure/llm/index.js')

type Raw = Parameters<typeof applyRefinerEdits>[0][number]
const exp = (description: string) => ({ kind: 'freeform' as const, description })

/** The download-repo candidate: step 0 verify-only, step 1 the
 * download surface, step 2 the unzip + git checks. */
function repoCandidate(): Raw {
  return {
    name: 'Download Application Git Repository',
    description: 'Verifies a user can download the repo as a zip.',
    intent: 'happy-path',
    tags: ['read'],
    steps: [
      { expect: [exp('A download icon appears in the header.'), exp('The icon has a tooltip.')] },
      { perform: 'Click the download icon', expect: [exp('A file named <slug>-repo.zip downloads.'), exp('Content-Type is application/zip.')] },
      { perform: 'Unzip the downloaded file', expect: [exp('The archive contains .git and tests/_cases.'), exp('git log shows the commit history.')] },
    ],
  } as unknown as Raw
}

describe('applyRefinerEdits — the removal-only core', () => {
  it('removes the out-of-browser step (step 2) and keeps steps 0–1', () => {
    const { refined, removals } = applyRefinerEdits(
      [repoCandidate()],
      [{ index: 0, removeSteps: [2], reason: 'unzip + git run outside the browser' }],
    )
    expect(refined).toHaveLength(1)
    expect(refined[0]!.steps).toHaveLength(2)
    expect(refined[0]!.steps!.map(s => s.perform)).toEqual([undefined, 'Click the download icon'])
    expect(removals).toHaveLength(1)
    expect(removals[0]!.kind).toBe('step')
    expect(removals[0]!.reason).toMatch(/unzip/)
  })

  it('for a mixed step, drops only the out-of-browser expect and keeps the step', () => {
    const { refined, removals } = applyRefinerEdits(
      [repoCandidate()],
      [{ index: 0, removeExpects: [{ step: 1, expects: [1] }], reason: 'header byte-read' }],
    )
    expect(refined[0]!.steps).toHaveLength(3) // no step lost
    expect(refined[0]!.steps![1]!.expect).toHaveLength(1) // one expect gone
    expect(refined[0]!.steps![1]!.expect[0]!.description).toMatch(/downloads/)
    expect(removals[0]!.kind).toBe('expect')
  })

  it('drops a step whose every expect is removed', () => {
    const { refined, removals } = applyRefinerEdits(
      [repoCandidate()],
      [{ index: 0, removeExpects: [{ step: 2, expects: [0, 1] }], reason: 'both out-of-browser' }],
    )
    expect(refined[0]!.steps).toHaveLength(2) // step 2 gone (no expects left)
    expect(removals.some(r => r.kind === 'step')).toBe(true)
  })

  it('unions multiple removeExpects entries for the same step (noisy output)', () => {
    const c: Raw = {
      name: 'x', description: 'y', intent: 'happy-path', tags: ['read'],
      steps: [{ perform: 'do', expect: [exp('a'), exp('b'), exp('c')] }],
    } as unknown as Raw
    const { refined } = applyRefinerEdits([c], [
      { index: 0, removeExpects: [{ step: 0, expects: [0] }, { step: 0, expects: [2] }], reason: 'both out' },
    ])
    // Both 0 and 2 removed — last-wins would have kept one of them.
    expect(refined[0]!.steps![0]!.expect.map(e => e.description)).toEqual(['b'])
  })

  it('drops the whole candidate when nothing browser-testable is left', () => {
    const onlyBad: Raw = {
      name: 'Verify exported CSV contents', description: 'x', intent: 'happy-path', tags: ['read'],
      steps: [{ perform: 'Open the CSV', expect: [exp('Row 1 equals ...')] }],
    } as unknown as Raw
    const { refined, removals } = applyRefinerEdits(
      [onlyBad],
      [{ index: 0, removeSteps: [0], reason: 'filesystem read' }],
    )
    expect(refined).toHaveLength(0)
    expect(removals.at(-1)!.kind).toBe('candidate')
    expect(removals.at(-1)!.detail).toMatch(/no browser-testable step/)
  })

  it('honors an explicit dropCandidate', () => {
    const { refined, removals } = applyRefinerEdits(
      [repoCandidate()],
      [{ index: 0, dropCandidate: true, reason: 'fundamentally out of browser' }],
    )
    expect(refined).toHaveLength(0)
    expect(removals[0]!.kind).toBe('candidate')
  })

  it('leaves candidates with no edit untouched, and never adds anything', () => {
    const inp = [repoCandidate(), repoCandidate()]
    const { refined, removals } = applyRefinerEdits(inp, [{ index: 0, removeSteps: [2], reason: 'x' }])
    expect(refined).toHaveLength(2)
    // Second candidate untouched (same object reference).
    expect(refined[1]).toBe(inp[1])
    // Removal-only: every surviving candidate has ≤ its original step count,
    // and no expect count grew.
    for (const c of refined) {
      expect(c.steps!.length).toBeLessThanOrEqual(3)
    }
    expect(removals.every(r => r.kind !== undefined)).toBe(true)
  })

  it('ignores out-of-range indices (defensive)', () => {
    const { refined, removals } = applyRefinerEdits(
      [repoCandidate()],
      [{ index: 0, removeSteps: [99], removeExpects: [{ step: 42, expects: [0] }], reason: 'x' }],
    )
    expect(refined[0]!.steps).toHaveLength(3)
    expect(removals).toHaveLength(0)
  })
})

describe('refineCandidates — best-effort', () => {
  it('returns candidates unrefined when the LLM call fails', async () => {
    ;(callLlm as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'))
    const inp = [repoCandidate()]
    const { refined, removals, used } = await refineCandidates({ candidates: inp, model: 'm', billing: { orgId: 'org-test' } })
    expect(refined).toEqual(inp)
    expect(removals).toHaveLength(0)
    expect(used).toBe(false)
  })

  it('applies the model\'s removal list on success', async () => {
    ;(callLlm as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      object: { edits: [{ index: 0, removeSteps: [2], reason: 'git checks' }] },
    })
    const { refined, used } = await refineCandidates({ candidates: [repoCandidate()], model: 'm', billing: { orgId: 'org-test' } })
    expect(refined[0]!.steps).toHaveLength(2)
    expect(used).toBe(true)
  })

  it('counts as used when it read the tests and changed none', async () => {
    ;(callLlm as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ object: { edits: [] } })
    const { refined, used } = await refineCandidates({ candidates: [repoCandidate()], model: 'm', billing: { orgId: 'org-test' } })
    expect(refined).toEqual([repoCandidate()])
    expect(used).toBe(true)
  })

  it('sends the source text and whether it had images to the prompt builder', async () => {
    const { buildRefinerUserPrompt } = await import('@server/application/candidateProposer/refinerPrompt.js')
    ;(callLlm as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ object: { edits: [] } })
    await refineCandidates({ candidates: [repoCandidate()], model: 'm', documentText: 'the doc', sourceHadImages: true, billing: { orgId: 'org-test' } })
    expect(buildRefinerUserPrompt).toHaveBeenLastCalledWith(expect.any(Array), { documentText: 'the doc', hadImages: true })
  })

  it('drops a candidate the model says the source does not support', async () => {
    ;(callLlm as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      object: { edits: [{ index: 0, dropCandidate: true, reason: 'XOR is not in the document' }] },
    })
    const { refined, removals } = await refineCandidates({ candidates: [repoCandidate()], model: 'm', documentText: 'AND, OR', billing: { orgId: 'org-test' } })
    expect(refined).toHaveLength(0)
    expect(removals).toMatchObject([{ kind: 'candidate' }])
  })

  it('logs counts by kind, never the reasons, which can quote the document', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    ;(callLlm as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      object: { edits: [{ index: 0, removeSteps: [2], reason: 'mentions Acme Corp secret plan' }] },
    })
    await refineCandidates({ candidates: [repoCandidate()], model: 'm', billing: { orgId: 'org-test' } })
    const line = log.mock.calls.map(c => String(c[0])).find(l => l.startsWith('[candidate-refiner]'))
    log.mockRestore()
    expect(line).toBe('[candidate-refiner] removed 1 (step: 1)')
  })

  it('skips the call entirely when there are no candidates', async () => {
    ;(callLlm as ReturnType<typeof vi.fn>).mockClear()
    const { refined, used } = await refineCandidates({ candidates: [], model: 'm', billing: { orgId: 'org-test' } })
    expect(refined).toHaveLength(0)
    expect(used).toBe(false)
    expect(callLlm).not.toHaveBeenCalled()
  })
})
