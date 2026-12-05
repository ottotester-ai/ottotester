/**
 * A proposal the provider refuses outright is not retried.
 *
 * The reference-document transport used to treat every model error as
 * temporary. A request the provider refuses (OpenAI rejecting the proposer's
 * schema with a 400, a bad key, an unknown model) comes back identical on
 * every attempt, so retrying it only used up the row's attempts and delayed
 * the failure the user was going to see anyway. Rate limits and server
 * errors are still retried, and so is any error that never reached a
 * provider.
 *
 * The imported-issue transport applies the same rule; its own test file
 * pins that side.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { APICallError } from 'ai'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

const proposeCandidates = vi.fn()
const setReferenceDocExtractionStatus = vi.fn(async () => {})
const upsertProposedCandidates = vi.fn(async () => ({ candidateIds: [] }))

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: vi.fn(async () => 'org-1'),
}))
vi.mock('../proposeCandidates.js', () => ({
  proposeCandidates,
  planDocumentParts: () => ({ titles: [], titleByCandidate: [] }),
  PartAssignmentError: class PartAssignmentError extends Error {},
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: vi.fn(async () => ({
    workspaceId: 'ws-1',
    doc: { filename: 'spec.pdf', text: 'some extracted text', contentHash: 'h', partsContentHash: 'h', parts: [{ id: 'p1', title: 'Part one', quote: 'some' }] },
  })),
  saveReferenceDocReadProgress: vi.fn(async () => {}),
  clearReferenceDocReadProgress: vi.fn(async () => {}),
  checkReferenceDocText: vi.fn(async () => 'current'),
  setReferenceDocExtractionStatus,
  markReferenceDocExtracted: vi.fn(async () => {}),
}))
vi.mock('@server/application/spend/recordOutOfRunSpend.js', () => ({
  recordOutOfRunSpend: vi.fn(async () => ({ accounted: false })),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates,
  tryEmbedCandidate: vi.fn(async () => undefined),
  listActiveVectorsForApp: vi.fn(async () => []),
}))
vi.mock('@server/domain/candidateTests/candidateGradingOutboxRepository.js', () => ({
  CANDIDATE_GRADING_TRANSPORT_NAME: 'candidate-grading',
  enqueueCandidateGrading: vi.fn(async () => ({})),
  hasPendingForProposal: vi.fn(async () => false),
}))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ listModelPricing: async () => [] }),
}))
vi.mock('@server/domain/candidateTests/candidateProposalOutboxRepository.js', () => ({
  CANDIDATE_PROPOSER_TRANSPORT_NAME: 'candidate-proposer',
  CANDIDATE_PROPOSER_MAX_ATTEMPTS: 2,
  CANDIDATE_PROPOSER_RETRY_SECONDS: [120],
}))

const { candidateProposerTransport } = await import('../transport.js')

function row(): CandidateProposalOutboxRow {
  return {
    _id: 'outbox-1',
    transport: 'candidate-proposer',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    referenceDocId: 'doc-1',
    payload: {},
    status: 'inFlight',
    attempts: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

/** The error the AI SDK throws when a provider answers with this status. */
function providerError(statusCode: number): APICallError {
  return new APICallError({
    message: `provider answered ${statusCode}`,
    url: 'http://provider.test/chat/completions',
    requestBodyValues: {},
    statusCode,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('a proposal whose model call fails', () => {
  it('is terminal (dead) on the first attempt when the provider refuses the request', async () => {
    proposeCandidates.mockRejectedValue(providerError(400))
    const outcome = await candidateProposerTransport.dispatch(row())
    expect(outcome.kind).toBe('dead')
    expect(upsertProposedCandidates).not.toHaveBeenCalled()
  })

  it('still marks the document failed, so the user sees why', async () => {
    proposeCandidates.mockRejectedValue(providerError(400))
    await candidateProposerTransport.dispatch(row())
    // A refusal the provider will repeat ends the read at once, as failed.
    expect(setReferenceDocExtractionStatus).toHaveBeenCalledWith(
      'app-1', 'doc-1', 'failed', expect.objectContaining({ failureReason: 'provider answered 400', failureKind: 'other' }),
    )
  })

  it('is terminal on a rejected key or an unknown model too', async () => {
    for (const status of [401, 403, 404]) {
      proposeCandidates.mockRejectedValueOnce(providerError(status))
      expect((await candidateProposerTransport.dispatch(row())).kind, `status ${status}`).toBe('dead')
    }
  })

  it('stays retryable (failed) on a rate limit or a server error', async () => {
    for (const status of [429, 500, 503]) {
      proposeCandidates.mockRejectedValueOnce(providerError(status))
      expect((await candidateProposerTransport.dispatch(row())).kind, `status ${status}`).toBe('failed')
    }
  })

  it('stays retryable (failed) on an error that never reached a provider', async () => {
    proposeCandidates.mockRejectedValue(new Error('fetch failed'))
    expect((await candidateProposerTransport.dispatch(row())).kind).toBe('failed')
  })
})
