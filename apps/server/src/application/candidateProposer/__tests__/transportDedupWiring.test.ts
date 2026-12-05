/**
 * Candidate-proposer transport ↔ semantic dedup wiring.
 *
 * The dedup ENGINE and the `dedupeProposalBatch` HELPER are unit-tested
 * elsewhere. This pins the TRANSPORT's contract with the helper: when the
 * dedup suppresses one of several proposed candidates, only the SURVIVORS
 * reach `upsertProposedCandidates`, and the grading payload's parallel
 * arrays (`refined`, `refinedSourceOrdinals`) are filtered to the same
 * survivors so they stay index-aligned with the survivor upsert's
 * `candidateIds` (the CQI ordinal contract).
 *
 * The helper is MOCKED (not driven) on purpose: driving the real helper
 * repeats its own coverage and — because it fails open — could hide a
 * broken transport contract behind a keep-everything fallback.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

const dedup = vi.hoisted(() => ({ dedupeProposalBatch: vi.fn() }))
const upsert = vi.hoisted(() => ({ upsertProposedCandidates: vi.fn() }))
const sourceCheck = vi.hoisted(() => ({ markSeenInSource: vi.fn(), settleSourceCheck: vi.fn() }))
const grading = vi.hoisted(() => ({ enqueueGradingForProposal: vi.fn() }))

vi.mock('../proposalDedup.js', () => ({
  dedupeProposalBatch: (...a: unknown[]) => dedup.dedupeProposalBatch(...a),
}))
vi.mock('../gradingEnqueue.js', async importActual => ({
  ...(await importActual<typeof import('../gradingEnqueue.js')>()),
  enqueueGradingForProposal: (...a: unknown[]) => grading.enqueueGradingForProposal(...a),
}))
vi.mock('../proposalScoring.js', () => ({
  accountProposalTrackers: vi.fn(async () => {}),
  accountDedupTracker: vi.fn(async () => {}),
  computePassUsage: vi.fn(async () => ({ proposer: { costCents: null }, refiner: { costCents: null } })),
}))
vi.mock('../proposeCandidates.js', () => ({
  planDocumentParts: () => ({ titles: [], titleByCandidate: [] }),
  proposeCandidates: vi.fn(async () => ({
    // Two refined candidates; grading pairs each to its source ordinal.
    output: {
      candidates: [
        { name: 'c0', description: 'd0', intent: 'happy-path', tags: [] },
        { name: 'c1', description: 'd1', intent: 'happy-path', tags: [] },
      ],
      backgroundContext: 'ctx',
    },
    modelId: 'model-proposer',
    refinerModelId: 'model-refiner',
    proposerVersion: 'v-test',
    grading: {
      kept: [
        { name: 'c0', description: 'd0', intent: 'happy-path', tags: [] },
        { name: 'c1', description: 'd1', intent: 'happy-path', tags: [] },
        { name: 'cX', description: 'dX', intent: 'happy-path', tags: [] },
      ],
      refinedSourceOrdinals: [0, 1],
      // The refiner removed cX before the save.
      removedBeforeSave: [{ ordinal: 2, by: 'refiner', reason: 'no basis in the source' }],
    },
  })),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: (...a: unknown[]) => upsert.upsertProposedCandidates(...a),
  tryEmbedCandidate: vi.fn(async () => undefined),
  markSeenInSource: (...a: unknown[]) => sourceCheck.markSeenInSource(...a),
  settleSourceCheck: (...a: unknown[]) => sourceCheck.settleSourceCheck(...a),
  listReferencedPartIds: vi.fn(async () => new Set<string>()),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: vi.fn(async () => ({ workspaceId: 'ws-1', doc: { filename: 'spec.pdf', text: 'text', contentHash: 'h', partsContentHash: 'h', parts: [{ id: 'p1', title: 'Part one', quote: 'some' }] } })),
  saveReferenceDocReadProgress: vi.fn(async () => {}),
  clearReferenceDocReadProgress: vi.fn(async () => {}),
  checkReferenceDocText: vi.fn(async () => 'current'),
  setReferenceDocExtractionStatus: vi.fn(async () => {}),
  markReferenceDocExtracted: vi.fn(async () => {}),
  saveReferenceDocParts: vi.fn(async () => ({ kind: 'saved', parts: [] })),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: vi.fn(async () => 'org-1'),
}))
vi.mock('@server/domain/candidateTests/candidateProposalOutboxRepository.js', () => ({
  CANDIDATE_PROPOSER_TRANSPORT_NAME: 'candidate-proposer',
  CANDIDATE_PROPOSER_MAX_ATTEMPTS: 2,
  CANDIDATE_PROPOSER_RETRY_SECONDS: [120],
}))

const { candidateProposerTransport } = await import('../transport.js')

function row(): CandidateProposalOutboxRow {
  return {
    _id: 'outbox-1', transport: 'candidate-proposer', workspaceId: 'ws-1',
    applicationId: 'app-1', referenceDocId: 'doc-1', triggeredByUserId: 'user-1',
    payload: {}, status: 'inFlight', attempts: 1, createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

beforeEach(() => {
  vi.clearAllMocks()
  upsert.upsertProposedCandidates.mockResolvedValue({ inserted: 1, unchangedDuplicates: 0, candidateIds: ['id-c1'] })
})

describe('candidateProposerTransport — dedup survivor wiring', () => {
  it('upserts only survivors and filters the grading arrays to match', async () => {
    // The dedup suppresses c0 (index 0); only c1 (index 1) survives.
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
      survivors: [candidates[1]],
      survivingIndices: [1],
      sourceCheck: { seenIds: [], missingIds: [] },
      counters: { escalated: 1, suppressed: 1, rescued: 0, judgeFailures: 0 },
    }))

    const outcome = await candidateProposerTransport.dispatch(row())
    expect(outcome).toEqual({ kind: 'sent' })

    // Only the survivor reached the upsert.
    const upsertArg = upsert.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<{ name: string }> }
    expect(upsertArg.candidates.map(c => c.name)).toEqual(['c1'])

    // The grading arrays were filtered to the survivor and stay parallel to
    // the survivor upsert's candidateIds.
    const gArg = grading.enqueueGradingForProposal.mock.calls[0]![0] as {
      payload: {
        refined: Array<{ name: string }>; refinedSourceOrdinals: number[]; candidateIds: string[]; kept: unknown[]
        refinerKeptOrdinals: number[]; removedBeforeSave: unknown[]
      }
    }
    expect(gArg.payload.refined.map(c => c.name)).toEqual(['c1'])
    expect(gArg.payload.refinedSourceOrdinals).toEqual([1])
    expect(gArg.payload.candidateIds).toEqual(['id-c1'])
    // `kept` (proposer pass) stays the full pre-refine set — dedup runs post-refine.
    expect(gArg.payload.kept).toHaveLength(3)
    // both halves of "why not saved" reach the grade: what the
    // proposal removed, and what it kept before the duplicate check (so
    // the grade can tell that c0 went to the duplicate check).
    expect(gArg.payload.removedBeforeSave).toEqual([{ ordinal: 2, by: 'refiner', reason: 'no basis in the source' }])
    expect(gArg.payload.refinerKeptOrdinals).toEqual([0, 1])
  })

  it('passes every candidate through when the dedup suppresses nothing', async () => {
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
      survivors: candidates,
      survivingIndices: candidates.map((_, i) => i),
      sourceCheck: { seenIds: [], missingIds: [] },
      counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    }))
    upsert.upsertProposedCandidates.mockResolvedValue({ inserted: 2, unchangedDuplicates: 0, candidateIds: ['id-c0', 'id-c1'] })

    await candidateProposerTransport.dispatch(row())
    const upsertArg = upsert.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<{ name: string }> }
    expect(upsertArg.candidates.map(c => c.name)).toEqual(['c0', 'c1'])
    const gArg = grading.enqueueGradingForProposal.mock.calls[0]![0] as {
      payload: { refinedSourceOrdinals: number[] }
    }
    expect(gArg.payload.refinedSourceOrdinals).toEqual([0, 1])
  })
})

describe('candidateProposerTransport — suggestions tests were built from', () => {
  it('checks the batch against this document, saves matches before the upsert, and settles after it', async () => {
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
      survivors: candidates,
      survivingIndices: candidates.map((_, i) => i),
      sourceCheck: { seenIds: ['kept-1'], missingIds: ['kept-2'] },
      counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    }))
    const order: string[] = []
    sourceCheck.markSeenInSource.mockImplementation(async () => { order.push('seen') })
    upsert.upsertProposedCandidates.mockImplementation(async () => {
      order.push('upsert')
      return { inserted: 2, unchangedDuplicates: 0, candidateIds: ['id-c0', 'id-c1'] }
    })
    sourceCheck.settleSourceCheck.mockImplementation(async () => { order.push('settle') })

    const outcome = await candidateProposerTransport.dispatch(row())

    expect(outcome).toEqual({ kind: 'sent' })
    const source = { applicationId: 'app-1', referenceDocId: 'doc-1' }
    expect((dedup.dedupeProposalBatch.mock.calls[0]![0] as { source: unknown }).source).toEqual(source)
    expect(sourceCheck.markSeenInSource).toHaveBeenCalledWith(['kept-1'])
    expect(sourceCheck.settleSourceCheck).toHaveBeenCalledWith(source, ['kept-2'])
    expect(order).toEqual(['seen', 'upsert', 'settle'])
  })

  it('a failed settle is retried rather than marking the document read', async () => {
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
      survivors: candidates,
      survivingIndices: candidates.map((_, i) => i),
      sourceCheck: { seenIds: [], missingIds: [] },
      counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    }))
    sourceCheck.settleSourceCheck.mockRejectedValue(new Error('db down'))
    const outcome = await candidateProposerTransport.dispatch(row())
    expect(outcome).toMatchObject({ kind: 'failed' })
  })
})
