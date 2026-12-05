/**
 * Candidate-proposer transport: a document is read in rounds.
 *
 * A read first fixes the parts it will write tests for, then each run of
 * the job does one round: the model sees the whole document and the
 * whole part list, writes tests for the next few parts only, and the
 * round's tests and progress are saved. While parts remain the run
 * returns `continue`; the last round settles the kept tests and marks
 * the document read.
 *
 * Where the parts come from, pinned here:
 *
 *   - saved: parts saved from this same text are reused, nothing written
 *   - structure: the document's IDs, headings or scenarios, saved with
 *     their keys, so two different models save the same parts
 *   - model: a document with neither gets one titles-only call, which
 *     has a run of its own; the first round comes on the next run
 *
 * The matching and keep-in-use rules are pinned against a live database
 * in `documentParts.integration.test.ts`; the structure rules in
 * `documentParts.test.ts`. This pins the wiring.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NoObjectGeneratedError } from 'ai'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

const proposer = vi.hoisted(() => ({ proposeCandidates: vi.fn(), proposeDocumentParts: vi.fn() }))
const cand = vi.hoisted(() => ({
  upsertProposedCandidates: vi.fn(),
  listReferencedPartIds: vi.fn(),
  markSeenInSource: vi.fn(),
  settleSourceCheck: vi.fn(),
}))
const appRepo = vi.hoisted(() => ({
  findReferenceDoc: vi.fn(),
  saveReferenceDocParts: vi.fn(),
  checkReferenceDocText: vi.fn(),
  saveReferenceDocReadProgress: vi.fn(),
  markReferenceDocExtracted: vi.fn(),
  setReferenceDocExtractionStatus: vi.fn(),
}))
const dedup = vi.hoisted(() => ({ dropIndex: undefined as number | undefined, missingIds: [] as string[] }))
const grading = vi.hoisted(() => ({ enqueueGradingForProposal: vi.fn() }))

vi.mock('../proposalDedup.js', () => ({
  dedupeProposalBatch: vi.fn(async ({ candidates }: { candidates: unknown[] }) => {
    const survivingIndices = candidates.map((_, i) => i).filter(i => i !== dedup.dropIndex)
    return {
      survivors: survivingIndices.map(i => candidates[i]),
      survivingIndices,
      sourceCheck: { seenIds: [], missingIds: dedup.missingIds },
      counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    }
  }),
}))
vi.mock('../gradingEnqueue.js', async importActual => ({
  ...(await importActual<typeof import('../gradingEnqueue.js')>()),
  enqueueGradingForProposal: grading.enqueueGradingForProposal,
}))
vi.mock('../proposalScoring.js', () => ({
  accountProposalTrackers: vi.fn(async () => {}),
  accountDedupTracker: vi.fn(async () => {}),
  computePassUsage: vi.fn(async () => ({})),
}))
vi.mock('../proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(),
  buildProposerUserPrompt: vi.fn(),
  buildProposerPartsPrompt: vi.fn(),
  PROPOSER_VERSION: 'propose-candidates@2',
}))
// The real error class; only the model calls are replaced.
vi.mock('../proposeCandidates.js', async () => {
  const actual = await vi.importActual<typeof import('../proposeCandidates.js')>('../proposeCandidates.js')
  return {
    ...actual,
    proposeCandidates: (...a: unknown[]) => proposer.proposeCandidates(...a),
    proposeDocumentParts: (...a: unknown[]) => proposer.proposeDocumentParts(...a),
  }
})
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: (...a: unknown[]) => cand.upsertProposedCandidates(...a),
  listReferencedPartIds: (...a: unknown[]) => cand.listReferencedPartIds(...a),
  markSeenInSource: (...a: unknown[]) => cand.markSeenInSource(...a),
  settleSourceCheck: (...a: unknown[]) => cand.settleSourceCheck(...a),
  tryEmbedCandidate: vi.fn(async () => undefined),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: (...a: unknown[]) => appRepo.findReferenceDoc(...a),
  saveReferenceDocParts: (...a: unknown[]) => appRepo.saveReferenceDocParts(...a),
  checkReferenceDocText: (...a: unknown[]) => appRepo.checkReferenceDocText(...a),
  saveReferenceDocReadProgress: (...a: unknown[]) => appRepo.saveReferenceDocReadProgress(...a),
  markReferenceDocExtracted: (...a: unknown[]) => appRepo.markReferenceDocExtracted(...a),
  setReferenceDocExtractionStatus: (...a: unknown[]) => appRepo.setReferenceDocExtractionStatus(...a),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getOrgIdForWorkspace: vi.fn(async () => 'org-1') }))
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({ canSignNotes: vi.fn(async () => false) }))
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ requireCredits: vi.fn(async () => {}), allowedModelsForWorkspace: vi.fn(async () => undefined) }),
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/domain/candidateTests/candidateProposalOutboxRepository.js', () => ({
  CANDIDATE_PROPOSER_TRANSPORT_NAME: 'candidate-proposer',
  CANDIDATE_PROPOSER_MAX_ATTEMPTS: 2,
  CANDIDATE_PROPOSER_RETRY_SECONDS: [120],
}))

const { candidateProposerTransport } = await import('../transport.js')
const { PartAssignmentError } = await import('../proposeCandidates.js')
const { readPayload } = await import('../gradingTransport.js')

function row(attempts = 0): CandidateProposalOutboxRow {
  return {
    _id: 'job-1', transport: 'candidate-proposer', workspaceId: 'ws-1',
    applicationId: 'app-1', referenceDocId: 'doc-1',
    payload: {}, status: 'inFlight', attempts, createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

/** A document whose lines start with requirement IDs REQ-1..REQ-n. */
const idText = (n: number) => Array.from({ length: n }, (_, i) => `REQ-${i + 1} Requirement ${i + 1}`).join('\n')
/** Saved, quoted parts with ids part-1..part-n, as the repository returns them. */
const savedParts = (titles: string[]) => titles.map((title, i) => ({ id: `part-${i + 1}`, title, quote: title }))
const titlesOf = (n: number) => Array.from({ length: n }, (_, i) => `REQ-${i + 1} Requirement ${i + 1}`)
/** A document of `n` requirements whose parts were already found and
 * saved, with quotes, from this same text: a read goes straight to rounds. */
