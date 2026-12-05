/**
 * Candidate-proposer transport: the read's suggestion of what the
 * document counts as reaches `markReferenceDocExtracted`.
 *
 * The output schema (pinned in `proposeCandidates.schema.test.ts`) has
 * already dropped an unknown kind or a malformed reason by the time the
 * transport sees the output. This pins the other half: a read with a
 * suggestion passes it on, and a read without one still saves its test
 * ideas and finishes, passing no suggestion so the repository clears any
 * earlier one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'

const proposer = vi.hoisted(() => ({ proposeCandidates: vi.fn() }))
const upsert = vi.hoisted(() => ({ upsertProposedCandidates: vi.fn() }))
const appRepo = vi.hoisted(() => ({ markReferenceDocExtracted: vi.fn() }))

vi.mock('../proposalDedup.js', () => ({
  dedupeProposalBatch: vi.fn(async ({ candidates }: { candidates: unknown[] }) => ({
    survivors: candidates,
    survivingIndices: candidates.map((_, i) => i),
    sourceCheck: { seenIds: [], missingIds: [] },
    counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
  })),
}))
vi.mock('../gradingEnqueue.js', async importActual => ({
  ...(await importActual<typeof import('../gradingEnqueue.js')>()),
  enqueueGradingForProposal: vi.fn(async () => {}),
}))
vi.mock('../proposalScoring.js', () => ({
  accountProposalTrackers: vi.fn(async () => {}),
  accountDedupTracker: vi.fn(async () => {}),
  computePassUsage: vi.fn(async () => ({ proposer: { costCents: null }, refiner: { costCents: null } })),
}))
// The real output schema stays in, so a test can feed the transport what
// the schema actually makes of a broken model answer. Only the call is
// mocked; the LLM gate and prompt modules are stubbed to keep their
// imports out (same reason as the schema test).
vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: vi.fn(),
  // The organization always resolves here ('org-1'), so who pays is that org.
  billingFor: (orgId: string) => ({ orgId }),
}))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({ resolveAgentConfig: vi.fn() }))
vi.mock('../proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(),
  buildProposerUserPrompt: vi.fn(),
  PROPOSER_VERSION: 'propose-candidates@2',
}))
vi.mock('../proposeCandidates.js', async () => {
  const actual = await vi.importActual<typeof import('../proposeCandidates.js')>('../proposeCandidates.js')
  return {
    ...actual,
    proposeCandidates: (...a: unknown[]) => proposer.proposeCandidates(...a),
  }
})
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: (...a: unknown[]) => upsert.upsertProposedCandidates(...a),
  tryEmbedCandidate: vi.fn(async () => undefined),
  markSeenInSource: vi.fn(async () => {}),
  settleSourceCheck: vi.fn(async () => {}),
  listReferencedPartIds: vi.fn(async () => new Set<string>()),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: vi.fn(async () => ({ workspaceId: 'ws-1', doc: { filename: 'spec.pdf', text: 'text', contentHash: 'h', partsContentHash: 'h', parts: [{ id: 'p1', title: 'Part one', quote: 'some' }] } })),
  saveReferenceDocReadProgress: vi.fn(async () => {}),
  clearReferenceDocReadProgress: vi.fn(async () => {}),
  checkReferenceDocText: vi.fn(async () => 'current'),
  setReferenceDocExtractionStatus: vi.fn(async () => {}),
  markReferenceDocExtracted: (...a: unknown[]) => appRepo.markReferenceDocExtracted(...a),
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
const { ProposerOutputSchema } = await import('../proposeCandidates.js')

function row(): CandidateProposalOutboxRow {
  return {
    _id: 'outbox-1', transport: 'candidate-proposer', workspaceId: 'ws-1',
    applicationId: 'app-1', referenceDocId: 'doc-1',
    payload: {}, status: 'inFlight', attempts: 1, createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

function proposal(extra: Record<string, unknown>) {
  return {
    output: {
      candidates: [{ name: 'c0', description: 'd0', intent: 'happy-path', tags: [] }],
      backgroundContext: '',
      ...extra,
    },
    modelId: 'model-proposer',
    refinerModelId: 'model-refiner',
    proposerVersion: 'v-test',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  appRepo.markReferenceDocExtracted.mockResolvedValue(undefined)
  upsert.upsertProposedCandidates.mockResolvedValue({ inserted: 1, unchangedDuplicates: 0, candidateIds: ['id-c0'] })
})

describe('candidateProposerTransport — the kinds a reference with none of its own suggests', () => {
  it('reads it for every kind, so its negative and edge-case tests are kept', async () => {
    // The mocked reference has no `proposerIntents`. It used to be read
    // for positive tests only, which threw the rest away.
    proposer.proposeCandidates.mockResolvedValue(proposal({}))
    await candidateProposerTransport.dispatch(row())
    const input = proposer.proposeCandidates.mock.calls[0]![0] as { allowedIntents: string[] }
    expect([...input.allowedIntents].sort()).toEqual(['edge-case', 'happy-path', 'negative'])
  })
})

describe('candidateProposerTransport — what the document counts as', () => {
  it('passes the suggestion and its reason on', async () => {
    proposer.proposeCandidates.mockResolvedValue(proposal({
      documentKind: 'requirements',
      documentKindReason: 'it lists acceptance criteria',
    }))
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(appRepo.markReferenceDocExtracted).toHaveBeenCalledWith('app-1', 'doc-1', expect.objectContaining({
      suggestedKind: 'requirements',
      suggestedKindReason: 'it lists acceptance criteria',
    }))
  })

  it('passes a suggestion that came without a reason', async () => {
    proposer.proposeCandidates.mockResolvedValue(proposal({ documentKind: 'defects' }))
    await candidateProposerTransport.dispatch(row())
    const input = appRepo.markReferenceDocExtracted.mock.calls[0]![2] as Record<string, unknown>
    expect(input.suggestedKind).toBe('defects')
    expect('suggestedKindReason' in input).toBe(false)
  })

  it('stores no suggestion when the model sent a valid kind with a malformed reason', async () => {
    // What the real schema makes of the broken answer is what reaches the
    // transport, so this follows the answer all the way to the write.
    const output = ProposerOutputSchema.parse({
      candidates: [{ name: 'c0', description: 'd0', intent: 'happy-path', tags: [] }],
      documentKind: 'requirements',
      documentKindReason: { not: 'a string' },
    })
    proposer.proposeCandidates.mockResolvedValue({ ...proposal({}), output })
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(upsert.upsertProposedCandidates).toHaveBeenCalledTimes(1)
    const input = appRepo.markReferenceDocExtracted.mock.calls[0]![2] as Record<string, unknown>
    expect('suggestedKind' in input).toBe(false)
    expect('suggestedKindReason' in input).toBe(false)
  })

  it('still saves the test ideas and finishes when the read gave no suggestion', async () => {
    proposer.proposeCandidates.mockResolvedValue(proposal({ documentKindReason: 'a reason with no kind' }))
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
    expect(upsert.upsertProposedCandidates).toHaveBeenCalledTimes(1)
    const input = appRepo.markReferenceDocExtracted.mock.calls[0]![2] as Record<string, unknown>
    expect('suggestedKind' in input).toBe(false)
    expect('suggestedKindReason' in input).toBe(false)
  })
})
