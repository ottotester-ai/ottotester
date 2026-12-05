/**
 * Candidate-proposer transport: a document of existing tests.
 *
 * Its parts are the tests the suite reader found, used as they are (no
 * titles call), less the ones whose file can't be read. Each round gives
 * the model those tests' code from the saved files, as many as the model
 * has room for, skips the duplicate check, saves each proposed test with
 * the test it came from, and records the parts the model couldn't read and
 * the ones whose code was cut. The
 * model call and the repositories
 * are replaced; the real-database side is pinned in
 * `existingTests.integration.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NoObjectGeneratedError } from 'ai'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'
import { CODE_TOO_LONG_REASON, roundConfigText, roundFrameLength } from '../existingTests.js'
import { AGENT_CAPABILITY_REQUIREMENTS } from '@server/application/agents/agentCapabilityRequirements.js'
import { signedOutPartId } from '@server/domain/applications/documentParts.js'

const proposer = vi.hoisted(() => ({ proposeCandidates: vi.fn(), proposeDocumentParts: vi.fn() }))
const cand = vi.hoisted(() => ({
  upsertProposedCandidates: vi.fn(),
  listReferencedPartIds: vi.fn(),
  markSeenInSource: vi.fn(),
  settleSourceCheck: vi.fn(),
}))
const appRepo = vi.hoisted(() => ({
  findReferenceDoc: vi.fn(),
  saveReferenceDocParts: vi.fn(),
  checkReferenceDocText: vi.fn(),
  saveReferenceDocReadProgress: vi.fn(),
  markReferenceDocExtracted: vi.fn(),
  setReferenceDocExtractionStatus: vi.fn(),
  saveExistingTestReadResults: vi.fn(),
  addSplitPart: vi.fn(),
}))
const docFiles = vi.hoisted(() => ({ listReferenceDocFiles: vi.fn() }))
const dedup = vi.hoisted(() => ({ dropIndex: undefined as number | undefined, missingIds: [] as string[] }))
const grading = vi.hoisted(() => ({ enqueueGradingForProposal: vi.fn() }))
const model = vi.hoisted(() => ({ inputRoomChars: vi.fn(), promptLength: vi.fn() }))

vi.mock('@server/application/agents/getModelCapabilities.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/agents/getModelCapabilities.js')>()),
  inputRoomChars: model.inputRoomChars,
}))

vi.mock('../proposalDedup.js', () => ({
  dedupeProposalBatch: vi.fn(async ({ candidates }: { candidates: unknown[] }) => {
    const survivingIndices = candidates.map((_, i) => i).filter(i => i !== dedup.dropIndex)
    return {
      survivors: survivingIndices.map(i => candidates[i]),
      survivingIndices,
      sourceCheck: { seenIds: [], missingIds: dedup.missingIds },
      counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    }
  }),
}))
vi.mock('../gradingEnqueue.js', async importActual => ({
  ...(await importActual<typeof import('../gradingEnqueue.js')>()),
  enqueueGradingForProposal: grading.enqueueGradingForProposal,
}))
vi.mock('../proposalScoring.js', () => ({
  accountProposalTrackers: vi.fn(async () => {}),
  accountDedupTracker: vi.fn(async () => {}),
  computePassUsage: vi.fn(async () => ({})),
}))
vi.mock('../proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(),
  buildProposerUserPrompt: vi.fn(),
  buildProposerPartsPrompt: vi.fn(),
  existingTestsPromptLength: (...a: unknown[]) => model.promptLength(...a),
  PROPOSER_VERSION: 'propose-candidates@2',
}))
// The real error class; only the model calls are replaced.
vi.mock('../proposeCandidates.js', async () => {
  const actual = await vi.importActual<typeof import('../proposeCandidates.js')>('../proposeCandidates.js')
  return {
    ...actual,
    proposeCandidates: (...a: unknown[]) => proposer.proposeCandidates(...a),
    proposeDocumentParts: (...a: unknown[]) => proposer.proposeDocumentParts(...a),
  }
})
vi.mock('@server/domain/candidateTests/index.js', () => ({
  upsertProposedCandidates: (...a: unknown[]) => cand.upsertProposedCandidates(...a),
  listReferencedPartIds: (...a: unknown[]) => cand.listReferencedPartIds(...a),
  markSeenInSource: (...a: unknown[]) => cand.markSeenInSource(...a),
  settleSourceCheck: (...a: unknown[]) => cand.settleSourceCheck(...a),
  tryEmbedCandidate: vi.fn(async () => undefined),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findReferenceDoc: (...a: unknown[]) => appRepo.findReferenceDoc(...a),
  saveReferenceDocParts: (...a: unknown[]) => appRepo.saveReferenceDocParts(...a),
  checkReferenceDocText: (...a: unknown[]) => appRepo.checkReferenceDocText(...a),
  saveReferenceDocReadProgress: (...a: unknown[]) => appRepo.saveReferenceDocReadProgress(...a),
  markReferenceDocExtracted: (...a: unknown[]) => appRepo.markReferenceDocExtracted(...a),
  setReferenceDocExtractionStatus: (...a: unknown[]) => appRepo.setReferenceDocExtractionStatus(...a),
  saveExistingTestReadResults: (...a: unknown[]) => appRepo.saveExistingTestReadResults(...a),
  addSplitPart: (...a: unknown[]) => appRepo.addSplitPart(...a),
}))
vi.mock('@server/domain/applications/referenceDocFiles.js', () => ({
  listReferenceDocFiles: (...a: unknown[]) => docFiles.listReferenceDocFiles(...a),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getOrgIdForWorkspace: vi.fn(async () => 'org-1') }))
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({ canSignNotes: vi.fn(async () => false) }))
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ requireCredits: vi.fn(async () => {}), allowedModelsForWorkspace: vi.fn(async () => undefined) }),
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/domain/candidateTests/candidateProposalOutboxRepository.js', () => ({
  CANDIDATE_PROPOSER_TRANSPORT_NAME: 'candidate-proposer',
  CANDIDATE_PROPOSER_MAX_ATTEMPTS: 2,
  CANDIDATE_PROPOSER_RETRY_SECONDS: [120],
}))

const { candidateProposerTransport } = await import('../transport.js')
const { dedupeProposalBatch } = await import('../proposalDedup.js')

function row(): CandidateProposalOutboxRow {
  return {
    _id: 'job-1', transport: 'candidate-proposer', workspaceId: 'ws-1',
    applicationId: 'app-1', referenceDocId: 'doc-1',
    payload: {}, status: 'inFlight', attempts: 0, createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as CandidateProposalOutboxRow
}

const PARTS = [
  { id: 'p-login', title: 'signs in', sourceTest: { file: 'e2e/login.spec.ts', block: 0, title: 'signs in' } },
  { id: 'p-broken', title: 'e2e/broken.spec.ts', sourceTest: { file: 'e2e/broken.spec.ts' }, unreadReason: "It can't be read.", unreadBy: 'reader' },
  { id: 'p-search', title: 'finds a grant', sourceTest: { file: 'e2e/search.spec.ts', block: 0, title: 'finds a grant' } },
]
const DOC = {
  filename: 'suite.zip', text: 'the list of tests', contentHash: 'v1', extractorVersion: 'playwright-suite@1',
  contents: 'existing-tests', proposePer: 'block', parts: PARTS, partsContentHash: 'v1',
}
const FILES = [
  { path: 'e2e/login.spec.ts', content: "test('signs in', () => {})", encoding: 'utf8' },
  { path: 'e2e/search.spec.ts', content: "test('finds a grant', () => {})", encoding: 'utf8' },
]
/** What a round of both tests holds apart from its code. */
const asked = (from = 0) => [PARTS[0]!, PARTS[2]!].slice(from).map((part, k) => ({ index: from + k, part }))
/** Every test of a first read may be split, so the round marks each. */
const frame = (files: ReadonlyArray<{ path: string; content: string; encoding: string }>, from = 0) =>
  roundFrameLength(asked(from), roundConfigText(files), files.length, new Set(asked(from).map(a => a.index)))
