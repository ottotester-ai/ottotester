/**
 * External-issue ingest transport. Mocks every downstream
 * (app repo, the Slice 1 getIssue, the Proposer, the candidate repo,
 * billing) and drives `dispatch(row)` to pin the AC-critical behaviors:
 * dimension resolution, revision idempotency, terminal-vs-retry failure
 * mapping, supersede-then-upsert re-propose, and link-set-at-creation.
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
vi.mock('@server/application/agents/tokenTracker.js', () => ({
  TokenTracker: class {
    calls: unknown[] = []
    asUsageSink() { return { record: (e: unknown) => { this.calls.push(e) } } }
    getCalls() { return this.calls }
  },
}))
// The entitlement port's spend recorder delegates to this; the port answers
// credits (admit) and per-agent models (empty overrides) itself for a
// self-hosted org.
vi.mock('@server/application/spend/recordOutOfRunSpend.js', () => ({ recordOutOfRunSpend: vi.fn() }))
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
vi.mock('@server/application/candidateProposer/proposalScoring.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/candidateProposer/proposalScoring.js')>()),
  computePassUsage: vi.fn(async () => ({ proposer: { costCents: null }, refiner: { costCents: null } })),
  accountProposalTrackers: vi.fn(async () => {}),
  accountDedupTracker: vi.fn(async () => {}),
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
  bill.getOrgIdForWorkspace.mockResolvedValue(null) // no org → skip credit gate + accounting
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

/** ISSUE plus a text doc + a screenshot. */
const ISSUE_WITH_ATTACH = {
  ...ISSUE,
  attachments: [
    { filename: 'spec.pdf', mimeType: 'application/pdf', loadBytes: async () => new Uint8Array([1]) },
    { filename: 'shot.png', mimeType: 'image/png', loadBytes: async () => new Uint8Array([2]) },
  ],
}

describe('externalIssueProposerTransport.dispatch — attachments', () => {
  it('routes a doc into a labeled text section and a screenshot into an image part on a vision model', async () => {
    it2.getIssue.mockResolvedValue(ISSUE_WITH_ATTACH)
    cap.getModelCapabilities.mockResolvedValue({ imageInput: true })
    txt.extractText.mockResolvedValue({ text: 'PDF SPEC BODY' })

    await externalIssueProposerTransport.dispatch(ROW)
    const pArg = prop.proposeCandidates.mock.calls[0][0]
    expect(pArg.extractedText).toContain('## Attachment: spec.pdf')
    expect(pArg.extractedText).toContain('PDF SPEC BODY')
    expect(pArg.userImageAttachments).toHaveLength(1)
    expect(pArg.userImageAttachments[0].mediaType).toBe('image/png')
    // Both attachments were used → nothing recorded as skipped.
    expect(outbox.setIssueAttachmentSkips).not.toHaveBeenCalled()
  })

  it('skips the screenshot on a text-only model but still extracts the document text', async () => {
    it2.getIssue.mockResolvedValue(ISSUE_WITH_ATTACH)
    cap.getModelCapabilities.mockResolvedValue({ imageInput: false })
    txt.extractText.mockResolvedValue({ text: 'PDF SPEC BODY' })

    await externalIssueProposerTransport.dispatch(ROW)
    const pArg = prop.proposeCandidates.mock.calls[0][0]
    expect(pArg.extractedText).toContain('PDF SPEC BODY')
    expect(pArg.userImageAttachments).toBeUndefined()
    // The skipped screenshot is recorded on the ingest row for the poll (Slice 2b).
    expect(outbox.setIssueAttachmentSkips).toHaveBeenCalledWith('row-1', [
      { filename: 'shot.png', reason: 'no-image-capability' },
    ])
  })
})