const doc = (over: Record<string, unknown>, n = 3) => ({
  filename: 'spec.md', text: idText(n), contentHash: 'v1', extractorVersion: 'passthrough@1',
  parts: savedParts(titlesOf(n)), partsContentHash: 'v1', ...over,
})
/** A document read for the first time: no parts yet. */
const newDoc = (over: Record<string, unknown> = {}) => ({
  filename: 'spec.md', text: idText(3), contentHash: 'v1', extractorVersion: 'passthrough@1', ...over,
})
const found = (titles: string[]) => titles.map(title => ({ title, quote: title }))
const useDoc = (d: Record<string, unknown>) => appRepo.findReferenceDoc.mockResolvedValue({ workspaceId: 'ws-1', doc: d })
const idea = (name: string, partIndex?: number) =>
  ({ name, description: `d ${name}`, intent: 'happy-path', tags: [], ...(partIndex !== undefined ? { partIndex } : {}) })
const answer = (candidates: unknown[]) => ({
  output: { candidates, backgroundContext: 'summary' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test',
  grading: { kept: candidates, refinedSourceOrdinals: candidates.map((_, i) => i), removedBeforeSave: [] },
})
const lastProgress = () => appRepo.saveReferenceDocReadProgress.mock.calls.at(-1)?.[2] as Record<string, unknown>
const proposalArgs = (call = 0) => proposer.proposeCandidates.mock.calls[call]![0] as Record<string, unknown>
const stamped = () => (cand.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<{ name: string; sourcePartId?: string }> })
  .candidates.map(c => [c.name, c.sourcePartId])

