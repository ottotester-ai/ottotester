/**
 * A proposal never charges us for a customer's work.
 *
 * The transport resolves the organization best-effort and carries on when the
 * lookup fails. That was right while the value only decided ADMISSION: a
 * database hiccup should not refuse somebody's proposal. Since the note names
 * the organization, the same value decides WHO PAYS, and an unresolved one on
 * a signing deployment means the call falls back to this install's own
 * credential. The customer's proposal is then billed to us, silently, with
 * nothing failing anywhere.
 *
 * So the rule this file pins: on a deployment that signs, no organization is a
 * retryable failure. On every install that does not sign, nothing changes at
 * all, and that half matters more, because it is every install we do not run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

const getOrgIdForWorkspace = vi.fn(async (_ws: string) => 'org-1' as string | null)
const proposeCandidates = vi.fn(async (_input: unknown) => ({
  output: { candidates: [], backgroundContext: 'ctx' },
  modelId: 'model-proposer',
  refinerModelId: 'model-refiner',
  proposerVersion: 'v-test',
}))
const setReferenceDocExtractionStatus = vi.fn(async () => {})

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getOrgIdForWorkspace }))
vi.mock('../proposeCandidates.js', () => ({
  proposeCandidates,
  planDocumentParts: () => ({ titles: [], titleByCandidate: [] }),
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
  saveReferenceDocParts: vi.fn(async () => ({ kind: 'saved', parts: [] })),
}))
vi.mock('@server/application/spend/recordOutOfRunSpend.js', () => ({
  recordOutOfRunSpend: vi.fn(async () => ({ accounted: false })),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: vi.fn(async () => ({ candidateIds: [] })),
  tryEmbedCandidate: vi.fn(async () => undefined),
  listActiveVectorsForApp: vi.fn(async () => []),
  // The source check for kept in-use suggestions (none pending here).
  listPendingInSource: vi.fn(async () => []),
  markSeenInSource: vi.fn(async () => {}),
  settleSourceCheck: vi.fn(async () => {}),
  listReferencedPartIds: vi.fn(async () => new Set<string>()),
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
const { forgetSigningKeys } = await import('@server/infrastructure/auth/deploymentNote.js')
const { exportJWK, generateKeyPair } = await import('jose')

const CALL_KEY = 'CALL_NOTE_SIGNING_KEY'

async function signingKey() {
  const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  const jwk = {
    ...(await exportJWK(privateKey)),
    kid: 'k-call',
    otto_deployment: 'ottotester-prod',
  }
  return Buffer.from(JSON.stringify(jwk), 'utf8').toString('base64')
}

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

let savedKey: string | undefined

beforeEach(() => {
  savedKey = process.env[CALL_KEY]
  delete process.env[CALL_KEY]
  vi.clearAllMocks()
  getOrgIdForWorkspace.mockResolvedValue('org-1')
  forgetSigningKeys()
})

afterEach(() => {
  if (savedKey === undefined) delete process.env[CALL_KEY]
  else process.env[CALL_KEY] = savedKey
  forgetSigningKeys()
})

describe('an install that does not sign', () => {
  it('still proposes when the organization lookup throws', async () => {
    // The original fail-open, unchanged. A database hiccup must not refuse
    // somebody's proposal on a box where nothing is being billed to us.
    getOrgIdForWorkspace.mockRejectedValue(new Error('mongo hiccup'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(proposeCandidates).toHaveBeenCalledTimes(1)
  })

  it('still proposes for a workspace that genuinely has no organization', async () => {
    // Development and self-hosted installs. There is no organization to find
    // and none is needed.
    getOrgIdForWorkspace.mockResolvedValue(null)

    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(proposeCandidates).toHaveBeenCalledTimes(1)
  })
})

describe('a deployment that signs', () => {
  beforeEach(async () => {
    process.env[CALL_KEY] = await signingKey()
    forgetSigningKeys()
  })

  it('refuses rather than billing itself when the lookup throws', async () => {
    // The defect this file exists for. Before the guard, this proposal ran
    // and its model spend landed on our own credential instead of the
    // customer's account.
    getOrgIdForWorkspace.mockRejectedValue(new Error('mongo hiccup'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const outcome = await candidateProposerTransport.dispatch(row())

    expect(outcome.kind).toBe('failed')
    expect(proposeCandidates).not.toHaveBeenCalled()
  })

  it('refuses retryably, so the document is not dropped', async () => {
    // `failed` rather than `dead`: a lookup that hiccups usually succeeds on
    // the next pass, and the dispatcher's backoff is the right answer. Dead
    // would throw the customer's document away over a transient error.
    getOrgIdForWorkspace.mockRejectedValue(new Error('mongo hiccup'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const outcome = await candidateProposerTransport.dispatch(row())
    expect(outcome.kind).not.toBe('dead')
  })

  it('says something a person can act on, naming no internals', async () => {
    getOrgIdForWorkspace.mockRejectedValue(new Error('mongo hiccup'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const outcome = await candidateProposerTransport.dispatch(row())
    const reason = outcome.kind === 'failed' ? outcome.reason : ''

    expect(reason).toMatch(/retried/i)
    for (const leak of ['orgId', 'mongo', 'null', 'undefined', 'signing', 'note']) {
      expect(reason.toLowerCase()).not.toContain(leak.toLowerCase())
    }
  })

  it('proposes normally once the organization resolves', async () => {
    // The guard must not stand in the way of the ordinary path, and the
    // organization has to actually reach the proposer rather than merely
    // being checked here.
    getOrgIdForWorkspace.mockResolvedValue('org-1')

    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(proposeCandidates).toHaveBeenCalledTimes(1)
    expect(proposeCandidates.mock.calls[0]![0]).toMatchObject({ billing: { orgId: 'org-1' } })
  })
})