describe('externalIssueProposerTransport.dispatch', () => {
  it('proposes and upserts with the link fields stamped at creation (supersede then upsert)', async () => {
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toEqual({ kind: 'sent' })

    // Proposer ran on the issue's content fields.
    const pArg = prop.proposeCandidates.mock.calls[0][0]
    expect(pArg.extractedText).toContain('Shopper can sign in')
    expect(pArg.filename).toContain('PROJ-1')

    // Supersede-stale ran BEFORE the upsert.
    expect(cand.clearProposedForIssue).toHaveBeenCalledWith('app-1', 'jira', 'c-1', '100')
    const upsertArg = cand.upsertProposedCandidates.mock.calls[0][0]
    expect(upsertArg.referenceDocId).toBeUndefined() // single-source
    expect(upsertArg.candidates).toHaveLength(1)
    expect(upsertArg.issueLink).toMatchObject({
      linkedProvider: 'jira', linkedConnectionId: 'c-1', linkedExternalId: '100',
      linkedDisplayKey: 'PROJ-1', linkedIssueType: '10', linkedRevisionToken: 'rev-1',
      linkedIssueSummary: 'Shopper can sign in', linkedProjectKey: 'PROJ',
    })
  })

  it('upserts only the dedup survivors', async () => {
    // Proposer returns two candidates; the shared dedup suppresses the first.
    prop.proposeCandidates.mockResolvedValue({
      output: {
        candidates: [
          { name: 'Sign in works', description: 'd0', tags: [], steps: [] },
          { name: 'Login succeeds', description: 'd1', tags: [], steps: [] },
        ],
        backgroundContext: '',
      },
      modelId: 'm', proposerVersion: 'propose@1',
    })
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: Array<{ name: string }> }) => ({
      survivors: [candidates[1]],
      survivingIndices: [1],
      sourceCheck: { seenIds: [], missingIds: [] },
      counters: { escalated: 1, suppressed: 1, rescued: 0, judgeFailures: 0 },
    }))

    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toEqual({ kind: 'sent' })
    // Dedup runs AFTER the supersede-clear (so the corpus excludes this
    // issue's own prior candidates), and only the survivor is upserted.
    expect(cand.clearProposedForIssue).toHaveBeenCalled()
    const upsertArg = cand.upsertProposedCandidates.mock.calls[0]![0]
    expect(upsertArg.candidates.map((c: { name: string }) => c.name)).toEqual(['Login succeeds'])
  })

  it('hands the grade what the proposal removed and what it kept', async () => {
    // Three proposed; the one-step rule removed the third before the save,
    // and the duplicate check then removed the first.
    const c = (name: string) => ({ name, description: 'd', tags: [], steps: [] })
    prop.proposeCandidates.mockResolvedValue({
      output: { candidates: [c('Sign in works'), c('Login succeeds')], backgroundContext: '' },
      modelId: 'm', refinerModelId: 'r', proposerVersion: 'propose@1',
      grading: {
        kept: [c('Sign in works'), c('Login succeeds'), c('Open the page')],
        refinedSourceOrdinals: [0, 1],
        removedBeforeSave: [{ ordinal: 2, by: 'oneStep' }],
      },
    })
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: Array<{ name: string }> }) => ({
      survivors: [candidates[1]],
      survivingIndices: [1],
      sourceCheck: { seenIds: [], missingIds: [] },
      counters: { escalated: 0, suppressed: 1, rescued: 0, judgeFailures: 0 },
    }))

    await externalIssueProposerTransport.dispatch(ROW)
    const { payload } = grading.enqueueGradingForProposal.mock.calls[0]![0] as {
      payload: { removedBeforeSave: unknown; refinerKeptOrdinals: number[]; refinedSourceOrdinals: number[] }
    }
    expect(payload.removedBeforeSave).toEqual([{ ordinal: 2, by: 'oneStep' }])
    expect(payload.refinerKeptOrdinals).toEqual([0, 1])
    expect(payload.refinedSourceOrdinals).toEqual([1])
  })

  it('is a no-op when candidates already exist at the current revision (idempotent)', async () => {
    cand.hasCandidateForIssueRevision.mockResolvedValue(true)
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toEqual({ kind: 'sent' })
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
    expect(cand.clearProposedForIssue).not.toHaveBeenCalled()
  })

  it('re-proposes when the revision changed (a newer token is not yet imported)', async () => {
    // Current issue is at rev-2; no candidates at rev-2 yet → re-propose.
    it2.getIssue.mockResolvedValue({ ...ISSUE, revisionToken: 'rev-2' })
    cand.hasCandidateForIssueRevision.mockResolvedValue(false)
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toEqual({ kind: 'sent' })
    expect(cand.clearProposedForIssue).toHaveBeenCalled()
    expect(cand.upsertProposedCandidates.mock.calls[0][0].issueLink.linkedRevisionToken).toBe('rev-2')
  })

  it('is terminal (dead) when the issue type is not mapped to requirement or defect', async () => {
    it2.getIssue.mockResolvedValue({ ...ISSUE, type: { id: '999', name: 'Spike' } })
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome.kind).toBe('dead')
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
  })

  it('is terminal (dead) when the app is no longer bound', async () => {
    appRepo.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: undefined })
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('dead')
  })

  it('is terminal (dead) on a 404 (issue deleted) and retryable (failed) on a 500', async () => {
    it2.getIssue.mockRejectedValueOnce(new Error('[jira] getIssue(PROJ-1): 404'))
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('dead')

    it2.getIssue.mockRejectedValueOnce(new Error('[jira] getIssue(PROJ-1): 500'))
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('failed')
  })

  it('is retryable (failed) when the Proposer LLM call fails with an error that is not a provider refusal', async () => {
    prop.proposeCandidates.mockRejectedValue(new Error('LLM rate limited'))
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome.kind).toBe('failed')
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
  })

  it('does not account a duplicate check that made no calls', async () => {
    const { accountDedupTracker } = await import('@server/application/candidateProposer/proposalScoring.js')
    vi.mocked(accountDedupTracker).mockClear()
    await externalIssueProposerTransport.dispatch(ROW)
    expect(vi.mocked(accountDedupTracker)).not.toHaveBeenCalled()
  })

  it('is terminal (dead) on the first attempt when the provider refuses the request outright', async () => {
    // The live case: OpenAI refusing the proposer's schema with a 400. A
    // retry gets the same answer, so it must not spend the row's attempts.
    prop.proposeCandidates.mockRejectedValue(providerError(400))
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome.kind).toBe('dead')
    expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
  })

  it('stays retryable (failed) on a provider rate limit or server error', async () => {
    prop.proposeCandidates.mockRejectedValueOnce(providerError(429))
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('failed')
    prop.proposeCandidates.mockRejectedValueOnce(providerError(503))
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('failed')
  })
})

