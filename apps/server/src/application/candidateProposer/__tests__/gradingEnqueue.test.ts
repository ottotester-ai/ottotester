/**
 * Queueing a grade after a proposal is saved.
 *
 * This is the only place a grading payload is assembled, and both
 * proposing paths call it. That is the point of the file: two call sites
 * hand-building the same shape is how a field goes missing, and the
 * fields here fail silently when they do. Drop `passUsage` and every
 * score row simply carries no cost, with nothing erroring anywhere.
 *
 * The other thing pinned here is that a failure to queue never
 * propagates. By the time this runs the candidates are saved and the
 * source is already marked done, so a queue write that throws must not
 * take down a proposal that succeeded. The cost of losing one grade is a
 * gap in a reporting chart.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ProposedCandidateRaw } from '../proposeCandidates.js'

const enqueueCandidateGrading = vi.fn(async (_input: unknown) => ({}))
const hasPendingForProposal = vi.fn(async (_id: string) => false)

vi.mock('@server/domain/candidateTests/candidateGradingOutboxRepository.js', () => ({
  enqueueCandidateGrading,
  hasPendingForProposal,
}))

const { buildGradingPayload, enqueueGradingForProposal } = await import('../gradingEnqueue.js')

const CANDIDATE = { name: 'c1', description: 'd', intent: 'happy-path', tags: [] }

function input(over: Record<string, unknown> = {}) {
  return {
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    proposalId: 'proposal-9',
    referenceDocId: 'doc-1',
    triggeredByUserId: 'user-42',
    payload: {
      filename: 'spec.pdf',
      extractedText: 'the source text',
      kept: [CANDIDATE],
      refined: [CANDIDATE],
      refinedSourceOrdinals: [0],
      candidateIds: ['cand-1'],
      proposerModel: 'model-proposer',
      refinerModel: 'model-refiner',
      passUsage: { proposer: { costCents: 2 }, refiner: { costCents: 1 } },
    },
    ...over,
  } as Parameters<typeof enqueueGradingForProposal>[0]
}

beforeEach(() => {
  vi.clearAllMocks()
  hasPendingForProposal.mockResolvedValue(false)
})

describe('what it queues', () => {
  it('carries every field the grade cannot recompute', async () => {
    const result = await enqueueGradingForProposal(input())
    expect(result).toEqual({ kind: 'enqueued' })

    const queued = enqueueCandidateGrading.mock.calls[0]?.[0] as {
      proposalId: string
      referenceDocId?: string
      triggeredByUserId?: string
      payload: Record<string, unknown>
    }
    expect(queued.proposalId).toBe('proposal-9')
    expect(queued.triggeredByUserId).toBe('user-42')
    // Each of these exists nowhere else by the time the grade runs: the
    // ids stop being authoritative after the upsert, the pass costs come
    // from trackers only the proposing job holds, and the text can be
    // replaced by a refresh.
    expect(queued.payload.candidateIds).toEqual(['cand-1'])
    expect(queued.payload.passUsage).toEqual({
      proposer: { costCents: 2 },
      refiner: { costCents: 1 },
    })
    expect(queued.payload.extractedText).toBe('the source text')
    expect(queued.payload.refinedSourceOrdinals).toEqual([0])
  })

  it('omits the document id for an imported issue', async () => {
    // An issue is not a document. The field is diagnostics-only, and
    // writing an empty one would put a meaningless key on every row.
    await enqueueGradingForProposal(input({ referenceDocId: undefined }))
    const queued = enqueueCandidateGrading.mock.calls[0]?.[0] as { referenceDocId?: string }
    expect(queued).not.toHaveProperty('referenceDocId')
  })

  it('queues nothing when there is nothing to grade', async () => {
    // An empty proposal would otherwise queue a job that spends a model
    // call to score zero candidates.
    const result = await enqueueGradingForProposal(
      input({ payload: { ...input().payload, kept: [] } }),
    )
    // Its own outcome, not folded into the dedup one: "there was nothing
    // to grade" and "a grade is already running" are different facts.
    expect(result.kind).toBe('nothing-to-grade')
    expect(enqueueCandidateGrading).not.toHaveBeenCalled()
  })
})

describe('when it does not queue twice', () => {
  it('skips when a grade is already queued for the proposal', async () => {
    hasPendingForProposal.mockResolvedValue(true)
    const result = await enqueueGradingForProposal(input())
    expect(result).toEqual({ kind: 'already-queued' })
    expect(enqueueCandidateGrading).not.toHaveBeenCalled()
  })

  it('pushes through when the check itself fails', async () => {
    // The unique index is the real guard; a broken read must not stop a
    // grade being queued at all.
    hasPendingForProposal.mockRejectedValue(new Error('mongo down'))
    const result = await enqueueGradingForProposal(input())
    expect(result).toEqual({ kind: 'enqueued' })
    expect(enqueueCandidateGrading).toHaveBeenCalledTimes(1)
  })

  it('reads a duplicate-key race as already queued', async () => {
    // Losing the race is the same outcome the precheck reports, so it is
    // not a failure worth logging as one.
    // Matched on the driver's error CODE, not the message text — a
    // message-matching check would break the moment a driver reworded it.
    enqueueCandidateGrading.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: 11000 }),
    )
    const result = await enqueueGradingForProposal(input())
    expect(result).toEqual({ kind: 'already-queued' })
  })
})

describe('when the queue write fails', () => {
  it('reports the failure instead of throwing', async () => {
    // The candidates are already saved at this point. Throwing here would
    // turn a successful proposal into a retried one, which would re-run
    // the proposer and spend again.
    enqueueCandidateGrading.mockRejectedValue(new Error('write concern failed'))

    const result = await enqueueGradingForProposal(input())

    expect(result.kind).toBe('enqueue-failed')
    expect(result.reason).toContain('write concern')
  })
})

describe('buildGradingPayload', () => {
  const c = (name: string) => ({ ...CANDIDATE, name }) as ProposedCandidateRaw
  // Four tests kept, the refiner keeps ordinals 0, 2 and 3 as three tests.
  // The save is given the first and the third; the second was left out for
  // its unticked part.
  const base = {
    filename: 'spec.pdf',
    extractedText: 'the source text',
    grading: {
      kept: [c('k0'), c('k1'), c('k2'), c('k3')],
      refinedSourceOrdinals: [0, 2, 3],
      removedBeforeSave: [{ ordinal: 1, by: 'refiner' as const, reason: 'a step, not a test' }],
      refinerUsed: true,
    },
    refinedAll: [c('r0'), c('r2'), c('r3')],
    savedIndices: [0, 2],
    candidateIds: ['cand-a', 'cand-b'],
    proposerModel: 'model-proposer',
    refinerModel: 'model-refiner',
    passUsage: { proposer: { costCents: 2 }, refiner: { costCents: 1 } },
  }

  it('keeps what was saved in line with the saved ids, and the refiner set whole', () => {
    const p = buildGradingPayload({ ...base, partExcludedIndices: [1] })
    expect(p.kept).toHaveLength(4)
    expect(p.refined.map(r => r.name)).toEqual(['r0', 'r3'])
    expect(p.refinedSourceOrdinals).toEqual([0, 3])
    expect(p.candidateIds).toEqual(['cand-a', 'cand-b'])
    expect(p.refinerKeptOrdinals).toEqual([0, 2, 3])
    expect(p.passUsage).toEqual(base.passUsage)
  })

  it('carries whether a refiner read the tests', () => {
    expect(buildGradingPayload(base).refinerUsed).toBe(true)
    expect(buildGradingPayload({ ...base, grading: { ...base.grading, refinerUsed: false } }).refinerUsed).toBe(false)
  })

  it("lists the proposal's removals, then the tests left out for their part, and never a duplicate", () => {
    const p = buildGradingPayload({ ...base, partExcludedIndices: [1] })
    expect(p.removedBeforeSave).toEqual([
      { ordinal: 1, by: 'refiner', reason: 'a step, not a test' },
      { ordinal: 2, by: 'partExcluded' },
    ])
    expect(p.removedBeforeSave!.some(r => (r.by as string) === 'duplicate')).toBe(false)
  })

  it('adds no part removals for an issue proposal, which has no parts', () => {
    const p = buildGradingPayload(base)
    expect(p.removedBeforeSave).toEqual(base.grading.removedBeforeSave)
  })
})