const idea = (name: string, partIndex: number) => ({ name, description: `d ${name}`, intent: 'happy-path', tags: [], partIndex })

beforeEach(() => {
  vi.clearAllMocks()
  appRepo.findReferenceDoc.mockResolvedValue({ workspaceId: 'ws-1', doc: DOC })
  appRepo.checkReferenceDocText.mockResolvedValue('current')
  cand.listReferencedPartIds.mockResolvedValue(new Set())
  model.inputRoomChars.mockResolvedValue(10_000)
  model.promptLength.mockResolvedValue(0)
  docFiles.listReferenceDocFiles.mockResolvedValue(FILES)
  cand.upsertProposedCandidates.mockResolvedValue({ inserted: 1, unchangedDuplicates: 0, candidateIds: ['c-1'] })
  proposer.proposeCandidates.mockResolvedValue({
    output: { candidates: [idea('Signs in', 0)], backgroundContext: '' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test',
    unreadableParts: [{ partIndex: 1, reason: 'It builds its steps when it runs.' }],
  })
})

describe('reading a document of existing tests', () => {
  it("reads its saved tests in one round, with their code, skipping a file the reader couldn't read and the duplicate check", async () => {
    expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })

    expect(proposer.proposeDocumentParts).not.toHaveBeenCalled()
    const args = proposer.proposeCandidates.mock.calls[0]![0] as Record<string, unknown>
    expect(args).toMatchObject({ existingTests: true, fixedParts: ['signs in', 'finds a grant'], partRound: { start: 0, end: 2 } })
    expect(args.extractedText).toContain('Part 0: in e2e/login.spec.ts, test number 1, "signs in".')
    expect(args.extractedText).toContain('### e2e/search.spec.ts')
    expect(docFiles.listReferenceDocFiles).toHaveBeenCalledWith('doc-1')
    expect(dedupeProposalBatch).not.toHaveBeenCalled()
    expect(appRepo.saveReferenceDocReadProgress.mock.calls[0]![2]).toMatchObject({ partIds: ['p-login', 'p-search'], roundSize: 3 })
  })

  it("saves each proposed test with the test it came from, and records the parts the model couldn't read", async () => {
    await candidateProposerTransport.dispatch(row())

    const saved = (cand.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<Record<string, unknown>> }).candidates
    expect(saved).toEqual([expect.objectContaining({
      name: 'Signs in', sourcePartId: 'p-login', sourceTest: { file: 'e2e/login.spec.ts', title: 'signs in' },
    })])
    expect(appRepo.saveExistingTestReadResults).toHaveBeenCalledWith('app-1', 'doc-1', {
      unread: [{ partId: 'p-search', reason: 'It builds its steps when it runs.' }],
      read: ['p-login'],
      codeLeftOut: [],
      // The refused test was not written, so nothing is recorded for it.
      codeComplete: ['p-login'],
    })
  })

  it("hands over each test's checks and the config, whose text comes off the room, and saves what came back beside the test", async () => {
    const config = { path: 'playwright.config.ts', content: 'export default {}', encoding: 'utf8' }
    docFiles.listReferenceDocFiles.mockResolvedValue([
      { path: 'e2e/login.spec.ts', content: "import { test, expect } from '@playwright/test'\ntest('signs in', async ({ page }) => { await expect(page).toHaveTitle('Home') })", encoding: 'utf8' },
      FILES[1]!, config,
    ])
    const checks = [{ words: 'The page title is "Home"', code: "expect(page).toHaveTitle('Home')" }]
    proposer.proposeCandidates.mockResolvedValue({
      output: { candidates: [idea('Signs in', 0), idea('Finds a grant', 1)], backgroundContext: '' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test',
      readExistingTests: [{ checks, checksIncomplete: true, signsIn: false }, { checks: [], checksIncomplete: false }],
    })
    cand.upsertProposedCandidates.mockResolvedValue({ inserted: 2, unchangedDuplicates: 0, candidateIds: ['c-1', 'c-2'] })

    await candidateProposerTransport.dispatch(row())

    const args = proposer.proposeCandidates.mock.calls[0]![0] as { roundChecks: ReadonlyMap<number, { own: ReadonlyMap<number, unknown> }>; configRead: boolean; extractedText: string }
    expect([...args.roundChecks].map(([n, c]) => [n, c.own.size])).toEqual([[0, 1], [1, 0]])
    expect(args.configRead).toBe(true)
    expect(args.extractedText).toContain('## The Playwright config')
    const saved = (cand.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<Record<string, unknown>> }).candidates
    expect(saved.map(c => c.sourceTest)).toEqual([
      { file: 'e2e/login.spec.ts', title: 'signs in', checks, checksIncomplete: true, signsIn: false },
      { file: 'e2e/search.spec.ts', title: 'finds a grant', checks: [] },
    ])

    // A room with space for the code and none for the config holds no test.
    vi.clearAllMocks()
    const size = (f: { path: string; content: string }) => `\n### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``.length
    docFiles.listReferenceDocFiles.mockResolvedValue([...FILES, config])
    model.inputRoomChars.mockResolvedValue(size(FILES[0]!) + roundFrameLength(asked(), '', FILES.length + 1, new Set([0, 1])))
    await candidateProposerTransport.dispatch(row())
    expect(proposer.proposeCandidates).not.toHaveBeenCalled()
    docFiles.listReferenceDocFiles.mockResolvedValue(FILES)
    await candidateProposerTransport.dispatch(row())
    expect(proposer.proposeCandidates).toHaveBeenCalledWith(expect.objectContaining({ configRead: false }))
  })

  it("names a file the model lacked in our own words when the zip doesn't hold it, and keeps the model's reason when it does", async () => {
    const unread = async (needs: string[]) => {
      vi.clearAllMocks()
      proposer.proposeCandidates.mockResolvedValue({
        output: { candidates: [idea('Signs in', 0)], backgroundContext: '' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test',
        unreadableParts: [{ partIndex: 1, reason: 'It calls a helper that was not provided.', needs }],
      })
      await candidateProposerTransport.dispatch(row())
      return (appRepo.saveExistingTestReadResults.mock.calls[0]![2] as { unread: unknown[] }).unread
    }
    expect(await unread(['e2e/login.spec.ts', 'e2e/pages/search.ts'])).toEqual([
      { partId: 'p-search', reason: "It uses e2e/pages/search.ts, which couldn't be found in the zip.", missingImport: 'e2e/pages/search.ts' },
    ])
    expect(await unread(['e2e/login.spec.ts'])).toEqual([{ partId: 'p-search', reason: 'It calls a helper that was not provided.' }])
    expect(await unread([])).toEqual([{ partId: 'p-search', reason: 'It calls a helper that was not provided.' }])
  })

  describe('when the model has no room for all the code', () => {
    const BIG = [
      { path: 'e2e/login.spec.ts', content: "import './big'\ntest('signs in', () => {})", encoding: 'utf8' },
      FILES[1],
      { path: 'e2e/big.ts', content: 'x'.repeat(10_000), encoding: 'utf8' },
    ]
    const progress = (partsDone: number) => ({ contentHash: 'v1', partIds: ['p-login', 'p-search'], partsDone, roundSize: 3 })
    const from = (partsDone: number) => appRepo.findReferenceDoc.mockResolvedValue({ workspaceId: 'ws-1', doc: { ...DOC, readProgress: progress(partsDone) } })
    const answer = (candidates: unknown[], unreadableParts: unknown[] = []) => proposer.proposeCandidates.mockResolvedValue({
      output: { candidates, backgroundContext: '' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test', unreadableParts,
    })
    const call = () => proposer.proposeCandidates.mock.calls[0]![0] as { partRound: unknown; extractedText: string }
    beforeEach(() => docFiles.listReferenceDocFiles.mockResolvedValue(BIG))

    it("asks what the proposer's model has room for, taking one of no known size for the least a proposer's model should take", async () => {
      vi.stubEnv('CANDIDATE_PROPOSER_MODEL', 'openai:the-proposers')
      vi.stubEnv('AUDITOR_MODEL', 'openai:another')
      await candidateProposerTransport.dispatch(row())
      vi.unstubAllEnvs()
      expect(model.inputRoomChars).toHaveBeenCalledWith('openai:the-proposers', AGENT_CAPABILITY_REQUIREMENTS.proposer.bar.minContextTokens)
    })

    it('takes the prompt each round carries off the room', async () => {
      docFiles.listReferenceDocFiles.mockResolvedValue(FILES)
      const code = FILES.reduce((n, f) => n + `\n### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``.length, 0)
      for (const [room, end] of [[code + frame(FILES) + 700, 2], [code + frame(FILES) + 699, 1]] as const) {
        vi.clearAllMocks()
        model.inputRoomChars.mockResolvedValue(room)
        model.promptLength.mockResolvedValue(700)
        await candidateProposerTransport.dispatch(row())
        expect(call()).toMatchObject({ partRound: { start: 0, end } })
      }
      expect(model.promptLength).toHaveBeenCalledWith({ filename: 'suite.zip', fixedParts: ['signs in', 'finds a grant'], partRound: expect.objectContaining({ start: 0 }) })
    })

    it('reads a test over the limit alone, marks it and its proposed test, and goes on from the test after it', async () => {
      answer([idea('Signs in', 0)])
      expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'continue' })
      expect(call()).toMatchObject({ partRound: { start: 0, end: 1 } })
      expect(call().extractedText).toContain('### e2e/big.ts\n(Left out')
      expect(call().extractedText).not.toContain('search.spec.ts')
      const saved = (cand.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<{ sourceTest: unknown }> }).candidates
      expect(saved.map(c => c.sourceTest)).toEqual([{ file: 'e2e/login.spec.ts', title: 'signs in', codeLeftOut: true }])
      expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ codeLeftOut: ['p-login'], codeComplete: [] })
      // The rounds that follow are still of three at most.
      expect(appRepo.saveReferenceDocReadProgress.mock.calls.at(-1)![2]).toMatchObject({ partsDone: 1, roundSize: 3 })

      vi.clearAllMocks()
      model.promptLength.mockResolvedValue(0)
      from(1)
      answer([idea('Finds a grant', 1)])
      expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
      expect(call()).toMatchObject({ partRound: { start: 1, end: 2 } })
      expect((cand.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<{ sourceTest: unknown }> }).candidates.map(c => c.sourceTest))
        .toEqual([{ file: 'e2e/search.spec.ts', title: 'finds a grant' }])
      expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ codeLeftOut: [], codeComplete: ['p-search'] })
    })

    it('says a refused test whose code was cut is too long, whatever the model says it lacked', async () => {
      answer([], [{ partIndex: 0, reason: 'It uses a file that is not provided.', needs: ['e2e/gone.ts', 'the form definitions'] }])
      await candidateProposerTransport.dispatch(row())
      expect(CODE_TOO_LONG_REASON).toBe('Its code is too long for the AI model to read all of it.')
      expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ unread: [{ partId: 'p-login', reason: CODE_TOO_LONG_REASON }], read: [], codeLeftOut: [], codeComplete: [] })
      expect((appRepo.saveExistingTestReadResults.mock.calls[0]![2] as { unread: object[] }).unread[0]).not.toHaveProperty('missingImport')
    })

    it('never asks the model for a test whose own file does not fit, and reads the rest', async () => {
      const long = [{ ...BIG[0]!, content: `${BIG[0]!.content}${' '.repeat(200)}` }, FILES[1]!]
      model.inputRoomChars.mockResolvedValue(100 + frame(long))
      docFiles.listReferenceDocFiles.mockResolvedValue(long)
      expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'continue' })
      expect(proposer.proposeCandidates).not.toHaveBeenCalled()
      expect(cand.upsertProposedCandidates).not.toHaveBeenCalled()
      expect(appRepo.saveExistingTestReadResults).toHaveBeenCalledWith('app-1', 'doc-1', { unread: [{ partId: 'p-login', reason: CODE_TOO_LONG_REASON }], read: [] })
      expect(appRepo.saveReferenceDocReadProgress.mock.calls.at(-1)![2]).toMatchObject({ partsDone: 1, roundSize: 3 })
      expect(appRepo.markReferenceDocExtracted).not.toHaveBeenCalled()

      vi.clearAllMocks()
      model.promptLength.mockResolvedValue(0)
      from(1)
      answer([idea('Finds a grant', 1)])
      expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
      expect(call()).toMatchObject({ partRound: { start: 1, end: 2 } })
    })

    it('finishes a read whose last test is too long to send, and one with no room at all, with no call', async () => {
      model.inputRoomChars.mockResolvedValue(-1)
      from(1)
      expect(await candidateProposerTransport.dispatch(row())).toEqual({ kind: 'sent' })
      expect(proposer.proposeCandidates).not.toHaveBeenCalled()
      expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ unread: [{ partId: 'p-search', reason: CODE_TOO_LONG_REASON }] })
      expect(appRepo.markReferenceDocExtracted).toHaveBeenCalledTimes(1)
    })

    it('saves nothing for a test too long to send when the document changed while it was read', async () => {
      model.inputRoomChars.mockResolvedValue(-1)
      appRepo.checkReferenceDocText.mockResolvedValue('changed')
      expect((await candidateProposerTransport.dispatch(row())).kind).not.toBe('continue')
      expect(appRepo.saveExistingTestReadResults).not.toHaveBeenCalled()
    })

    it('tries again with half the tests the round held, not half of the most', async () => {
      const names = ['a', 'b', 'c', 'd', 'e', 'f']
      const parts = names.map(n => ({ id: `p-${n}`, title: n, sourceTest: { file: `e2e/${n}.spec.ts`, block: 0, title: n } }))
      const readProgress = { contentHash: 'v1', partIds: parts.map(p => p.id), partsDone: 0, roundSize: 6 }
      appRepo.findReferenceDoc.mockResolvedValue({ workspaceId: 'ws-1', doc: { ...DOC, parts, readProgress } })
      docFiles.listReferenceDocFiles.mockResolvedValue(names.map(n => ({ path: `e2e/${n}.spec.ts`, content: 'x'.repeat(2_200), encoding: 'utf8' })))
      proposer.proposeCandidates.mockRejectedValue(new NoObjectGeneratedError({
        message: 'No object generated: the model did not return a response.',
        response: { id: 'r', timestamp: new Date(), modelId: 'm' },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        finishReason: 'length',
      } as ConstructorParameters<typeof NoObjectGeneratedError>[0]))
      await candidateProposerTransport.dispatch(row())
      expect(call()).toMatchObject({ partRound: { start: 0, end: 4 } })
      expect(appRepo.saveReferenceDocReadProgress.mock.calls.at(-1)![2]).toMatchObject({ partsDone: 0, roundSize: 2 })
    })
  })

  it('records nothing about the code of a proposed test a person edited, which keeps its own steps', async () => {
    cand.upsertProposedCandidates.mockResolvedValue({ inserted: 0, unchangedDuplicates: 2, candidateIds: ['c-edited', 'c-2'], keptAsEdited: ['c-edited'] })
    proposer.proposeCandidates.mockResolvedValue({
      output: { candidates: [idea('Signs in', 0), idea('Finds a grant', 1)], backgroundContext: '' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test',
    })
    await candidateProposerTransport.dispatch(row())
    expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ read: ['p-login', 'p-search'], codeLeftOut: [], codeComplete: ['p-search'] })
  })

  it('reads the saved files from the folder the zip held them in', async () => {
    appRepo.findReferenceDoc.mockResolvedValue({ workspaceId: 'ws-1', doc: { ...DOC, extractorVersion: 'playwright-suite@2', topFolder: 'tests' } })
    docFiles.listReferenceDocFiles.mockResolvedValue([
      { path: 'e2e/login.spec.ts', content: "import 'tests/e2e/pages/login'\ntest('signs in', () => {})", encoding: 'utf8' },
      FILES[1],
      { path: 'e2e/pages/login.ts', content: 'export const signIn = 1', encoding: 'utf8' },
    ])
    await candidateProposerTransport.dispatch(row())
    expect((proposer.proposeCandidates.mock.calls[0]![0] as { extractedText: string }).extractedText).toContain('### e2e/pages/login.ts')
  })
})

