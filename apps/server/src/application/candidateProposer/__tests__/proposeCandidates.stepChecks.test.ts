/**
 * The proposer runs the shared plan step checks (`checkProposedSteps`) on
 * what it proposes: a test that can't fail goes back once in the read's one
 * retry, and one that still can't is left out and counted. Through the real
 * `proposeCandidates` and the real user prompt, so the retry's words are
 * read where the model gets them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({ callLlm: vi.fn(), refineCandidates: vi.fn() }))

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlm }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: vi.fn(() => ({ model: 'test-model', temperature: 0 })),
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/application/candidateProposer/proposerPrompt.js')),
  buildProposerSystemPrompt: vi.fn(async () => ({ body: 'sys', version: 1, versionId: 'v1', additionalSources: [] })),
}))
vi.mock('@server/application/candidateProposer/refineCandidates.js', () => ({ refineCandidates: hoisted.refineCandidates }))

const { proposeCandidates } = await import('@server/application/candidateProposer/proposeCandidates.js')

const check = (description: string) => ({ kind: 'freeform' as const, description })
const good = (n: number) => ({ perform: `step ${n}`, expect: [check(`the result ${n} lists the document`)] })
function candidate(name: string, steps: Array<{ perform?: string; expect: ReturnType<typeof check>[] }> | undefined) {
  return { name, description: 'd', intent: 'happy-path' as const, tags: [], ...(steps ? { steps } : {}) }
}
const reply = (...candidates: unknown[]) => ({ object: { candidates, backgroundContext: '' } })
/** The refiner keeps everything, as it is. */
const keepAll = () => hoisted.refineCandidates.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
  refined: candidates, refinedSourceOrdinals: candidates.map((_, i) => i), removals: [], used: true,
}))
const log = vi.fn()
const read = (more: Record<string, unknown> = {}) => proposeCandidates({ filename: 'doc.pdf', extractedText: 'text', billing: { orgId: 'org-test' }, log, ...more })
const promptOf = (call: number) => (hoisted.callLlm.mock.calls[call]![0] as { userPrompt: string }).userPrompt

beforeEach(() => {
  vi.clearAllMocks()
  keepAll()
})

describe("the proposer's step checks", () => {
  it('sends a test whose last check is "The page loads" back once, naming it in the second prompt', async () => {
    hoisted.callLlm
      .mockResolvedValueOnce(reply(candidate('Opens search', [good(1), { perform: 'Open', expect: [check('The page loads')] }])))
      .mockResolvedValueOnce(reply(candidate('Opens search', [good(1), good(2)])))
    const r = await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    expect(promptOf(0)).not.toContain('Opens search')
    expect(promptOf(1)).toContain('"Opens search": step 2 checks "The page loads", which passes on any page that loads.')
    expect(r.output.candidates.map(c => c.name)).toEqual(['Opens search'])
    expect(r.stepCheckDroppedCount).toBe(0)
  })

  it('leaves one that still fails out, counted, with no name or check in the log', async () => {
    const weak = candidate('Opens search', [good(1), { perform: 'Open', expect: [check('The page loads')] }])
    hoisted.callLlm.mockResolvedValueOnce(reply(weak, candidate('Finds radar', [good(1), good(2)]))).mockResolvedValueOnce(reply(weak, candidate('Finds radar', [good(1), good(2)])))
    const r = await read()
    expect(r.output.candidates.map(c => c.name)).toEqual(['Finds radar'])
    expect(r.stepCheckDroppedCount).toBe(1)
    const lines = log.mock.calls.map(c => String(c[1])).join('\n')
    expect(lines).toContain("[candidate-step-checks] dropped 1 candidate(s) that still couldn't fail after the retry")
    expect(lines).not.toContain('Opens search')
    expect(lines).not.toContain('The page loads')
  })

  it.each([
    ['steps: []', candidate('Empty', []), true],
    ['only the sentinel', candidate('Sentinel', [{ perform: 'Save', expect: [check('The steps finish without an error')] }]), true],
    ['a real check, then the sentinel last', candidate('Ends unchecked', [good(1), { perform: 'Save', expect: [check('The steps finish without an error')] }]), true],
    ['steps left out', candidate('No steps', undefined), false],
  ])('with %s, retries: %s', async (_, c, retried) => {
    hoisted.callLlm.mockResolvedValue(reply(c, candidate('Finds radar', [good(1), good(2)])))
    const r = await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(retried ? 2 : 1)
    expect(r.stepCheckDroppedCount).toBe(retried ? 1 : 0)
    expect(r.output.candidates.map(x => x.name)).toEqual(retried ? ['Finds radar'] : [c.name, 'Finds radar'])
  })

  it('says which of two same-named candidates to fix, even when only one fails', async () => {
    const weak = candidate('Search', [good(1), { perform: 'Open', expect: [check('The page loads')] }])
    hoisted.callLlm.mockResolvedValue(reply(candidate('Search', [good(1), good(2)]), weak))
    await read()
    expect(promptOf(1)).toContain('"Search" (candidate 2): step 2 checks "The page loads"')
  })

  it('counts a test with several findings once', async () => {
    const twice = candidate('Twice', [{ perform: 'Open', expect: [check('The page loads')] }, { perform: 'Save', expect: [check('The steps finish without an error')] }])
    hoisted.callLlm.mockResolvedValue(reply(twice, candidate('Finds radar', [good(1), good(2)])))
    expect((await read()).stepCheckDroppedCount).toBe(1)
  })

  it('reads the wording after selector asides are cleaned off: "The page (#main) loads" is sent back', async () => {
    hoisted.callLlm.mockResolvedValue(reply(candidate('Opens', [good(1), { perform: 'Open', expect: [check('The page (#main) loads')] }])))
    await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    expect(promptOf(1)).toContain('"Opens": step 2 checks "The page loads"')
  })

  it('checks again after the refiner, and leaves out what it made unable to fail, keeping the grading positions paired', async () => {
    const cut = candidate('Cut', [good(1), { perform: 'Save', expect: [check('The steps finish without an error')] }])
    const kept = [candidate('Real', [good(1), good(2)]), candidate('Cut', [good(1), good(2)]), candidate('Also real', [good(1), good(2)])]
    hoisted.callLlm.mockResolvedValueOnce(reply(...kept))
    // The refiner cuts Cut's last real check, leaving the sentinel last.
    hoisted.refineCandidates.mockResolvedValueOnce({ refined: [kept[0], cut, kept[2]], refinedSourceOrdinals: [0, 1, 2], removals: [], used: true })
    const r = await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(r.output.candidates.map(c => c.name)).toEqual(['Real', 'Also real'])
    expect(r.stepCheckDroppedCount).toBe(1)
    expect(r.grading?.refinedSourceOrdinals).toEqual([0, 2])
    expect(r.grading?.removedBeforeSave).toEqual([{ ordinal: 1, by: 'stepCheck' }])
  })

  it('shares one retry with the fixed-parts check, telling both, and still throws for a bad part after it', async () => {
    const parts = { fixedParts: ['Search', 'Export'] }
    const weak = { ...candidate('Opens', [good(1), { perform: 'Open', expect: [check('The page loads')] }]), partIndex: 7 }
    hoisted.callLlm.mockResolvedValue(reply(weak))
    await expect(read(parts)).rejects.toThrow()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    expect(promptOf(1)).toMatch(/1 candidate\(s\) no `partIndex`.*from 0 to 1/)
    expect(promptOf(1)).toContain('"Opens": step 2 checks "The page loads"')
  })
})
