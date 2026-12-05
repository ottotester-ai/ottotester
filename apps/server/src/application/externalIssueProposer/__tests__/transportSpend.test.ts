/**
 * What the issue import spends, step by step, through the real trackers and
 * the real accounting helpers; only the final spend write is captured. Each
 * failure path accounts what was spent before it, once, under its own
 * source and the user who started the import. The rest of the import is
 * faked as in `transport.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { APICallError } from 'ai'

const appRepo = vi.hoisted(() => ({ findOneByIdInWorkspace: vi.fn() }))
const it2 = vi.hoisted(() => ({ getIssue: vi.fn() }))
const cand = vi.hoisted(() => ({
  upsertProposedCandidates: vi.fn(),
  tryEmbedCandidate: vi.fn(),
  hasCandidateForIssueRevision: vi.fn(),
  clearProposedForIssue: vi.fn(),
  markSeenInSource: vi.fn(),
  settleSourceCheck: vi.fn(),
  updateLinkedDisplayKey: vi.fn(),
}))
const prop = vi.hoisted(() => ({ proposeCandidates: vi.fn() }))
const bill = vi.hoisted(() => ({ getOrgIdForWorkspace: vi.fn() }))
// The attachment router imports textExtraction (which pulls
// @mozilla/readability); mock it so the transport graph loads without the
// real extractor, and so we control extraction in the attachment tests.
const txt = vi.hoisted(() => ({ extractText: vi.fn() }))
const cap = vi.hoisted(() => ({ getModelCapabilities: vi.fn() }))
const outbox = vi.hoisted(() => ({
  setIssueAttachmentSkips: vi.fn(), hasCompletedRevision: vi.fn(), recordProcessedIssue: vi.fn(), latestFinishedImportAt: vi.fn(),
  updateImportedIssueDisplayKey: vi.fn(),
}))
// The shared proposal dedup helper; mocked so this test controls
// survivors (default: passthrough, so tests not about dedup are unaffected).
const dedup = vi.hoisted(() => ({ dedupeProposalBatch: vi.fn() }))

vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: (...a: unknown[]) => appRepo.findOneByIdInWorkspace(...a),
}))
vi.mock('@server/application/issueTracking/index.js', () => ({ getIssue: (...a: unknown[]) => it2.getIssue(...a) }))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: (...a: unknown[]) => cand.upsertProposedCandidates(...a),
  tryEmbedCandidate: (...a: unknown[]) => cand.tryEmbedCandidate(...a),
  hasCandidateForIssueRevision: (...a: unknown[]) => cand.hasCandidateForIssueRevision(...a),
  clearProposedForIssue: (...a: unknown[]) => cand.clearProposedForIssue(...a),
  markSeenInSource: (...a: unknown[]) => cand.markSeenInSource(...a),
  settleSourceCheck: (...a: unknown[]) => cand.settleSourceCheck(...a),
  updateLinkedDisplayKey: (...a: unknown[]) => cand.updateLinkedDisplayKey(...a),
}))
vi.mock('@server/application/candidateProposer/proposeCandidates.js', () => ({
  proposeCandidates: (...a: unknown[]) => prop.proposeCandidates(...a),
}))
vi.mock('@server/application/candidateProposer/proposalDedup.js', () => ({
  dedupeProposalBatch: (...a: unknown[]) => dedup.dedupeProposalBatch(...a),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: (...a: unknown[]) => bill.getOrgIdForWorkspace(...a),
}))
// The entitlement port's spend recorder delegates to this; the port answers
// credits (admit) and per-agent models (empty overrides) itself for a
// self-hosted org.
const spend = vi.hoisted(() => ({ recordOutOfRunSpend: vi.fn(async (_i: unknown) => ({ accounted: true, period: '2026-11', agentCostCents: 0 })) }))
vi.mock('@server/application/spend/recordOutOfRunSpend.js', () => ({ recordOutOfRunSpend: spend.recordOutOfRunSpend }))
// No prices, so the pass usage reads its tokens only.
vi.mock('@server/infrastructure/bi/index.js', () => ({ getMetricsRepository: () => ({ listModelPricing: async () => [] }) }))
vi.mock('@server/infrastructure/textExtraction/index.js', () => ({
  extractText: (...a: unknown[]) => txt.extractText(...a),
}))
vi.mock('@server/application/agents/getModelCapabilities.js', () => ({
  getModelCapabilities: (...a: unknown[]) => cap.getModelCapabilities(...a),
}))
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', () => ({
  EXTERNAL_ISSUE_PROPOSER_TRANSPORT_NAME: 'external-issue-proposer',
  setIssueAttachmentSkips: (...a: unknown[]) => outbox.setIssueAttachmentSkips(...a),
  hasCompletedRevision: (...a: unknown[]) => outbox.hasCompletedRevision(...a),
  recordProcessedIssue: (...a: unknown[]) => outbox.recordProcessedIssue(...a),
  latestFinishedImportAt: (...a: unknown[]) => outbox.latestFinishedImportAt(...a),
  updateImportedIssueDisplayKey: (...a: unknown[]) => outbox.updateImportedIssueDisplayKey(...a),
}))

// the grade's queue row, so a test can read the payload it gets.
const grading = vi.hoisted(() => ({ enqueueGradingForProposal: vi.fn() }))
vi.mock('@server/application/candidateProposer/gradingEnqueue.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/candidateProposer/gradingEnqueue.js')>()),
  enqueueGradingForProposal: (...a: unknown[]) => grading.enqueueGradingForProposal(...a),
}))
const { externalIssueProposerTransport } = await import('@server/application/externalIssueProposer/transport.js')

const BINDING = {
  connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
  requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'],
  requirementContentFields: ['summary', 'description'], defectContentFields: ['summary', 'description'],
}
const APP = { _id: 'app-1', workspaceId: 'ws-1', issueSource: BINDING }
const ROW = {
  _id: 'row-1', applicationId: 'app-1', workspaceId: 'ws-1', provider: 'jira', connectionId: 'c-1',
  projectId: 'p-1', externalId: '100', displayKey: 'PROJ-1', issueType: '10', revisionToken: 'rev-1',
} as never
const ISSUE = {
  provider: 'jira', connectionId: 'c-1', externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1',
  projectKey: 'PROJ', projectName: 'Acme', type: { id: '10', name: 'Story' }, status: 'To Do',
  summary: 'Shopper can sign in', description: 'Given valid creds...', fields: { summary: 'Shopper can sign in', description: 'Given valid creds...' },
  revisionToken: 'rev-1', updatedAt: '2026-07-22',
}

beforeEach(() => {
  vi.clearAllMocks()
  appRepo.findOneByIdInWorkspace.mockResolvedValue(APP)
  it2.getIssue.mockResolvedValue(ISSUE)
  cand.hasCandidateForIssueRevision.mockResolvedValue(false)
  cand.tryEmbedCandidate.mockResolvedValue(null)
  cand.clearProposedForIssue.mockResolvedValue({ deleted: 0, kept: 0, keptIds: [] })
  cand.upsertProposedCandidates.mockResolvedValue({ inserted: 1, unchangedDuplicates: 0, candidateIds: ['cand-1'] })
  prop.proposeCandidates.mockResolvedValue({
    output: { candidates: [{ name: 'Sign in works', description: 'd', tags: [], steps: [] }], backgroundContext: '' },
    modelId: 'm', proposerVersion: 'propose@1',
  })
  bill.getOrgIdForWorkspace.mockResolvedValue('org-1')
  cap.getModelCapabilities.mockResolvedValue({ imageInput: false })
  txt.extractText.mockResolvedValue({ text: '' })
  outbox.setIssueAttachmentSkips.mockResolvedValue(undefined)
  outbox.hasCompletedRevision.mockResolvedValue(false)
  outbox.recordProcessedIssue.mockResolvedValue(undefined)
  outbox.latestFinishedImportAt.mockResolvedValue(null)
  cand.markSeenInSource.mockResolvedValue(undefined)
  cand.settleSourceCheck.mockResolvedValue(undefined)
  // Passthrough by default — dedup keeps every candidate, so the tests that
  // are not about dedup see the full upsert set.
  dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
    survivors: candidates,
    survivingIndices: candidates.map((_, i) => i),
    counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    sourceCheck: { seenIds: [], missingIds: [] },
  }))
})

const MODEL = 'anthropic:claude-haiku-4-5'
const PRICE = [{ namePattern: MODEL, provider: null, inputCentsPer1M: 100, outputCentsPer1M: 500, effectiveFrom: new Date(0) }] as never
/** One call worth exactly 100¢ at that price. */
const call = (agent: string) => ({
  usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
  agent, modelSpec: MODEL,
})
type Sink = { record: (e: unknown) => void }
const USER_ROW = { ...(ROW as object), triggeredByUserId: 'user-42' } as never
/** Each accounting call with spend, as source, user and its cents. */
const accounted = () => spend.recordOutOfRunSpend.mock.calls.map(c => {
  const i = c[0] as { source: string; userId?: string; tokenTracker: { summarize(p: unknown): { totalCostCents: number } } }
  return { source: i.source, userId: i.userId, cents: i.tokenTracker.summarize(PRICE).totalCostCents }
}).filter(a => a.cents > 0).sort((a, b) => a.source.localeCompare(b.source))