/** The error the AI SDK throws when a provider answers with this status. */
function providerError(statusCode: number): APICallError {
  return new APICallError({
    message: `provider answered ${statusCode}`,
    url: 'http://provider.test/chat/completions',
    requestBodyValues: {},
    statusCode,
  })
}

describe('externalIssueProposerTransport — suggestions tests were built from', () => {
  // Matches ROW above.
  const ISSUE_SOURCE = {
    applicationId: 'app-1', linkedProvider: 'jira', linkedConnectionId: 'c-1', linkedExternalId: '100',
  }

  it('checks the batch against this issue\'s kept suggestions, saves matches, then settles', async () => {
    it2.getIssue.mockResolvedValue({ ...ISSUE, revisionToken: 'rev-2' })
    cand.hasCandidateForIssueRevision.mockResolvedValue(false)
    dedup.dedupeProposalBatch.mockImplementation(async ({ candidates }: { candidates: unknown[] }) => ({
      survivors: candidates,
      survivingIndices: candidates.map((_, i) => i),
      counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
      sourceCheck: { seenIds: ['kept-1'], missingIds: ['kept-2'] },
    }))
    const order: string[] = []
    cand.markSeenInSource.mockImplementation(async () => { order.push('seen') })
    cand.upsertProposedCandidates.mockImplementation(async () => { order.push('upsert'); return { candidateIds: [] } })
    cand.settleSourceCheck.mockImplementation(async () => { order.push('settle') })

    const outcome = await externalIssueProposerTransport.dispatch(ROW)

    expect(outcome).toEqual({ kind: 'sent' })
    expect(dedup.dedupeProposalBatch.mock.calls[0]![0].source).toEqual(ISSUE_SOURCE)
    expect(cand.markSeenInSource).toHaveBeenCalledWith(['kept-1'])
    expect(cand.settleSourceCheck).toHaveBeenCalledWith(ISSUE_SOURCE, ['kept-2'])
    // Matches are saved before anything that can fail, and settled last.
    expect(order).toEqual(['seen', 'upsert', 'settle'])
    // Records the revision it fetched (rev-2), not the one it was queued at.
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', expect.objectContaining({ result: 'imported', revisionToken: 'rev-2' }))
  })

  it('a failed settle is retried rather than reported done', async () => {
    it2.getIssue.mockResolvedValue({ ...ISSUE, revisionToken: 'rev-2' })
    cand.hasCandidateForIssueRevision.mockResolvedValue(false)
    cand.settleSourceCheck.mockRejectedValue(new Error('db down'))
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toMatchObject({ kind: 'failed' })
  })

  it('a retry of an imported revision settles with what was saved, proving nothing missing', async () => {
    cand.hasCandidateForIssueRevision.mockResolvedValue(true)
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toEqual({ kind: 'sent' })
    expect(cand.settleSourceCheck).toHaveBeenCalledWith(ISSUE_SOURCE)
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
  })

  it('skips a revision whose import finished even though no suggestion carries it', async () => {
    // Every proposal matched a kept suggestion, so nothing new holds the token.
    cand.hasCandidateForIssueRevision.mockResolvedValue(false)
    outbox.hasCompletedRevision.mockResolvedValue(true)
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toEqual({ kind: 'sent' })
    expect(outbox.hasCompletedRevision).toHaveBeenCalledWith(
      'app-1', 'jira', 'c-1', '100', ISSUE.revisionToken, 0,
    )
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
  })
})