describe('a test that runs signed in and signed out', () => {
  const KEYED = [
    { ...PARTS[0]!, sourceKey: 'test:e2e/login.spec.ts#0' },
    PARTS[1]!,
    { ...PARTS[2]!, sourceKey: 'test:e2e/search.spec.ts#0' },
  ]
  const HALF = signedOutPartId('doc-1', 'test:e2e/login.spec.ts#0')
  const withParts = (parts: unknown[]) => appRepo.findReferenceDoc.mockResolvedValue({ workspaceId: 'ws-1', doc: { ...DOC, parts } })
  const answer = (candidates: unknown[], readExistingTests: unknown[]) => proposer.proposeCandidates.mockResolvedValue({
    output: { candidates, backgroundContext: '' }, modelId: 'm', refinerModelId: 'm', proposerVersion: 'v-test', readExistingTests,
  })
  const read = (more: Record<string, unknown> = {}) => ({ checks: [], checksIncomplete: false, ...more })
  const args = () => proposer.proposeCandidates.mock.calls[0]![0] as { splits: { mayBeTwo: ReadonlySet<number>; halves: ReadonlyMap<number, boolean> }; extractedText: string }
  const saved = () => (cand.upsertProposedCandidates.mock.calls[0]![0] as { candidates: Array<{ name: string; sourcePartId: string; sourceTest: { signsIn?: boolean; codeLeftOut?: boolean } }> }).candidates
  const first = (f: { mock: { invocationCallOrder: number[] } }) => f.mock.invocationCallOrder[0]!
  const SPLIT = [idea('Signs in (signed in)', 0), idea('Signs in (signed out)', 0)]
  const SPLIT_READ = [read({ signsIn: true, split: true }), read({ signsIn: false, split: false })]
  beforeEach(() => withParts(KEYED))

  it('gives the signed-out one of a part split this round its made id, saves it before the signed-in one, then adds its part', async () => {
    answer([...SPLIT, idea('Finds a grant', 1)], [...SPLIT_READ, read()])
    cand.upsertProposedCandidates.mockResolvedValue({ inserted: 3, unchangedDuplicates: 0, candidateIds: ['c-out', 'c-in', 'c-2'] })

    await candidateProposerTransport.dispatch(row())

    expect([...args().splits.mayBeTwo]).toEqual([0, 1])
    expect(args().splits.halves.size).toBe(0)
    expect(args().extractedText).toContain('"signs in". (may be two)')
    expect(saved().map(c => [c.name, c.sourcePartId, c.sourceTest.signsIn])).toEqual([
      ['Signs in (signed out)', HALF, false], ['Signs in (signed in)', 'p-login', true], ['Finds a grant', 'p-search', undefined],
    ])
    expect(appRepo.addSplitPart).toHaveBeenCalledTimes(1)
    expect(appRepo.addSplitPart).toHaveBeenCalledWith('app-1', 'doc-1', 'p-login', 'v1')
    expect(first(cand.upsertProposedCandidates)).toBeLessThan(first(appRepo.addSplitPart))
    expect(first(appRepo.addSplitPart)).toBeLessThan(first(appRepo.saveExistingTestReadResults))
    expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ read: [HALF, 'p-login', 'p-search'], codeComplete: [HALF, 'p-login', 'p-search'] })
  })

  it('asks a part that has a proposed test, whoever made it, for one, as today', async () => {
    cand.listReferencedPartIds.mockResolvedValue(new Set(['p-login']))

    await candidateProposerTransport.dispatch(row())

    expect([...args().splits.mayBeTwo]).toEqual([1])
    expect(args().extractedText).toContain('Part 0: in e2e/login.spec.ts, test number 1, "signs in".\n')
    expect(args().extractedText).toContain('Part 1: in e2e/search.spec.ts, test number 1, "finds a grant". (may be two)')
    expect(appRepo.addSplitPart).not.toHaveBeenCalled()
  })

  it('first adds the part a stop left out, with no model call, and then asks its signed-in half alone', async () => {
    cand.listReferencedPartIds.mockResolvedValue(new Set([HALF]))

    await candidateProposerTransport.dispatch(row())

    expect(appRepo.addSplitPart).toHaveBeenCalledTimes(1)
    expect(appRepo.addSplitPart).toHaveBeenCalledWith('app-1', 'doc-1', 'p-login', 'v1')
    expect(first(appRepo.addSplitPart)).toBeLessThan(first(proposer.proposeCandidates))
    expect([...args().splits.halves]).toEqual([[0, true]])
    expect([...args().splits.mayBeTwo]).toEqual([1])
    expect(args().extractedText).toContain('"signs in". Only as it runs signed in: give it one candidate')
  })

  it('reads both halves of a part split before, each in its state, with no part added', async () => {
    const half = { id: HALF, title: 'signs in (signed out)', sourceKey: 'test:e2e/login.spec.ts#0#signed-out', sourceTest: { file: 'e2e/login.spec.ts', block: 0, title: 'signs in', signedIn: false } }
    withParts([{ ...KEYED[0]!, sourceTest: { ...KEYED[0]!.sourceTest, signedIn: true } }, half, KEYED[2]!])
    cand.listReferencedPartIds.mockResolvedValue(new Set(['p-login', HALF]))
    answer([idea('Signs in (signed in)', 0), idea('Signs in (signed out)', 1)], [read({ signsIn: true }), read({ signsIn: false })])
    cand.upsertProposedCandidates.mockResolvedValue({ inserted: 0, unchangedDuplicates: 2, candidateIds: ['c-in', 'c-out'] })

    await candidateProposerTransport.dispatch(row())

    expect([...args().splits.halves]).toEqual([[0, true], [1, false]])
    expect([...args().splits.mayBeTwo]).toEqual([2])
    expect(args().extractedText).toContain('Only as it runs signed out')
    expect(saved().map(c => [c.sourcePartId, c.sourceTest.signsIn])).toEqual([['p-login', true], [HALF, false]])
    expect(appRepo.addSplitPart).not.toHaveBeenCalled()
  })

  it('records the code left out of a split test on both its halves', async () => {
    docFiles.listReferenceDocFiles.mockResolvedValue([
      { path: 'e2e/login.spec.ts', content: "import './big'\ntest('signs in', () => {})", encoding: 'utf8' },
      FILES[1]!,
      { path: 'e2e/big.ts', content: 'x'.repeat(10_000), encoding: 'utf8' },
    ])
    answer(SPLIT, SPLIT_READ)
    cand.upsertProposedCandidates.mockResolvedValue({ inserted: 2, unchangedDuplicates: 0, candidateIds: ['c-out', 'c-in'] })

    await candidateProposerTransport.dispatch(row())

    expect(saved().map(c => c.sourceTest.codeLeftOut)).toEqual([true, true])
    expect(appRepo.saveExistingTestReadResults.mock.calls[0]![2]).toMatchObject({ codeLeftOut: [HALF, 'p-login'], codeComplete: [] })
  })
})