describe('the issue import accounts each step, once', () => {
  it('saves what the proposer spent before it threw', async () => {
    prop.proposeCandidates.mockImplementationOnce(async (input: { usageSink: Sink }) => {
      input.usageSink.record(call('proposer'))
      throw new Error('LLM rate limited')
    })
    await externalIssueProposerTransport.dispatch(USER_ROW)
    expect(accounted()).toEqual([{ source: 'proposer', userId: 'user-42', cents: 100 }])
  })

  it('includes the embeds in the proposer spend once, and leaves them out of the pass usage graded later', async () => {
    const c = { name: 'Sign in works', description: 'd', tags: [], steps: [] }
    prop.proposeCandidates.mockImplementationOnce(async (input: { usageSink: Sink; refinerUsageSink: Sink }) => {
      input.usageSink.record(call('proposer'))
      input.refinerUsageSink.record(call('refiner'))
      return { output: { candidates: [c], backgroundContext: '' }, modelId: 'm', refinerModelId: 'r', proposerVersion: 'propose@1', grading: { kept: [c], refinedSourceOrdinals: [0], removedBeforeSave: [] } }
    })
    cand.tryEmbedCandidate.mockImplementationOnce(async (_i: unknown, _l: unknown, opts: { usageSink: Sink }) => {
      opts.usageSink.record(call('embed'))
      return null
    })
    expect(await externalIssueProposerTransport.dispatch(USER_ROW)).toEqual({ kind: 'sent' })
    expect(accounted()).toEqual([
      { source: 'proposer', userId: 'user-42', cents: 200 },
      { source: 'refiner', userId: 'user-42', cents: 100 },
    ])
    const passUsage = (grading.enqueueGradingForProposal.mock.calls[0]![0] as { payload: { passUsage: { proposer: { tokens?: { totalTokens: number } } } } }).payload.passUsage
    expect(passUsage.proposer.tokens?.totalTokens).toBe(1_000_000)
  })

  it("saves the duplicate check's spend when it throws, returns zero counters, or the save after it fails", async () => {
    const spendThen = (end: 'throw' | 'zero') => async ({ candidates, usageSink }: { candidates: unknown[]; usageSink: Sink }) => {
      usageSink.record(call('dedupJudge'))
      if (end === 'throw') throw new Error('judge down')
      return { survivors: candidates, survivingIndices: candidates.map((_, i) => i), counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 }, sourceCheck: { seenIds: [], missingIds: [] } }
    }
    for (const setup of [
      () => dedup.dedupeProposalBatch.mockImplementationOnce(spendThen('throw')),
      () => dedup.dedupeProposalBatch.mockImplementationOnce(spendThen('zero')),
      () => {
        dedup.dedupeProposalBatch.mockImplementationOnce(spendThen('zero'))
        cand.markSeenInSource.mockRejectedValueOnce(new Error('save failed'))
      },
    ]) {
      spend.recordOutOfRunSpend.mockClear()
      setup()
      await externalIssueProposerTransport.dispatch(USER_ROW)
      expect(accounted()).toEqual([{ source: 'dedupJudge', userId: 'user-42', cents: 100 }])
    }
  })
})
