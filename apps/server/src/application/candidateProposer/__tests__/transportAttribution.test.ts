/**
 * Tests that the candidate-proposer transport attributes a proposal's
 * out-of-run LLM spend to the user who triggered it.
 *
 * The proposer is outbox-dispatched, so the triggering user rides on the
 * outbox row (stamped at enqueue). This drives the REAL
 * `candidateProposerTransport.dispatch(row)` happy path with every
 * out-of-process dep mocked, and asserts the `userId` handed to
 * `recordOutOfRunSpend`:
 *
 *   - row carries `triggeredByUserId` → accounting gets that id (the
 *     proposal's spend attributes to the user).
 *   - row has none (backfill / legacy) → accounting gets `undefined`, so
 *     S4 buckets that spend under `system` rather than failing.
 *
 * The proposal accounts TWO passes, not three. The auditor's
 * spend moved to the grading job, which bills it from a tracker filled in
 * a different process tick. That makes the user id's hop onto the grading
 * row load-bearing and invisible: drop it and the auditor's spend silently
 * re-buckets under `system` with nothing failing anywhere. So the third
 * test below follows the id across that hop rather than trusting it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

// Typed with an explicit param so `.mock.calls[i][0]` is a readable
// argument, not an empty tuple.
const recordOutOfRunSpend = vi.fn(async (_inputs: unknown) => ({
  accounted: true,
  period: '2026-07',
  agentCostCents: 10,
}))

const enqueueCandidateGrading = vi.fn(async (_input: unknown) => ({}))

vi.mock('@server/application/spend/recordOutOfRunSpend.js', () => ({
  recordOutOfRunSpend,
}))

// Ref-doc lookup + status writes — no-op stubs; the doc's workspaceId
// must match the row's or the transport short-circuits to `dead`.
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: vi.fn(async () => ({
    workspaceId: 'ws-1',
    doc: { filename: 'spec.pdf', text: 'some extracted text', contentHash: 'h', partsContentHash: 'h', parts: [{ id: 'p1', title: 'Part one', quote: 'some' }] },
  })),
  saveReferenceDocReadProgress: vi.fn(async () => {}),
  clearReferenceDocReadProgress: vi.fn(async () => {}),
  checkReferenceDocText: vi.fn(async () => 'current'),
  setReferenceDocExtractionStatus: vi.fn(async () => {}),
  markReferenceDocExtracted: vi.fn(async () => {}),
  saveReferenceDocParts: vi.fn(async () => ({ kind: 'saved', parts: [] })),
}))

// Org resolution — a real org id so the accounting branch fires.
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: vi.fn(async () => 'org-1'),
}))

// The entitlement port answers credits (admit) and per-agent models
// (unbounded, empty overrides) itself for a self-hosted org; `recordOutOfRunSpend`
// (mocked above) is what the port's spend recorder delegates to.

// The LLM proposal itself. Returns one candidate and a `grading` block so
// the grading-enqueue path actually runs — an empty proposal would skip it
// and the third test would pass without proving anything.
vi.mock('../proposeCandidates.js', () => ({
  planDocumentParts: () => ({ titles: [], titleByCandidate: [] }),
  proposeCandidates: vi.fn(async () => ({
    output: {
      candidates: [{ name: 'c1', description: 'd', intent: 'happy-path', tags: [] }],
      backgroundContext: 'ctx',
    },
    modelId: 'model-proposer',
    refinerModelId: 'model-refiner',
    proposerVersion: 'v-test',
    grading: {
      kept: [{ name: 'c1', description: 'd', intent: 'happy-path', tags: [] }],
      refinedSourceOrdinals: [0],
      removedBeforeSave: [],
    },
  })),
}))

// Candidate persistence — the upsert must hand back ids, because the
// grading row carries them (they are authoritative only here).
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: vi.fn(async () => ({ candidateIds: ['cand-1'] })),
  tryEmbedCandidate: vi.fn(async () => undefined),
  // The proposal-time semantic dedup reads the app's existing
  // candidate vectors. Empty corpus here → nothing is escalated/suppressed,
  // so the dedup adds no accounting call and every candidate survives.
  listActiveVectorsForApp: vi.fn(async () => []),
  // The source check for kept in-use suggestions (none pending here).
  listPendingInSource: vi.fn(async () => []),
  markSeenInSource: vi.fn(async () => {}),
  settleSourceCheck: vi.fn(async () => {}),
  listReferencedPartIds: vi.fn(async () => new Set<string>()),
}))

// The grading queue. Stubbed so the test asserts what gets enqueued
// without dragging in the Mongoose model chain.
vi.mock('@server/domain/candidateTests/candidateGradingOutboxRepository.js', () => ({
  CANDIDATE_GRADING_TRANSPORT_NAME: 'candidate-grading',
  enqueueCandidateGrading,
  hasPendingForProposal: vi.fn(async () => false),
}))

// Price catalog for `computePassUsage` — empty is fine, it only decides
// whether the pass costs come out null.
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ listModelPricing: async () => [] }),
}))

// Only the transport-name const is consumed from the outbox repo — stub
// it so the test doesn't drag in the Mongoose model chain.
vi.mock('@server/domain/candidateTests/candidateProposalOutboxRepository.js', () => ({
  CANDIDATE_PROPOSER_TRANSPORT_NAME: 'candidate-proposer',
  CANDIDATE_PROPOSER_MAX_ATTEMPTS: 2,
  CANDIDATE_PROPOSER_RETRY_SECONDS: [120],
}))

// The duplicate check, so a case can make it spend and then fail. By
// default it keeps every candidate and spends nothing, as the real one
// does against an empty corpus.
const dedupeProposalBatch = vi.fn(async (input: { candidates: unknown[] }) => ({
  survivors: input.candidates,
  survivingIndices: input.candidates.map((_, i) => i),
  counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
  sourceCheck: { seenIds: [] as string[], missingIds: [] as string[] },
}))
vi.mock('../proposalDedup.js', () => ({ dedupeProposalBatch: (input: never) => dedupeProposalBatch(input) }))

const { candidateProposerTransport } = await import('../transport.js')
const { proposeCandidates } = await import('../proposeCandidates.js')
const { tryEmbedCandidate, markSeenInSource } = await import('@server/domain/candidateTests/index.js')

/** Build a minimal outbox row the transport's happy path reads. Cast
 * because the state-machine fields (status/attempts/timestamps) are
 * irrelevant to the accounting seam under test. */
