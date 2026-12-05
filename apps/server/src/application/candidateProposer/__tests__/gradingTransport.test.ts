/**
 * The grading job.
 *
 * Grading moved out of the proposal so the user stops waiting on a
 * spinner for tests that are already written. Moving it created three
 * ways for it to go wrong quietly, and this file pins all three.
 *
 * **It must read only its row.** The proposal's upsert dedupes by content
 * fingerprint, so re-reading the written candidates could return a
 * different set and pair every score to the wrong ordinal; re-reading the
 * source text would grade against whatever a refresh replaced. Note what
 * is NOT mocked below: no application repository, no candidate
 * repository. If the job ever reaches for one, these tests fail on an
 * unresolved import rather than passing quietly.
 *
 * **It must carry identity through.** `proposalId` is the key the score
 * rows pair on, and the user id decides whether the auditor's spend
 * attributes to a person or to `system`. Both arrive only on the row.
 *
 * **Settling must match what was spent.** A grade that produced nothing
 * still made model calls, so it bills and settles rather than retrying
 * into the same result; a grade that never ran must not bill.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CandidateGradingOutboxRow } from '@server/db/models/CandidateGradingOutbox.js'
import { PlanError } from '@server/application/entitlement/refusal.js'

const scoreCandidatePasses = vi.fn(async (_input: unknown) => ({
  records: [{ candidateOrdinal: 0, pass: 'proposer' }],
  refinedSourceOrdinals: [0],
}) as unknown)
const persistCandidateScores = vi.fn(async (_input: unknown) => {})
const accountGradingTracker = vi.fn(async (_input: unknown) => {})
const requireCredits = vi.fn(async (_orgId: string) => {})
const allowedModelsForWorkspace = vi.fn(async (_ws: string) => ({}))
const getOrgIdForWorkspace = vi.fn(async (_ws: string) => 'org-1' as string | null)

vi.mock('../proposalScoring.js', () => ({
  scoreCandidatePasses,
  persistCandidateScores,
  accountGradingTracker,
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getOrgIdForWorkspace }))
// Whether this server signs notes, which decides what a missing organization
// means. Off by default, like every install we do not run.
const canSignNotes = vi.fn(async (_purpose: string) => false)
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({ canSignNotes }))
// The transport asks the entitlement port for credits + per-agent models.
// `PlanError` (imported above from the port's refusal module) stays real.
vi.mock('@server/application/entitlement/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/application/entitlement/index.js')
  >('@server/application/entitlement/index.js')
  return { ...actual, entitlement: () => ({ requireCredits, allowedModelsForWorkspace }) }
})
// Only the transport-name const is consumed, so stub it rather than drag
// in the Mongoose model chain.
vi.mock('@server/domain/candidateTests/candidateGradingOutboxRepository.js', () => ({
  CANDIDATE_GRADING_TRANSPORT_NAME: 'candidate-grading',
}))

const collectProposalRecords = vi.fn(async (_graded: unknown) => ({ queued: 0, skipped: {} }))
vi.mock('@server/application/telemetry/collect.js', () => ({ collectProposalRecords }))

const { candidateGradingTransport } = await import('../gradingTransport.js')
const { CANDIDATE_NOT_SAVED_BY, REMOVED_BEFORE_SAVE_BY } = await import('@server/db/biModels/CandidateScore.js')

const CANDIDATE = { name: 'c1', description: 'd', intent: 'happy-path', tags: [] }

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    filename: 'spec.pdf',
    extractedText: 'the source text',
    kept: [CANDIDATE],
    refined: [CANDIDATE],
    refinedSourceOrdinals: [0],
    candidateIds: ['cand-1'],
    proposerModel: 'model-proposer',
    refinerModel: 'model-refiner',
    passUsage: { proposer: { costCents: 2 }, refiner: { costCents: 1 } },
    ...over,
  }
}

function row(over: Partial<CandidateGradingOutboxRow> = {}): CandidateGradingOutboxRow {
  return {
    _id: 'grading-1',
    transport: 'candidate-grading',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    proposalId: 'proposal-9',
    payload: payload(),
    status: 'inFlight',
    attempts: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  } as unknown as CandidateGradingOutboxRow
}

beforeEach(() => {
  vi.clearAllMocks()
  getOrgIdForWorkspace.mockResolvedValue('org-1')
  canSignNotes.mockResolvedValue(false)
  requireCredits.mockResolvedValue(undefined)
  allowedModelsForWorkspace.mockResolvedValue({})
  scoreCandidatePasses.mockResolvedValue({
    records: [{ candidateOrdinal: 0, pass: 'proposer' }],
    refinedSourceOrdinals: [0],
  })
})

describe('what it grades', () => {
  it('grades from the row and writes the scores', async () => {
    const outcome = await candidateGradingTransport.dispatch(row())
    expect(outcome).toEqual({ kind: 'sent' })

    const graded = scoreCandidatePasses.mock.calls[0]?.[0] as Record<string, unknown>
    // Straight from the payload, not looked up. The text especially: a
    // refresh of the source between proposing and grading must not change
    // what gets graded.
    expect(graded.extractedText).toBe('the source text')
    expect(graded.kept).toEqual([CANDIDATE])
    expect(graded.proposerModel).toBe('model-proposer')
    expect(graded.refinerModel).toBe('model-refiner')
    // The proposing row's id, carried. Regenerating it here would orphan
    // every score row from the proposal it belongs to.
    expect(graded.proposalId).toBe('proposal-9')
    expect(graded.scope).toEqual({ workspaceId: 'ws-1', applicationId: 'app-1' })
    // The judge's calls are charged to the proposal's organization.
    expect(graded.billing).toEqual({ orgId: 'org-1' })
  })

  it('credits no model with the second pass when no refiner read the tests', async () => {
    const toldTo = async (over: Record<string, unknown>) => {
      scoreCandidatePasses.mockClear()
      collectProposalRecords.mockClear()
      await candidateGradingTransport.dispatch(row({ payload: payload(over) as CandidateGradingOutboxRow['payload'] }))
      return [scoreCandidatePasses.mock.calls[0]?.[0], collectProposalRecords.mock.calls[0]?.[0]]
    }
    for (const told of await toldTo({ refinerUsed: false })) {
      expect(told).toHaveProperty('proposerModel', 'model-proposer')
      expect(told).not.toHaveProperty('refinerModel')
    }
    for (const told of await toldTo({ refinerUsed: true })) expect(told).toHaveProperty('refinerModel', 'model-refiner')
    // Queued before this was carried: graded as it was then.
    for (const told of await toldTo({})) expect(told).toHaveProperty('refinerModel', 'model-refiner')
  })

  it('stamps the ids and pass costs the proposal captured', async () => {
    await candidateGradingTransport.dispatch(row())

    const written = persistCandidateScores.mock.calls[0]?.[0] as Record<string, unknown>
    // `candidateIds` was authoritative only at the upsert, and `passUsage`
    // came from token trackers this job never sees. Both can only arrive
    // on the row; dropping either writes scores that silently carry no
    // candidate link or no cost.
    expect(written.candidateIds).toEqual(['cand-1'])
    expect(written.passUsage).toEqual({
      proposer: { costCents: 2 },
      refiner: { costCents: 1 },
    })
  })

  it('hands on what the proposal removed, so each unsaved test gets its step', async () => {
    const removedBeforeSave = [{ ordinal: 1, by: 'refiner', reason: 'needs the file system' }]
    await candidateGradingTransport.dispatch(row({
      payload: payload({
        kept: [CANDIDATE, CANDIDATE],
        refinerKeptOrdinals: [0],
        removedBeforeSave,
      }) as CandidateGradingOutboxRow['payload'],
    }))

    const written = persistCandidateScores.mock.calls[0]?.[0] as Record<string, unknown>
    expect(written.notSaved).toEqual({ removedBeforeSave, refinerKeptOrdinals: [0] })
  })

  it.each([
    ['some', { refined: [CANDIDATE], refinedSourceOrdinals: [0], candidateIds: ['cand-1'] }],
    ['all', { refined: [], refinedSourceOrdinals: [], candidateIds: [] }],
  ])('grades a round whose save left out %s of its tests because their part was cleared', async (_label, saved) => {
    // The shape the proposal transport queues: fewer saved tests than
    // kept ones, each left-out test listed with its step.
    const removedBeforeSave = [{ ordinal: 1, by: 'partExcluded' }, { ordinal: 2, by: 'partExcluded' }]
    const outcome = await candidateGradingTransport.dispatch(row({
      payload: payload({
        kept: [CANDIDATE, CANDIDATE, CANDIDATE],
        refinerKeptOrdinals: [0, 1, 2],
        removedBeforeSave,
        ...saved,
      }) as CandidateGradingOutboxRow['payload'],
    }))
    expect(outcome).toEqual({ kind: 'sent' })
    const written = persistCandidateScores.mock.calls[0]?.[0] as Record<string, unknown>
    expect(written.candidateIds).toEqual(saved.candidateIds)
    expect(written.notSaved).toEqual({ removedBeforeSave, refinerKeptOrdinals: [0, 1, 2] })
  })

  it('hands on no reasons for a grade queued before they were carried', async () => {
    await candidateGradingTransport.dispatch(row())
    const written = persistCandidateScores.mock.calls[0]?.[0] as Record<string, unknown>
    expect(written).not.toHaveProperty('notSaved')
  })
})

describe('what it bills', () => {
  it('bills the auditor under the row user', async () => {
    await candidateGradingTransport.dispatch(row({ triggeredByUserId: 'user-42' }))

    const billed = accountGradingTracker.mock.calls[0]?.[0] as Record<string, unknown>
    expect(billed.orgId).toBe('org-1')
    expect(billed.userId).toBe('user-42')
  })

  it('omits the user rather than inventing one', async () => {
    await candidateGradingTransport.dispatch(row())
    const billed = accountGradingTracker.mock.calls[0]?.[0] as { userId?: string }
    expect(billed.userId).toBeUndefined()
  })

  it('bills even when the judge returned no scores', async () => {
    // The model calls happened and cost money whether or not they produced
    // anything usable. Skipping the billing here would quietly under-report
    // real spend.
    scoreCandidatePasses.mockResolvedValue(undefined)

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome).toEqual({ kind: 'sent' })
    expect(accountGradingTracker).toHaveBeenCalledTimes(1)
    // Nothing to write, so nothing is written — but it is NOT a retry.
    // Grading again would spend again for the same likely nothing.
    expect(persistCandidateScores).not.toHaveBeenCalled()
  })
})

describe('how it settles', () => {
  it.each([
    ['nothing to grade', { kept: [] }],
    ['no source text', { extractedText: undefined }],
    ['no model names', { proposerModel: undefined }],
    ['an unknown answer on the refiner', { refinerUsed: 'no' }],
    // The positional contracts. Each of these would otherwise run, spend,
    // and write scores that join to nothing.
    ['fewer ids than survivors', { candidateIds: [] }],
    ['more ids than survivors', { candidateIds: ['a', 'b'] }],
    ['ordinals out of step with the refined set', { refined: [CANDIDATE, CANDIDATE] }],
    ['an ordinal past the end of the graded set', { refinedSourceOrdinals: [7] }],
    ['a non-numeric ordinal', { refinedSourceOrdinals: ['0'] }],
    ['a blank candidate id', { candidateIds: [''] }],
    ['a removal past the end of the graded set', { removedBeforeSave: [{ ordinal: 3, by: 'refiner' }] }],
    ['a removal by an unknown step', { removedBeforeSave: [{ ordinal: 0, by: 'duplicate' }] }],
    ['a removal reason that is not text', { removedBeforeSave: [{ ordinal: 0, by: 'refiner', reason: 7 }] }],
  ])('is terminal on a payload with %s', async (_label, over) => {
    // A row written by an older build, by hand, or by a partial write.
    // Retrying re-reads the same bad row forever, so it has to die rather
    // than back off, and it must die BEFORE spending anything.
    const outcome = await candidateGradingTransport.dispatch(
      row({ payload: payload(over) as CandidateGradingOutboxRow['payload'] }),
    )

    expect(outcome.kind).toBe('dead')
    expect(scoreCandidatePasses).not.toHaveBeenCalled()
    expect(accountGradingTracker).not.toHaveBeenCalled()
    expect(persistCandidateScores).not.toHaveBeenCalled()
  })

  it('accepts a removal by every step the score record knows, except the duplicate check', async () => {
    // The payload check reads its list from the score record's own, so a
    // new reason there is accepted here without a second edit.
    expect([...REMOVED_BEFORE_SAVE_BY]).toEqual(CANDIDATE_NOT_SAVED_BY.filter(by => by !== 'duplicate'))
    for (const by of REMOVED_BEFORE_SAVE_BY) {
      const outcome = await candidateGradingTransport.dispatch(
        row({ payload: payload({ removedBeforeSave: [{ ordinal: 0, by }] }) as CandidateGradingOutboxRow['payload'] }),
      )
      expect(outcome).toEqual({ kind: 'sent' })
    }
  })

  it('retries rather than dies when the org is out of credits', async () => {
    // Credits come back on the monthly reset or a top-up, so a later
    // attempt grades normally. Dying here would lose the scores forever.
    requireCredits.mockRejectedValue(
      new PlanError({ status: 402, code: 'ai_credits_exhausted', message: 'Out of AI credits' }),
    )

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome.kind).toBe('failed')
    expect(scoreCandidatePasses).not.toHaveBeenCalled()
    // Refused before spending, so there is nothing to bill.
    expect(accountGradingTracker).not.toHaveBeenCalled()
  })

  it('retries when the judge call fails', async () => {
    scoreCandidatePasses.mockRejectedValue(new Error('upstream 429'))

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome).toEqual({ kind: 'failed', reason: 'upstream 429' })
    expect(persistCandidateScores).not.toHaveBeenCalled()
  })

  it('grades without an org, and bills nothing', async () => {
    // Dev and self-host have no org. The grade should still run; only the
    // billing is skipped, which `accountGradingTracker` decides itself.
    getOrgIdForWorkspace.mockResolvedValue(null)

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome).toEqual({ kind: 'sent' })
    expect(requireCredits).not.toHaveBeenCalled()
    expect(scoreCandidatePasses).toHaveBeenCalledTimes(1)
    // A server that signs no notes pays every call with its own key, so it
    // says so rather than leaving who pays blank.
    const graded = scoreCandidatePasses.mock.calls[0]?.[0] as Record<string, unknown>
    expect(graded.billing).toEqual({ billsInstall: true })
  })

  it('retries instead of grading without an org on a server that signs notes', async () => {
    // Grading here would charge the server's own account for a customer's
    // proposal. Retryable, as on the proposing side: a lookup that hiccups
    // usually succeeds next pass.
    canSignNotes.mockResolvedValue(true)
    getOrgIdForWorkspace.mockResolvedValue(null)

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome).toMatchObject({ kind: 'failed' })
    expect((outcome as { reason: string }).reason).toMatch(/could not be charged to anyone/)
    expect(scoreCandidatePasses).not.toHaveBeenCalled()
  })

  it('retries instead of grading when the org lookup fails on a server that signs notes', async () => {
    canSignNotes.mockResolvedValue(true)
    getOrgIdForWorkspace.mockRejectedValue(new Error('mongo down'))

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome).toMatchObject({ kind: 'failed' })
    expect(scoreCandidatePasses).not.toHaveBeenCalled()
  })

  it('grades anyway when the org lookup itself fails', async () => {
    // A lookup hiccup must not strand a grade. Failing open matches the
    // proposing side, which takes the same view of the same lookup.
    getOrgIdForWorkspace.mockRejectedValue(new Error('mongo down'))

    const outcome = await candidateGradingTransport.dispatch(row())

    expect(outcome).toEqual({ kind: 'sent' })
    expect(scoreCandidatePasses).toHaveBeenCalledTimes(1)
  })
})