beforeEach(() => {
  vi.clearAllMocks()
  dedup.dropIndex = undefined
  dedup.missingIds = []
  delete process.env.PROPOSER_PARTS_PER_ROUND
  cand.listReferencedPartIds.mockResolvedValue(new Set())
  cand.upsertProposedCandidates.mockResolvedValue({ inserted: 0, unchangedDuplicates: 0, candidateIds: [] })
  appRepo.checkReferenceDocText.mockResolvedValue('current')
  appRepo.saveReferenceDocParts.mockImplementation(async (_a: string, _d: string, parts: Array<{ title: string; sourceKey?: string }>) =>
    ({ kind: 'saved', parts: parts.map((p, i) => ({ id: `part-${i + 1}`, ...p })) }))
  proposer.proposeCandidates.mockResolvedValue(answer([idea('a', 0)]))
})

describe('starting a read', () => {
  it('finds a new document\'s requirements with one quoted titles call, in a run of its own, even when it has requirement IDs', async () => {
    useDoc(newDoc())
    proposer.proposeDocumentParts.mockResolvedValue(found(['Log in', 'Log out']))
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'continue' })
    expect(appRepo.saveReferenceDocReadProgress.mock.calls[0]![2]).toMatchObject({ partIds: [], partsDone: 0 })
    expect(appRepo.saveReferenceDocParts.mock.calls[0]![2]).toEqual([
      { title: 'Log in', quote: 'Log in', origin: 'model' },
      { title: 'Log out', quote: 'Log out', origin: 'model' },
    ])
    expect(appRepo.saveReferenceDocParts.mock.calls[0]![4]).toEqual({ textHash: 'v1' })
    expect(lastProgress()).toMatchObject({ contentHash: 'v1', partIds: ['part-1', 'part-2'], partsDone: 0 })
    expect(proposer.proposeCandidates).not.toHaveBeenCalled()
  })

  it('reuses quoted parts saved from this same text, so a different model reading it changes nothing', async () => {
    useDoc(doc({ text: 'Just prose.', parts: savedParts(['Log in', 'Log out']) }))
    await candidateProposerTransport.dispatch(row())
    expect(proposer.proposeDocumentParts).not.toHaveBeenCalled()
    expect(appRepo.saveReferenceDocParts).not.toHaveBeenCalled()
    expect(proposalArgs()).toMatchObject({ fixedParts: ['Log in', 'Log out'] })
  })

  it('finds the parts again when the saved ones have no quotes, even with unchanged text', async () => {
    useDoc(doc({ parts: [{ id: 'old-1', title: 'Log in' }, { id: 'old-2', title: 'Log out' }] }))
    proposer.proposeDocumentParts.mockResolvedValue(found(['Log in', 'Log out']))
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'continue' })
    expect(proposer.proposeDocumentParts).toHaveBeenCalledTimes(1)
  })

  it('writes no tests for a part a person unticked', async () => {
    const parts: Array<Record<string, unknown>> = savedParts(['Log in', 'Glossary', 'Log out'])
    parts[1] = { ...parts[1], excluded: true }
    useDoc(doc({ parts }))
    await candidateProposerTransport.dispatch(row())
    expect(proposalArgs()).toMatchObject({ fixedParts: ['Log in', 'Log out'], partRound: { start: 0, end: 2 } })
  })

  it('finishes the read when the titles call finds no parts, instead of searching again every run', async () => {
    useDoc(newDoc({ text: 'A glossary with nothing to test.', filename: 'glossary.pdf' }))
    proposer.proposeDocumentParts.mockResolvedValue([])
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(proposer.proposeDocumentParts).toHaveBeenCalledTimes(1)
    expect(proposer.proposeCandidates).not.toHaveBeenCalled()
    expect(appRepo.markReferenceDocExtracted).toHaveBeenCalledTimes(1)
  })

  it('starts again from finding the parts when the text changed since the progress was saved', async () => {
    useDoc(newDoc({ readProgress: { contentHash: 'old', partIds: ['gone'], partsDone: 1, roundSize: 6 } }))
    proposer.proposeDocumentParts.mockResolvedValue(found(['Log in']))
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'continue' })
    expect(proposer.proposeDocumentParts).toHaveBeenCalledTimes(1)
  })
})

