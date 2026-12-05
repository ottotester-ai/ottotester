/**
 * What a document shows when its read fails.
 *
 * A read gets two tries. When the first fails and the second is coming,
 * the document shows `retrying`, with when and why. When no more tries
 * are coming (the second failed, or the failure is one a retry can't
 * fix), it shows `failed` with how many tries were made. Every failure
 * saves a kind the screen words.
 *
 * Also pins the failure boundary: an error thrown before the model call
 * (here, the model lookup) used to reach the dispatcher, which settled
 * the job without touching the document, so it stayed at "extracting".
 *
 * And a refusal from the AI account is saved by its reason, so the row can
 * say "confirm your email" rather than "reading failed" or "out of
 * credits". A refusal from the model call ends the read at once; one from
 * the pre-check keeps retrying, so a reset or a top-up recovers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { APICallError, NoObjectGeneratedError, RetryError } from 'ai'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

const hoisted = vi.hoisted(() => ({
  proposeCandidates: vi.fn(),
  setReferenceDocExtractionStatus: vi.fn(async () => {}),
  allowedModelsForWorkspace: vi.fn(async () => undefined as unknown),
  requireCredits: vi.fn(async () => {}),
}))

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: vi.fn(async () => 'org-1'),
}))
vi.mock('../proposeCandidates.js', () => ({
  proposeCandidates: hoisted.proposeCandidates,
  planDocumentParts: () => ({ titles: [], titleByCandidate: [] }),
  PartAssignmentError: class PartAssignmentError extends Error {},
}))
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({
    requireCredits: hoisted.requireCredits,
    allowedModelsForWorkspace: hoisted.allowedModelsForWorkspace,
  }),
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({ canSignNotes: vi.fn(async () => false) }))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: vi.fn(async () => ({
    workspaceId: 'ws-1',
    doc: { filename: 'spec.pdf', text: 'some extracted text', contentHash: 'h', partsContentHash: 'h', parts: [{ id: 'p1', title: 'Part one', quote: 'some' }] },
  })),
  saveReferenceDocReadProgress: vi.fn(async () => {}),
  clearReferenceDocReadProgress: vi.fn(async () => {}),
  checkReferenceDocText: vi.fn(async () => 'current'),
  setReferenceDocExtractionStatus: hoisted.setReferenceDocExtractionStatus,
  markReferenceDocExtracted: vi.fn(async () => {}),
}))
vi.mock('../proposalScoring.js', () => ({
  accountProposalTrackers: vi.fn(async () => {}),
  accountDedupTracker: vi.fn(async () => {}),
  computePassUsage: vi.fn(async () => ({})),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: vi.fn(async () => ({ candidateIds: [] })),
  tryEmbedCandidate: vi.fn(async () => undefined),
}))
vi.mock('@server/domain/candidateTests/candidateProposalOutboxRepository.js', () => ({
  CANDIDATE_PROPOSER_TRANSPORT_NAME: 'candidate-proposer',
  CANDIDATE_PROPOSER_MAX_ATTEMPTS: 2,
  CANDIDATE_PROPOSER_RETRY_SECONDS: [120],
}))

const { candidateProposerTransport } = await import('../transport.js')
const { ModelSpendingRefusedError } = await import('@server/infrastructure/llm/index.js')
const { spendingRefusal } = await import('@server/application/entitlement/refusal.js')

/** A row on its first try (`attempts: 0`) or its second (`attempts: 1`). */
function row(attempts: number): CandidateProposalOutboxRow {
  return {
    _id: 'outbox-1', transport: 'candidate-proposer', workspaceId: 'ws-1',
    applicationId: 'app-1', referenceDocId: 'doc-1',
    payload: {}, status: 'inFlight', attempts, createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

const noResponse = () => new NoObjectGeneratedError({
  message: 'No object generated: the model did not return a response.',
  response: { id: 'r', timestamp: new Date(), modelId: 'm' },
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  finishReason: 'stop',
} as ConstructorParameters<typeof NoObjectGeneratedError>[0])

const providerError = (statusCode: number) => new APICallError({
  message: `provider answered ${statusCode}`, url: 'http://provider.test', requestBodyValues: {}, statusCode,
})

/** The last status the read wrote, with its options. */
function lastStatus(): [string, Record<string, unknown>] {
  const calls = hoisted.setReferenceDocExtractionStatus.mock.calls as unknown as Array<[string, string, string, Record<string, unknown>?]>
  const last = calls[calls.length - 1]!
  return [last[2], last[3] ?? {}]
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.allowedModelsForWorkspace.mockResolvedValue(undefined)
  hoisted.requireCredits.mockResolvedValue(undefined)
})

describe('a failed read', () => {
  it('shows retrying, with when and why, when the first try fails and a second is coming', async () => {
    hoisted.proposeCandidates.mockRejectedValue(noResponse())
    const before = Date.now()
    const out = await candidateProposerTransport.dispatch(row(0))
    expect(out.kind).toBe('failed')
    const [status, opts] = lastStatus()
    expect(status).toBe('retrying')
    expect(opts.failureKind).toBe('no-response')
    const retryAt = (opts.retryAt as Date).getTime()
    expect(retryAt).toBeGreaterThanOrEqual(before + 120_000)
    expect(retryAt).toBeLessThan(Date.now() + 121_000)
  })

  it('shows failed after the second try, with the number of tries', async () => {
    hoisted.proposeCandidates.mockRejectedValue(noResponse())
    await candidateProposerTransport.dispatch(row(1))
    expect(lastStatus()).toEqual(['failed', expect.objectContaining({ failureKind: 'no-response', tries: 2 })])
  })

  it('shows failed at once for a failure a retry cannot fix', async () => {
    hoisted.proposeCandidates.mockRejectedValue(providerError(401))
    const out = await candidateProposerTransport.dispatch(row(0))
    expect(out.kind).toBe('dead')
    expect(lastStatus()).toEqual(['failed', expect.objectContaining({ tries: 1 })])
  })

  it('says the provider is busy on a rate limit', async () => {
    hoisted.proposeCandidates.mockRejectedValue(providerError(429))
    await candidateProposerTransport.dispatch(row(0))
    expect(lastStatus()).toEqual(['retrying', expect.objectContaining({ failureKind: 'busy' })])
  })

  it('says the provider is busy when the model layer gave up retrying a rate limit', async () => {
    hoisted.proposeCandidates.mockRejectedValue(new RetryError({
      message: 'Failed after 3 attempts.', reason: 'maxRetriesExceeded',
      errors: [providerError(429), providerError(429), providerError(429)],
    }))
    await candidateProposerTransport.dispatch(row(0))
    expect(lastStatus()).toEqual(['retrying', expect.objectContaining({ failureKind: 'busy' })])
  })

  it('does not stay at extracting when the read fails before the model call', async () => {
    hoisted.allowedModelsForWorkspace.mockRejectedValue(new Error('settings store unreachable'))
    const out = await candidateProposerTransport.dispatch(row(0))
    expect(out.kind).toBe('failed')
    expect(hoisted.proposeCandidates).not.toHaveBeenCalled()
    expect(lastStatus()).toEqual(['retrying', expect.objectContaining({ failureKind: 'other' })])
  })
})

describe('the spend of a read that fails', () => {
  it('is accounted once, with what the model call recorded before it threw', async () => {
    const { accountProposalTrackers } = await import('../proposalScoring.js')
    hoisted.proposeCandidates.mockImplementation(async (input: { usageSink: { record: (e: unknown) => void } }) => {
      input.usageSink.record({ usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100 }, agent: 'proposer', modelSpec: 'anthropic:claude-haiku-4-5' })
      throw providerError(500)
    })
    await candidateProposerTransport.dispatch(row(0))
    const calls = vi.mocked(accountProposalTrackers).mock.calls
    expect(calls).toHaveLength(1)
    const proposer = (calls[0]![0] as { proposer: { getCalls(): Array<{ tool?: string }> } }).proposer
    expect(proposer.getCalls().map(c => c.tool)).toEqual(['proposer'])
  })
})