function row(triggeredByUserId?: string): CandidateProposalOutboxRow {
  return {
    _id: 'outbox-1',
    transport: 'candidate-proposer',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    referenceDocId: 'doc-1',
    ...(triggeredByUserId ? { triggeredByUserId } : {}),
    payload: {},
    status: 'inFlight',
    attempts: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

beforeEach(() => {
  recordOutOfRunSpend.mockClear()
  enqueueCandidateGrading.mockClear()
})

describe('candidateProposerTransport — spend attribution', () => {
  it('accounts the proposal under the triggering user id from the row', async () => {
    const outcome = await candidateProposerTransport.dispatch(row('user-42'))
    expect(outcome).toEqual({ kind: 'sent' })

    // The proposal accounts the two
    // passes it actually spends on. No `auditor` here: that spend belongs
    // to the grading job now, and billing it from this side would bill a
    // tracker that never saw a call.
    expect(recordOutOfRunSpend).toHaveBeenCalledTimes(2)
    const bySource = Object.fromEntries(
      recordOutOfRunSpend.mock.calls.map(c => {
        const i = c[0] as { source: string; userId?: string }
        return [i.source, i.userId]
      }),
    )
    expect(bySource).toEqual({ proposer: 'user-42', refiner: 'user-42' })
  })

  it('passes userId undefined for a backfill/legacy row (no user)', async () => {
    const outcome = await candidateProposerTransport.dispatch(row())
    expect(outcome).toEqual({ kind: 'sent' })

    // Absent on every pass, not a stray value — S4 maps this to `system`.
    expect(recordOutOfRunSpend).toHaveBeenCalledTimes(2)
    for (const c of recordOutOfRunSpend.mock.calls) {
      expect((c[0] as { userId?: string }).userId).toBeUndefined()
    }
    // And the grading row carries no user either, so the auditor's spend
    // buckets under `system` too rather than picking up a stray id.
    const enqueued = enqueueCandidateGrading.mock.calls[0]?.[0] as { triggeredByUserId?: string }
    expect(enqueued.triggeredByUserId).toBeUndefined()
  })

  it('carries the triggering user onto the grading row', async () => {
    // The hop that would otherwise lose the auditor's attribution
    // silently: the grading job bills in a different tick and can only
    // know the user from this row.
    await candidateProposerTransport.dispatch(row('user-42'))

    expect(enqueueCandidateGrading).toHaveBeenCalledTimes(1)
    const enqueued = enqueueCandidateGrading.mock.calls[0]?.[0] as {
      triggeredByUserId?: string
      proposalId: string
      payload: { candidateIds: string[]; proposerModel: string; refinerModel: string }
    }
    expect(enqueued.triggeredByUserId).toBe('user-42')
    // `proposalId` is the PROPOSING row's id, not a fresh one — it is the
    // key every score row pairs on, so a regenerated value would break
    // every report that joins them.
    // One grading job per round: the job id plus the round's first part.
    expect(enqueued.proposalId).toBe('outbox-1:0')
    // The ids the upsert returned ride along; they are authoritative only
    // at that moment and re-deriving them later can mis-pair.
    expect(enqueued.payload.candidateIds).toEqual(['cand-1'])
    expect(enqueued.payload.proposerModel).toBe('model-proposer')
    expect(enqueued.payload.refinerModel).toBe('model-refiner')
  })
})

describe('the spend of each step, through the real trackers and accounting helpers', () => {
  const MODEL = 'anthropic:claude-haiku-4-5'
  const PRICE = [{ namePattern: MODEL, provider: null, inputCentsPer1M: 100, outputCentsPer1M: 500, effectiveFrom: new Date(0) }] as never
  /** One call worth exactly 100¢ at that price. */
  const call = (agent: string) => ({
    usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    agent, modelSpec: MODEL,
  })
  type Sink = { record: (e: unknown) => void }
  /** Each accounting call as source, user and its cents at that price. */
  const accounted = () => recordOutOfRunSpend.mock.calls.map(c => {
    const i = c[0] as { source: string; userId?: string; tokenTracker: { summarize(p: unknown): { totalCostCents: number } } }
    return { source: i.source, userId: i.userId, cents: i.tokenTracker.summarize(PRICE).totalCostCents }
  }).filter(a => a.cents > 0)
  const graded = { output: { candidates: [{ name: 'c1', description: 'd', intent: 'happy-path', tags: [] }], backgroundContext: 'ctx' }, modelId: 'model-proposer', refinerModelId: 'model-refiner', proposerVersion: 'v-test', grading: { kept: [{ name: 'c1', description: 'd', intent: 'happy-path', tags: [] }], refinedSourceOrdinals: [0], removedBeforeSave: [] } }

  beforeEach(() => {
    recordOutOfRunSpend.mockClear()
    enqueueCandidateGrading.mockClear()
    dedupeProposalBatch.mockClear()
  })

  it('accounts what the proposer spent before it threw, once', async () => {
    vi.mocked(proposeCandidates).mockImplementationOnce((async (input: { usageSink: Sink }) => {
      input.usageSink.record(call('proposer'))
      throw new Error('cut off')
    }) as never)
    await candidateProposerTransport.dispatch(row('user-42'))
    expect(accounted()).toEqual([{ source: 'proposer', userId: 'user-42', cents: 100 }])
  })

  it("hands the accounting a read's given-up call, so its late charge is looked up", async () => {
    vi.mocked(proposeCandidates).mockImplementationOnce((async (input: { usageSink: { recordAbandoned: (e: unknown) => void } }) => {
      input.usageSink.recordAbandoned({ callIds: ['call-cut'], agent: 'proposer', modelSpec: MODEL, startedAt: new Date(), abandonedAt: new Date() })
      throw new Error('time limit')
    }) as never)
    await candidateProposerTransport.dispatch(row('user-42'))
    const proposer = recordOutOfRunSpend.mock.calls.map(c => c[0] as { source: string; tokenTracker: { getAbandonedCalls(): Array<{ callId: string }> } }).find(i => i.source === 'proposer')!
    expect(proposer.tokenTracker.getAbandonedCalls().map(c => c.callId)).toEqual(['call-cut'])
  })

  it('includes the embeds in the proposer spend once, and leaves them out of the pass usage graded later', async () => {
    vi.mocked(proposeCandidates).mockImplementationOnce((async (input: { usageSink: Sink; refinerUsageSink: Sink }) => {
      input.usageSink.record(call('proposer'))
      input.refinerUsageSink.record(call('refiner'))
      return graded as never
    }) as never)
    vi.mocked(tryEmbedCandidate).mockImplementationOnce((async (_i: unknown, _l: unknown, opts?: { usageSink?: Sink }) => {
      opts!.usageSink!.record(call('embed'))
      return undefined as never
    }) as never)
    await candidateProposerTransport.dispatch(row('user-42'))
    expect(accounted().sort((a, b) => a.source.localeCompare(b.source))).toEqual([
      { source: 'proposer', userId: 'user-42', cents: 200 },
      { source: 'refiner', userId: 'user-42', cents: 100 },
    ])
    const passUsage = (enqueueCandidateGrading.mock.calls[0]![0] as { payload: { passUsage: { proposer: { tokens?: { totalTokens: number } } } } }).payload.passUsage
    expect(passUsage.proposer.tokens?.totalTokens).toBe(1_000_000)
  })

  it("accounts the duplicate check's spend when it throws, returns zero counters, or the save after it fails", async () => {
    const spendThen = (end: 'throw' | 'zero') => async (input: { candidates: unknown[]; usageSink: Sink }) => {
      input.usageSink.record(call('dedupJudge'))
      if (end === 'throw') throw new Error('judge down')
      return { survivors: input.candidates, survivingIndices: input.candidates.map((_, i) => i), counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 }, sourceCheck: { seenIds: [], missingIds: [] } }
    }
    for (const setup of [
      () => dedupeProposalBatch.mockImplementationOnce(spendThen('throw') as never),
      () => dedupeProposalBatch.mockImplementationOnce(spendThen('zero') as never),
      () => {
        dedupeProposalBatch.mockImplementationOnce(spendThen('zero') as never)
        vi.mocked(markSeenInSource).mockRejectedValueOnce(new Error('save failed'))
      },
    ]) {
      recordOutOfRunSpend.mockClear()
      setup()
      await candidateProposerTransport.dispatch(row('user-42'))
      expect(accounted()).toEqual([{ source: 'dedupJudge', userId: 'user-42', cents: 100 }])
    }
  })
})