describe('classifyFetchError', () => {
  it("uses the tracker's own rule and wording", async () => {
    const { classifyFetchError } = await import('../transport.js')
    expect(classifyFetchError('jira', new Error('[jira] getIssue(PROJ-1): 404'))).toEqual({ terminal: true, reason: 'the issue no longer exists' })
    expect(classifyFetchError('jira', new Error('[jira] getIssue(PROJ-1): 403'))).toEqual({ terminal: true, reason: "the connection's credentials were rejected" })
  })

  it('retries every failure from a tracker with no rule, even one that looks permanent', async () => {
    const { classifyFetchError } = await import('../transport.js')
    expect(classifyFetchError('no-such-tracker', new Error('[x] getIssue(1): 404'))).toEqual({ terminal: false, reason: '[x] getIssue(1): 404' })
  })
})

describe('externalIssueProposerTransport.dispatch — a label tracker', () => {
  const LABEL_BINDING = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'label',
    requirementLabelIds: ['R'], defectLabelIds: ['D'],
    requirementContentFields: ['summary'], defectContentFields: ['summary'],
  }
  const withLabels = (ids: string[]) => ({ ...ISSUE, type: { id: '', name: '' }, labels: ids.map((id) => ({ id, name: id })) })

  beforeEach(() => {
    appRepo.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING, issueSourceScopeVersion: 6 })
  })

  it('skips an issue with both labels as a finished job, with the reason and the scope version', async () => {
    it2.getIssue.mockResolvedValue(withLabels(['R', 'D']))
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('sent')
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', {
      result: 'skipped', revisionToken: 'rev-1', issueType: '', issueLabelIds: ['R', 'D'], notPlanned: false,
      reason: 'has both a requirement label and a defect label', scopeVersion: 6,
    })
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
  })

  it('skips an issue that now has neither label, keeping its earlier suggestions', async () => {
    it2.getIssue.mockResolvedValue(withLabels([]))
    expect((await externalIssueProposerTransport.dispatch(ROW)).kind).toBe('sent')
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', expect.objectContaining({
      result: 'skipped', reason: 'has no requirement or defect label',
    }))
    expect(cand.clearProposedForIssue).not.toHaveBeenCalled()
  })

  it('sorts the issue as read: queued as a requirement, labeled a defect by the time it runs', async () => {
    it2.getIssue.mockResolvedValue(withLabels(['D']))
    await externalIssueProposerTransport.dispatch(ROW)
    expect(prop.proposeCandidates.mock.calls[0][0]).toMatchObject({ sourceDimension: 'defect' })
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', { result: 'imported', revisionToken: 'rev-1', issueType: '', issueLabelIds: ['D'], notPlanned: false })
  })

  it('checks "already handled" against the current scope version', async () => {
    it2.getIssue.mockResolvedValue(withLabels(['R']))
    outbox.hasCompletedRevision.mockResolvedValue(true)
    await externalIssueProposerTransport.dispatch(ROW)
    expect(outbox.hasCompletedRevision).toHaveBeenCalledWith('app-1', 'jira', 'c-1', '100', 'rev-1', 6)
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
  })
})

describe('externalIssueProposerTransport.dispatch — a type tracker, as before', () => {
  it('an unmapped type is still a terminal failure, not a skip', async () => {
    it2.getIssue.mockResolvedValue({ ...ISSUE, type: { id: '99', name: 'Epic' }, labels: [] })
    const outcome = await externalIssueProposerTransport.dispatch(ROW)
    expect(outcome).toMatchObject({ kind: 'dead' })
    expect(outbox.recordProcessedIssue).not.toHaveBeenCalled()
  })
})