describe('reading in rounds', () => {
  const fourteen = idText(14)

  it('writes tests for one round, saves progress, and asks to run again', async () => {
    useDoc(doc({}, 14))
    proposer.proposeCandidates.mockResolvedValue(answer([idea('a', 0), idea('b', 5)]))
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'continue' })
    expect(proposalArgs()).toMatchObject({ partRound: { start: 0, end: 6 } })
    expect((proposalArgs().fixedParts as string[]).length).toBe(14)
    expect(stamped()).toEqual([['a', 'part-1'], ['b', 'part-6']])
    expect(lastProgress()).toMatchObject({ partsDone: 6, roundSize: 6, backgroundContext: 'summary' })
    expect(grading.enqueueGradingForProposal.mock.calls[0]![0]).toMatchObject({ proposalId: 'job-1:0' })
    expect(appRepo.markReferenceDocExtracted).not.toHaveBeenCalled()
  })

  it('carries on from saved progress, and the last round marks the document read', async () => {
    const parts = savedParts(Array.from({ length: 14 }, (_, i) => `REQ-${i + 1} Requirement ${i + 1}`))
    const progress = { contentHash: 'v1', partIds: parts.map(p => p.id), partsDone: 12, roundSize: 6, missingIds: ['kept-1'] }
    useDoc(doc({ text: fourteen, parts, partsContentHash: 'v1', readProgress: progress }))
    proposer.proposeCandidates.mockResolvedValue(answer([idea('last', 13)]))
    dedup.missingIds = ['kept-1', 'kept-2']
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(proposalArgs()).toMatchObject({ partRound: { start: 12, end: 14 } })
    expect(stamped()).toEqual([['last', 'part-14']])
    expect(grading.enqueueGradingForProposal.mock.calls[0]![0]).toMatchObject({ proposalId: 'job-1:12' })
    // Only a kept test every round proved absent is marked missing.
    expect(cand.settleSourceCheck).toHaveBeenCalledWith({ applicationId: 'app-1', referenceDocId: 'doc-1' }, ['kept-1'])
    expect(appRepo.markReferenceDocExtracted).toHaveBeenCalledTimes(1)
    // The finished last round is saved before finishing, so a failed finish
    // is retried without paying for the round again.
    expect(lastProgress()).toMatchObject({ partsDone: 14 })
    expect(appRepo.saveReferenceDocReadProgress.mock.invocationCallOrder.at(-1)!)
      .toBeLessThan(appRepo.markReferenceDocExtracted.mock.invocationCallOrder[0]!)
  })

  it('reads a 500 KB document with 300 requirements to the end, never asking one call for more than 6 parts', async () => {
    // Each requirement padded so the document is about 500 KB of text.
    const text = Array.from({ length: 300 }, (_, i) => `REQ-${i + 1} Requirement ${i + 1}. ${'detail '.repeat(240)}`).join('\n')
    expect(text.length).toBeGreaterThan(500_000)
    let current: Record<string, unknown> = newDoc({ text })
    proposer.proposeDocumentParts.mockResolvedValue(found(titlesOf(300)))
    // The stub store: what one run saves, the next run reads back.
    appRepo.findReferenceDoc.mockImplementation(async () => ({ workspaceId: 'ws-1', doc: current }))
    appRepo.saveReferenceDocParts.mockImplementation(async (_a: string, _d: string, parts: Array<{ title: string; sourceKey?: string }>) => {
      const saved = parts.map((p, i) => ({ id: `part-${i + 1}`, ...p }))
      current = { ...current, parts: saved, partsContentHash: 'v1' }
      return { kind: 'saved', parts: saved }
    })
    appRepo.saveReferenceDocReadProgress.mockImplementation(async (_a: string, _d: string, progress: Record<string, unknown>) => {
      current = { ...current, readProgress: progress }
    })
    proposer.proposeCandidates.mockImplementation(async (input: { partRound: { start: number } }) =>
      answer([idea(`test for ${input.partRound.start}`, input.partRound.start)]))

    let runs = 0
    let out: { kind: string } = { kind: 'continue' }
    while (out.kind === 'continue' && runs < 100) {
      out = await candidateProposerTransport.dispatch(row())
      runs++
    }
    expect(out).toEqual({ kind: 'sent' })
    // One run finds the parts, then 50 rounds of 6.
    expect(runs).toBe(51)
    const rounds = proposer.proposeCandidates.mock.calls.map(c => (c[0] as { partRound: { start: number; end: number } }).partRound)
    expect(rounds.every(r => r.end - r.start <= 6)).toBe(true)
    expect(rounds.map(r => r.start)).toEqual(Array.from({ length: 50 }, (_, i) => i * 6))
    expect(appRepo.markReferenceDocExtracted).toHaveBeenCalledTimes(1)
  })

  it('gives each round one time budget below the job claim, and a round that runs out is retried smaller', async () => {
    const { ROUND_MODEL_BUDGET_MS } = await import('../transport.js')
    const { LEASE_DURATION_MS } = await import('@server/domain/outbox/index.js')
    expect(ROUND_MODEL_BUDGET_MS).toBeLessThan(LEASE_DURATION_MS)
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    useDoc(doc({}, 14))
    proposer.proposeCandidates.mockImplementation(async (input: { abortSignal: AbortSignal }) => {
      // A slow worker: the budget runs out while the model is answering.
      expect(input.abortSignal).toBe(controller.signal)
      controller.abort()
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    })
    const out = await candidateProposerTransport.dispatch(row())
    expect(timeout).toHaveBeenCalledWith(ROUND_MODEL_BUDGET_MS)
    timeout.mockRestore()
    expect(out.kind).toBe('failed')
    expect(lastProgress()).toMatchObject({ partsDone: 0, roundSize: 3 })
    expect(appRepo.setReferenceDocExtractionStatus).toHaveBeenLastCalledWith(
      'app-1', 'doc-1', 'retrying', expect.objectContaining({ failureKind: 'no-response' }),
    )
  })

  it('halves the round that failed, not the usual size, so a short last round asks for less', async () => {
    const parts = savedParts(Array.from({ length: 8 }, (_, i) => `REQ-${i + 1} Requirement ${i + 1}`))
    useDoc(doc({
      text: idText(8), parts, partsContentHash: 'v1',
      readProgress: { contentHash: 'v1', partIds: parts.map(p => p.id), partsDone: 6, roundSize: 6 },
    }))
    proposer.proposeCandidates.mockRejectedValue(new NoObjectGeneratedError({
      message: 'No object generated: the model did not return a response.',
      response: { id: 'r', timestamp: new Date(), modelId: 'm' },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      finishReason: 'length',
    } as ConstructorParameters<typeof NoObjectGeneratedError>[0]))
    await candidateProposerTransport.dispatch(row())
    expect(proposalArgs()).toMatchObject({ partRound: { start: 6, end: 8 } })
    expect(lastProgress()).toMatchObject({ partsDone: 6, roundSize: 1 })
  })

  it('takes its round size from the setting', async () => {
    process.env.PROPOSER_PARTS_PER_ROUND = '4'
    useDoc(doc({}, 14))
    await candidateProposerTransport.dispatch(row())
    expect(proposalArgs()).toMatchObject({ partRound: { start: 0, end: 4 } })
  })

  it('halves the round when the reply came back empty, so the retry asks for less', async () => {
    useDoc(doc({}, 14))
    proposer.proposeCandidates.mockRejectedValue(new NoObjectGeneratedError({
      message: 'No object generated: the model did not return a response.',
      response: { id: 'r', timestamp: new Date(), modelId: 'm' },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      finishReason: 'length',
    } as ConstructorParameters<typeof NoObjectGeneratedError>[0]))
    const out = await candidateProposerTransport.dispatch(row())
    expect(out.kind).toBe('failed')
    expect(lastProgress()).toMatchObject({ partsDone: 0, roundSize: 3 })
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
  })
})