describe('a read the AI account refused to pay for', () => {
  it.each([
    ['unverified', 'unverified'],
    ['unpaid', 'unpaid'],
    ['daily_limit', 'spending-limit'],
    ['monthly_limit', 'spending-limit'],
    ['no_balance', 'out-of-credits'],
    ['a_reason_added_later', 'account-refused'],
    [undefined, 'account-refused'],
  ])('ends at once and names reason %s as %s', async (reason, kind) => {
    hoisted.proposeCandidates.mockRejectedValue(
      new ModelSpendingRefusedError('Verify an email address on the account before it can spend.', reason),
    )
    const out = await candidateProposerTransport.dispatch(row(0))
    expect(out.kind).toBe('dead')
    expect(lastStatus()).toEqual(['failed', expect.objectContaining({ failureKind: kind, tries: 1 })])
  })

  it("ends the same way when the refusal reaches the job's own catch", async () => {
    hoisted.allowedModelsForWorkspace.mockRejectedValue(
      new ModelSpendingRefusedError('Verify an email address on the account before it can spend.', 'unverified'),
    )
    const out = await candidateProposerTransport.dispatch(row(0))
    expect(out.kind).toBe('dead')
    expect(lastStatus()).toEqual(['failed', expect.objectContaining({ failureKind: 'unverified', tries: 1 })])
  })

  it('keeps retrying a refusal from the pre-check, and names its reason', async () => {
    hoisted.requireCredits.mockRejectedValue(spendingRefusal('unverified'))
    const out = await candidateProposerTransport.dispatch(row(0))
    expect(out.kind).toBe('failed')
    expect(hoisted.proposeCandidates).not.toHaveBeenCalled()
    expect(lastStatus()).toEqual(['retrying', expect.objectContaining({ failureKind: 'unverified' })])
  })

  it('names a pre-check refusal by reason, not always as out of credits', async () => {
    hoisted.requireCredits.mockRejectedValue(spendingRefusal('daily_limit'))
    await candidateProposerTransport.dispatch(row(1))
    expect(lastStatus()).toEqual(['failed', expect.objectContaining({ failureKind: 'spending-limit', tries: 2 })])
  })
})