describe('externalIssueProposerTransport.dispatch — a rate limit', () => {
  it('puts the job off until the reset time, as "try again at"', async () => {
    const { GitHubHttpError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    const reset = Math.ceil(Date.now() / 1000) + 600
    it2.getIssue.mockRejectedValueOnce(new GitHubHttpError('getIssue', 403, new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })))
    const outcome = await externalIssueProposerTransport.dispatch({ ...(ROW as object), provider: 'github' } as never)
    expect(outcome).toMatchObject({ kind: 'deferred', reason: 'GitHub asked OttoTester to slow down' })
    expect((outcome as { retryAt: Date }).retryAt.getTime()).toBe(reset * 1000)
  })
})

describe('externalIssueProposerTransport.dispatch — GitHub body sections', () => {
  const SECTION_BINDING = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'label',
    requirementLabelIds: ['R'], defectLabelIds: ['D'],
    requirementContentFields: ['section:acceptance criteria'], defectContentFields: ['section:steps to reproduce'],
  }
  const ROW_GH = { ...(ROW as object), provider: 'github', readHandle: '77/1' } as never
  const ghIssue = (fields: Record<string, string>) => ({
    ...ISSUE, provider: 'github', type: { id: '', name: '' }, labels: [{ id: 'R', name: 'enhancement' }], fields,
  })

  beforeEach(() => {
    appRepo.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: SECTION_BINDING })
  })

  it('reads the issue by its read handle', async () => {
    it2.getIssue.mockResolvedValue(ghIssue({ 'section:acceptance criteria': 'it works' }))
    await externalIssueProposerTransport.dispatch(ROW_GH)
    expect(it2.getIssue).toHaveBeenCalledWith('c-1', 'ws-1', { displayKey: 'PROJ-1', readHandle: '77/1' })
  })

  it('feeds only the mapped section to the suggestion step', async () => {
    it2.getIssue.mockResolvedValue(ghIssue({ summary: 'title', description: 'whole body', 'section:acceptance criteria': 'it works' }))
    await externalIssueProposerTransport.dispatch(ROW_GH)
    expect(prop.proposeCandidates.mock.calls[0][0]).toMatchObject({ extractedText: 'it works' })
  })

  it('imports an issue without the section, with no suggestions and no fallback to the whole body', async () => {
    it2.getIssue.mockResolvedValue(ghIssue({ summary: 'title', description: 'whole body' }))
    expect((await externalIssueProposerTransport.dispatch(ROW_GH)).kind).toBe('sent')
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', expect.objectContaining({
      result: 'imported', emptySectionFieldIds: ['section:acceptance criteria'],
    }))
  })

  it('imports an issue without the section even when the workspace has no AI credits left', async () => {
    const { entitlement, PlanError } = await import('@server/application/entitlement/index.js')
    const port = entitlement()
    const spy = vi.spyOn(port, 'requireCredits').mockRejectedValue(new PlanError({ status: 402, code: 'plan-ai-credits-exhausted', message: 'Out of AI credits' }))
    bill.getOrgIdForWorkspace.mockResolvedValue('org-1')
    it2.getIssue.mockResolvedValue(ghIssue({ summary: 'title', description: 'whole body' }))
    try {
      expect((await externalIssueProposerTransport.dispatch(ROW_GH)).kind).toBe('sent')
      expect(spy).not.toHaveBeenCalled()
      expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', expect.objectContaining({ result: 'imported' }))

      // With the section present, the same workspace is held at the credit check.
      it2.getIssue.mockResolvedValue(ghIssue({ 'section:acceptance criteria': 'it works' }))
      expect((await externalIssueProposerTransport.dispatch(ROW_GH)).kind).toBe('failed')
      expect(spy).toHaveBeenCalledWith('org-1')
    } finally {
      spy.mockRestore()
    }
  })

  it('marks suggestions a test still uses as no longer in the issue when the section is gone', async () => {
    cand.clearProposedForIssue.mockResolvedValue({ deleted: 1, kept: 1, keptIds: ['kept-1'] })
    it2.getIssue.mockResolvedValue(ghIssue({ summary: 'title', description: 'whole body' }))
    expect((await externalIssueProposerTransport.dispatch(ROW_GH)).kind).toBe('sent')
    expect(cand.settleSourceCheck).toHaveBeenCalledWith(
      { applicationId: 'app-1', linkedProvider: 'github', linkedConnectionId: 'c-1', linkedExternalId: '100' },
      ['kept-1'],
    )
    // Settled before the import is recorded, so a failure part-way retries both.
    expect(cand.settleSourceCheck.mock.invocationCallOrder[0]).toBeLessThan(outbox.recordProcessedIssue.mock.invocationCallOrder[0]!)
  })

  it('a repeat import of an unchanged issue without the section still records it as having none', async () => {
    outbox.hasCompletedRevision.mockResolvedValue(true)
    cand.clearProposedForIssue.mockResolvedValue({ deleted: 0, kept: 1, keptIds: ['kept-1'] })
    it2.getIssue.mockResolvedValue(ghIssue({ summary: 'title', description: 'whole body' }))
    expect((await externalIssueProposerTransport.dispatch(ROW_GH)).kind).toBe('sent')
    expect(outbox.recordProcessedIssue).toHaveBeenCalledTimes(1)
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', expect.objectContaining({
      result: 'imported', emptySectionFieldIds: ['section:acceptance criteria'],
    }))
    expect(cand.settleSourceCheck).toHaveBeenCalledWith(expect.anything(), ['kept-1'])
  })

  it('a revision that comes back after another import makes suggestions again', async () => {
    // A, then B, then A again (or a removed section restored word for word):
    // the latest import is not A's, and only suggestions saved after it count.
    const lastFinished = new Date('2026-10-24T10:00:00Z')
    outbox.latestFinishedImportAt.mockResolvedValue(lastFinished)
    outbox.hasCompletedRevision.mockResolvedValue(false)
    cand.hasCandidateForIssueRevision.mockResolvedValue(false)
    it2.getIssue.mockResolvedValue(ghIssue({ 'section:acceptance criteria': 'it works' }))
    expect((await externalIssueProposerTransport.dispatch(ROW_GH)).kind).toBe('sent')
    expect(cand.hasCandidateForIssueRevision).toHaveBeenCalledWith('app-1', 'github', 'c-1', '100', 'rev-1', lastFinished)
    expect(prop.proposeCandidates).toHaveBeenCalledTimes(1)
    expect(cand.clearProposedForIssue).toHaveBeenCalled()
    expect(cand.upsertProposedCandidates).toHaveBeenCalled()
  })

  it('an unchanged issue is still skipped when the import before found its section', async () => {
    outbox.hasCompletedRevision.mockResolvedValue(true)
    it2.getIssue.mockResolvedValue(ghIssue({ 'section:acceptance criteria': 'it works' }))
    await externalIssueProposerTransport.dispatch(ROW_GH)
    expect(prop.proposeCandidates).not.toHaveBeenCalled()
  })

  it('an issue moved to another bound repository after it was queued is saved where it is now', async () => {
    it2.getIssue.mockResolvedValue({ ...ghIssue({ 'section:acceptance criteria': 'x' }), displayKey: 'acme/api#9', readHandle: '78/9' })
    await externalIssueProposerTransport.dispatch(ROW_GH)
    expect(outbox.updateImportedIssueDisplayKey).toHaveBeenCalledWith('app-1', 'c-1', '100', 'acme/api#9', '78/9')
    expect(cand.updateLinkedDisplayKey).toHaveBeenCalledWith('app-1', 'c-1', '100', 'acme/api#9')
  })

  it('an issue still where it was queued writes no key', async () => {
    it2.getIssue.mockResolvedValue({ ...ghIssue({ 'section:acceptance criteria': 'x' }), displayKey: 'PROJ-1', readHandle: '77/1' })
    await externalIssueProposerTransport.dispatch(ROW_GH)
    expect(outbox.updateImportedIssueDisplayKey).not.toHaveBeenCalled()
  })

  it('saves "not planned" from the same read', async () => {
    it2.getIssue.mockResolvedValue({ ...ghIssue({ 'section:acceptance criteria': 'x' }), notPlanned: true })
    await externalIssueProposerTransport.dispatch(ROW_GH)
    expect(outbox.recordProcessedIssue).toHaveBeenCalledWith('row-1', expect.objectContaining({ notPlanned: true }))
  })

  it('a Jira binding still falls back to summary and description', async () => {
    appRepo.findOneByIdInWorkspace.mockResolvedValue(APP)
    it2.getIssue.mockResolvedValue({ ...ISSUE, labels: [], fields: {} })
    await externalIssueProposerTransport.dispatch(ROW)
    expect(prop.proposeCandidates.mock.calls[0][0].extractedText).toContain('Shopper can sign in')
  })
})