describe('a part cleared while the read was stopped', () => {
  // The read stopped after it fixed its parts, a person cleared "Glossary"
  // in the document's list, and Read the rest carried the read on. Its
  // part list still holds the cleared part, so the model writes tests for
  // it and the save leaves them out.
  const parts: Array<Record<string, unknown>> = savedParts(['Log in', 'Glossary', 'Log out'])
  parts[1] = { ...parts[1], excluded: true }
  const carriedOn = () =>
    doc({ parts, readProgress: { contentHash: 'v1', partIds: ['part-1', 'part-2', 'part-3'], partsDone: 0, roundSize: 6 } })
  const queued = () => grading.enqueueGradingForProposal.mock.calls[0]![0].payload as Record<string, unknown>
  const names = (list: unknown) => (list as Array<{ name: string }>).map(c => c.name)

  it('grades exactly what was saved, and lists the cleared part\'s tests as removed', async () => {
    useDoc(carriedOn())
    // Four kept tests. The refiner removed ordinal 1; 0, 2 and 3 got
    // through as a, b and c. The duplicate check then removes a.
    const kept = [idea('k0'), idea('k1'), idea('k2'), idea('k3')]
    proposer.proposeCandidates.mockResolvedValue({
      ...answer([idea('a', 0), idea('b', 1), idea('c', 2)]),
      grading: {
        kept,
        refinedSourceOrdinals: [0, 2, 3],
        removedBeforeSave: [{ ordinal: 1, by: 'refiner', reason: 'nothing to check' }],
      },
    })
    dedup.dropIndex = 0
    cand.upsertProposedCandidates.mockResolvedValue({ inserted: 1, unchangedDuplicates: 0, candidateIds: ['id-c'] })

    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    // b came from Glossary, so only c is saved.
    expect(stamped()).toEqual([['c', 'part-3']])
    const p = queued()
    expect(p.kept).toBe(kept)
    expect(names(p.refined)).toEqual(['c'])
    // c is ordinal 3, paired with c's own id.
    expect(p.refinedSourceOrdinals).toEqual([3])
    expect(p.candidateIds).toEqual(['id-c'])
    // Still what the refiner kept, duplicate and cleared part included.
    expect(p.refinerKeptOrdinals).toEqual([0, 2, 3])
    expect(p.removedBeforeSave).toEqual([
      { ordinal: 1, by: 'refiner', reason: 'nothing to check' },
      { ordinal: 2, by: 'partExcluded' },
    ])
    // The grade runs this check on its row; before the fix it refused it.
    expect(readPayload(p)).not.toBeNull()
  })

  it('still queues a grade when every test came from the cleared part', async () => {
    useDoc(carriedOn())
    proposer.proposeCandidates.mockResolvedValue({
      ...answer([idea('a', 1), idea('b', 1)]),
      grading: { kept: [idea('k0'), idea('k1')], refinedSourceOrdinals: [0, 1], removedBeforeSave: [] },
    })

    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(stamped()).toEqual([])
    const p = queued()
    expect(p.refined).toEqual([])
    expect(p.refinedSourceOrdinals).toEqual([])
    expect(p.candidateIds).toEqual([])
    expect(p.removedBeforeSave).toEqual([
      { ordinal: 0, by: 'partExcluded' },
      { ordinal: 1, by: 'partExcluded' },
    ])
    expect(readPayload(p)).not.toBeNull()
  })
})

describe('when a round cannot save', () => {
  it('retries, saving no tests, when the text changed while the round ran', async () => {
    useDoc(doc({}))
    appRepo.checkReferenceDocText.mockResolvedValueOnce('text-changed')
    expect((await candidateProposerTransport.dispatch(row())).kind).toBe('failed')
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
  })

  it('stops, saving no tests, when the document was deleted while the round ran', async () => {
    useDoc(doc({}))
    appRepo.checkReferenceDocText.mockResolvedValueOnce('not-found')
    expect((await candidateProposerTransport.dispatch(row())).kind).toBe('dead')
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
  })

  it('stops for good, saving nothing, when the model would not place its tests on the round\'s parts', async () => {
    useDoc(doc({}))
    proposer.proposeCandidates.mockRejectedValueOnce(new PartAssignmentError())
    const out = await candidateProposerTransport.dispatch(row())
    expect(out).toMatchObject({ kind: 'dead', reason: expect.stringMatching(/nothing was saved/) })
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
  })

  it('stops without saving parts when the document changed before they were saved', async () => {
    useDoc(newDoc())
    proposer.proposeDocumentParts.mockResolvedValue(found(['Log in']))
    appRepo.saveReferenceDocParts.mockResolvedValueOnce({ kind: 'text-changed' })
    expect((await candidateProposerTransport.dispatch(row())).kind).toBe('failed')
    expect(proposer.proposeCandidates).not.toHaveBeenCalled()
  })
})
