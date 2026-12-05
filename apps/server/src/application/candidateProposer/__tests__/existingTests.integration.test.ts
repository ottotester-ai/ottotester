/**
 * Existing Playwright tests as a source, against real Mongo: a zip of a
 * suite written for the pattern is previewed and added; the document
 * holds its tests as parts and its files in their own collection; the
 * zip doesn't count toward the 25 MB of uploads; deleting removes the
 * files. Proposed tests from it are matched by their part, not their
 * text: two identical tests stay two, a re-read updates, an edited one is
 * left as it is. A round's couldn't-read reasons, and the parts whose
 * code was cut, are saved on the parts, and a read on a model with more
 * room clears them.
 *
 * The read's queueing and the model's answers are replaced, so no model is
 * called. Skipped when local Mongo (27018) is unreachable; runs in CI.
 */
import mongoose from 'mongoose'
import { describe, expect, it, vi } from 'vitest'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter, configure } from '@zip.js/zip.js'

configure({ useWebWorkers: false })

vi.mock('@server/application/candidateProposer/enqueue.js', () => ({
  enqueueProposerForReferenceDoc: vi.fn(async () => undefined),
}))

const model = vi.hoisted(() => ({ room: 0, answer: vi.fn() }))
vi.mock('@server/application/agents/getModelCapabilities.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/agents/getModelCapabilities.js')>()),
  inputRoomChars: async () => model.room,
}))
vi.mock('../proposeCandidates.js', async importActual => ({
  ...(await importActual<typeof import('../proposeCandidates.js')>()),
  proposeCandidates: model.answer,
}))
vi.mock('@server/application/entitlement/index.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/entitlement/index.js')>()),
  entitlement: () => ({ requireCredits: async () => {}, allowedModelsForWorkspace: async () => undefined }),
}))
vi.mock('@server/domain/candidateTests/retrieval/embed.js', async importActual => ({
  ...(await importActual<object>()),
  tryEmbedCandidate: async () => null,
}))

const TEST_URI = 'mongodb://localhost:27018/ottotester-existing-tests-source'
let reachable = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
  reachable = true
} catch {
  try { await mongoose.disconnect() } catch { /* ignore */ }
}

const WS = 'ws-existing'
const APP = 'app-existing'

async function zipOf(files: Record<string, string>): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  for (const [name, body] of Object.entries(files)) await writer.add(`suite/${name}`, new Uint8ArrayReader(new TextEncoder().encode(body)))
  return writer.close()
}

const SUITE = {
  'playwright.config.ts': "import { defineConfig } from '@playwright/test'\nexport default defineConfig({ testDir: './e2e', projects: [{ name: 'desktop' }] })\n",
  'package.json': '{"name":"suite"}',
  '.env': 'TOKEN=x',
  'e2e/login.spec.ts': "import { test, expect } from '@playwright/test'\nimport { signIn } from './pages/login'\ntest('signs in', async ({ page }) => { await signIn(page); await expect(page).toHaveURL('/home') })\ntest('signs out', async () => {})\n",
  'e2e/pages/login.ts': 'export async function signIn(page: unknown) { return page }\n',
  'e2e/broken.spec.ts': "import { test } from '@playwright/test'\ntest('broken', async () => {\n",
}

if (!reachable) {
  describe.skip('existing tests as a source — real Mongo', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { afterAll, beforeEach, beforeAll } = await import('vitest')
  const { Application } = await import('@server/db/models/Application.js')
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const { ReferenceDocFile } = await import('@server/db/models/ReferenceDocFile.js')
  const { addExistingTests, previewExistingTests } = await import('../existingTests.js')
  const repo = await import('@server/domain/applications/applicationRepository.js')
  const files = await import('@server/domain/applications/referenceDocFiles.js')
  const { upsertProposedCandidates, updateCandidate, clearProposedForReferenceDoc, clearProposedForApplication } = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP, REFERENCE_DOC_TEXT_TOTAL_CAP } = await import('@server/db/models/Application.js')
  const { candidateProposerTransport } = await import('../transport.js')
  const { existingTestsPromptLength } = await import('../proposerPrompt.js')
  const { signedOutPartId } = await import('@server/domain/applications/documentParts.js')

  beforeAll(async () => {
    await CandidateTest.syncIndexes()
    await ReferenceDocFile.syncIndexes()
  })

  beforeEach(async () => {
    await Promise.all([Application.deleteMany({}), CandidateTest.deleteMany({}), ReferenceDocFile.deleteMany({})])
    await Application.create({ _id: APP, workspaceId: WS, name: 'Grants' })
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  const add = async (per: 'block' | 'file' = 'block') => (await addExistingTests({
    workspaceId: WS, applicationId: APP, userId: 'u-1', zip: await zipOf(SUITE), fileName: 'suite.zip', proposePer: per,
  })).doc

  describe('existing tests as a source — real Mongo', () => {
    it('previews the counts for each choice and saves nothing', async () => {
      expect(await previewExistingTests(await zipOf(SUITE))).toEqual({
        testFiles: 2, tests: 3, perBlock: 2, perFile: 1, cantPropose: 1, needsCheck: true, envFilesLeftOut: ['.env'],
      })
      const { 'e2e/broken.spec.ts': _broken, ...whole } = SUITE
      expect(await previewExistingTests(await zipOf(whole))).toEqual({
        testFiles: 1, tests: 2, perBlock: 2, perFile: 1, cantPropose: 0, needsCheck: false, envFilesLeftOut: ['.env'],
      })
      // Every test can be proposed, but an import was only taken for a package.
      expect(await previewExistingTests(await zipOf({ ...whole, 'e2e/pages/login.ts': "import 'lodash/fp'\nexport async function signIn(page: unknown) { return page }\n" })))
        .toMatchObject({ perBlock: 2, cantPropose: 0, needsCheck: true })
      // A config that can't be read, or none, hides no test, so it is nothing to check.
      const { 'playwright.config.ts': _config, ...noConfig } = whole
      for (const files of [noConfig, { ...whole, 'playwright.config.ts': 'export default defineConfig(makeConfig())\n' }]) {
        expect(await previewExistingTests(await zipOf(files))).toEqual({
          testFiles: 1, tests: 2, perBlock: 2, perFile: 1, cantPropose: 0, needsCheck: false, envFilesLeftOut: ['.env'],
        })
      }
      expect(await ReferenceDocFile.countDocuments()).toBe(0)
    })

    it("adds the document with its tests as parts tied to its text, and its kept files, never the .env", async () => {
      const doc = await add()
      const saved = (await repo.findReferenceDoc(APP, doc.id))!.doc
      expect(saved).toMatchObject({ contents: 'existing-tests', proposePer: 'block', mimeType: 'application/zip', partsContentHash: saved.contentHash })
      expect(saved.parts!.map(p => [p.title, p.sourceTest, p.unreadBy])).toEqual([
        ['e2e/broken.spec.ts', { file: 'e2e/broken.spec.ts' }, 'reader'],
        ['signs in', { file: 'e2e/login.spec.ts', block: 0, title: 'signs in' }, undefined],
        ['signs out', { file: 'e2e/login.spec.ts', block: 1, title: 'signs out' }, undefined],
      ])
      expect((await files.listReferenceDocFiles(doc.id)).map(f => f.path)).toEqual([
        'e2e/broken.spec.ts', 'e2e/login.spec.ts', 'e2e/pages/login.ts', 'package.json', 'playwright.config.ts',
      ])
      expect(saved).toMatchObject({ extractorVersion: 'playwright-suite@2', topFolder: 'suite' })
      expect(saved.importsUnsure).toBeUndefined()
    })

    it('keeps that an import may have been read wrongly, and the import a test lacks', async () => {
      const { doc } = await addExistingTests({
        workspaceId: WS, applicationId: APP, userId: 'u-1', fileName: 'suite.zip', proposePer: 'block',
        zip: await zipOf({
          ...SUITE,
          'e2e/pages/login.ts': "import 'lodash/fp'\nexport async function signIn(page: unknown) { return page }\n",
          'e2e/gone.spec.ts': "import { test } from '@playwright/test'\nimport '@/pages/gone'\ntest('needs it', async () => {})\n",
        }),
      })
      const saved = (await repo.findReferenceDoc(APP, doc.id))!.doc
      expect(saved.importsUnsure).toBe(true)
      expect(saved.parts!.find(p => p.title === 'needs it')).toMatchObject({
        unreadReason: "It uses @/pages/gone, which couldn't be found in the zip.", missingImport: '@/pages/gone', unreadBy: 'reader',
      })
    })

    it("doesn't count the zip toward the 25 MB of uploads, and deletes the files with the document and the app", async () => {
      const doc = await add()
      // An ordinary upload of almost the whole 25 MB still fits beside it.
      const big = {
        id: 'doc-big', filename: 'big.pdf', text: 'x', mimeType: 'application/pdf', sizeBytes: 1,
        originalSizeBytes: REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP - 1, contentHash: 'h', extractorVersion: 'unpdf@1',
        uploadedAt: new Date(), uploadedBy: 'u-1', source: 'user' as const,
      }
      await Application.updateOne({ _id: APP, 'referenceDocs.id': doc.id }, { $set: { 'referenceDocs.$.originalSizeBytes': 20 * 1024 * 1024 } })
      expect((await repo.pushReferenceDoc(APP, WS, big, REFERENCE_DOC_TEXT_TOTAL_CAP, REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP)).kind).toBe('ok')

      expect(await files.deleteReferenceDocFiles(doc.id)).toBe(5)
      await add()
      expect(await files.deleteReferenceDocFilesForApplication(APP)).toBe(5)
      expect(await ReferenceDocFile.countDocuments()).toBe(0)
    })

    it('matches a proposed test by its part: two identical tests stay two, a re-read updates, an edited one is left as it is', async () => {
      const doc = await add()
      const [, one, two] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      const same = { name: 'Signs in', description: 'Signs in and lands home', tags: [], intent: 'happy-path' as const,
        steps: [{ perform: 'Sign in', expect: [{ kind: 'freeform' as const, description: 'the home page shows' }] }] }
      const save = (name: string) => upsertProposedCandidates({
        workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1',
        candidates: [
          { ...same, name, sourcePartId: one!.id, sourceTest: { file: 'e2e/login.spec.ts', title: 'signs in' } },
          { ...same, name, sourcePartId: two!.id, sourceTest: { file: 'e2e/login.spec.ts', title: 'signs out' } },
        ],
      })
      const first = await save('Signs in')
      expect(first.inserted).toBe(2)
      expect(new Set(first.candidateIds).size).toBe(2)

      const again = await save('Signs in, read again')
      expect(again.candidateIds).toEqual(first.candidateIds)
      // Two tests with one name get the second its file's name, so the planner
      // can tell them apart: it links a pick to its test by name.
      expect((await CandidateTest.find({ referenceDocId: doc.id }).lean()).map(c => c.name)).toEqual(['Signs in, read again', 'Signs in, read again (login.spec.ts)'])

      await updateCandidate(first.candidateIds[0]!, { name: 'My own name' })
      await save('Signs in, third read')
      const names = (await CandidateTest.find({ referenceDocId: doc.id }).sort({ _id: 1 }).lean()).map(c => [c._id, c.name])
      expect(new Map(names as Array<[string, string]>).get(first.candidateIds[0]!)).toBe('My own name')
      expect(new Map(names as Array<[string, string]>).get(first.candidateIds[1]!)).toBe('Signs in, third read')
    })

    it("gives a proposed test a name no other proposed test in the app has, and keeps it on a re-read", async () => {
      const doc = await add()
      const [one] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      // An ordinary proposed test in the app, not made from an existing test.
      await upsertProposedCandidates({
        workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1',
        candidates: [{ name: 'Signs in', description: 'From a requirements document', tags: [], intent: 'happy-path' as const }],
      })
      const fromSuite = { name: 'Signs in', description: 'd', tags: [], intent: 'happy-path' as const, sourcePartId: one!.id, sourceTest: { file: 'e2e/login.spec.ts', title: 'signs in' } }
      const first = await upsertProposedCandidates({ workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1', candidates: [fromSuite] })
      const named = async () => (await CandidateTest.findById(first.candidateIds[0]).lean())!.name
      expect(await named()).toBe('Signs in (login.spec.ts)')
      // A re-read doesn't count the test's own saved name as taken.
      await upsertProposedCandidates({ workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@2', candidates: [{ ...fromSuite, name: 'Signs in again' }] })
      expect(await named()).toBe('Signs in again')
    })

    it('keeps its proposed tests through the clearing before a re-read, so a re-read updates the same ones', async () => {
      const doc = await add()
      const [, one] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      const proposed = { name: 'Signs in', description: 'd', tags: [], intent: 'happy-path' as const, sourcePartId: one!.id, sourceTest: { file: 'e2e/login.spec.ts', title: 'signs in' } }
      const first = await upsertProposedCandidates({ workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1', candidates: [proposed] })
      // An ordinary document's untouched idea is cleared as before.
      await CandidateTest.create({ _id: 'plain-1', workspaceId: WS, applicationId: APP, referenceDocId: 'doc-plain', name: 'Plain', description: 'd', source: 'proposed', contentHash: 'h-plain', proposerVersion: 'p@1', tags: [] })

      await clearProposedForReferenceDoc(APP, doc.id)
      await clearProposedForApplication(APP)
      expect(await CandidateTest.exists({ _id: 'plain-1' })).toBeNull()
      const again = await upsertProposedCandidates({ workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@2', candidates: [{ ...proposed, name: 'Signs in again' }] })
      expect(again.candidateIds).toEqual(first.candidateIds)
    })

    it('drops the old embedding when a re-read changes the text and the new embedding failed', async () => {
      const doc = await add()
      const [, one] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      const proposed = { name: 'Signs in', description: 'd', tags: [], intent: 'happy-path' as const, sourcePartId: one!.id, sourceTest: { file: 'e2e/login.spec.ts' } }
      const embedding = { vector: [0.1, 0.2], embeddingModel: 'emb', embeddingDimensions: 2, embeddedAt: new Date() }
      const { candidateIds: [id] } = await upsertProposedCandidates({ workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1', candidates: [{ ...proposed, embedding }] })
      await upsertProposedCandidates({ workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@2', candidates: [{ ...proposed, name: 'Signs in, changed', embedding: null }] })
      const row = await CandidateTest.findById(id).lean()
      expect(row).toMatchObject({ name: 'Signs in, changed', pendingEmbed: true })
      expect(row!.vector).toBeUndefined()
      expect(row!.embeddingModel).toBeUndefined()
    })

    it("saves the proposer's couldn't-read reasons, clears them when a later read proposes the test, and never touches the reader's", async () => {
      const doc = await add()
      const [broken, one] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      await repo.saveExistingTestReadResults(APP, doc.id, {
        unread: [{ partId: one!.id, reason: 'It builds its steps when it runs.' }, { partId: broken!.id, reason: 'not mine' }],
        read: [],
      })
      let parts = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      expect(parts.find(p => p.id === one!.id)).toMatchObject({ unreadReason: 'It builds its steps when it runs.', unreadBy: 'proposer' })
      expect(parts.find(p => p.id === broken!.id)!.unreadBy).toBe('reader')

      await repo.saveExistingTestReadResults(APP, doc.id, { unread: [], read: [one!.id, broken!.id] })
      parts = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      expect(parts.find(p => p.id === one!.id)!.unreadReason).toBeUndefined()
      expect(parts.find(p => p.id === broken!.id)!.unreadReason).toMatch(/can't be read/)
    })

    it("saves a file the proposer lacked and clears it with the reason, and marks the parts whose code was cut until a round has all of it", async () => {
      const doc = await add()
      const [, one, two] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      const part = async (id: string) => (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!.find(p => p.id === id)!
      await repo.saveExistingTestReadResults(APP, doc.id, {
        unread: [{ partId: one!.id, reason: "It uses e2e/fill, which couldn't be found in the zip.", missingImport: 'e2e/fill' }], read: [two!.id],
        codeLeftOut: [two!.id], codeComplete: [one!.id],
      })
      expect(await part(one!.id)).toMatchObject({ missingImport: 'e2e/fill', unreadBy: 'proposer' })
      expect((await part(one!.id)).codeLeftOut).toBeUndefined()
      expect((await part(two!.id)).codeLeftOut).toBe(true)

      // A reason with no file of its own drops the one saved before.
      await repo.saveExistingTestReadResults(APP, doc.id, { unread: [{ partId: one!.id, reason: 'It builds its steps when it runs.' }], read: [], codeLeftOut: [one!.id, two!.id], codeComplete: [] })
      expect((await part(one!.id)).missingImport).toBeUndefined()
      expect((await part(one!.id)).codeLeftOut).toBe(true)

      await repo.saveExistingTestReadResults(APP, doc.id, { unread: [], read: [one!.id, two!.id], codeLeftOut: [], codeComplete: [one!.id, two!.id] })
      expect((await part(one!.id)).unreadReason).toBeUndefined()
      expect((await part(one!.id)).codeLeftOut).toBeUndefined()
      expect((await part(two!.id)).codeLeftOut).toBeUndefined()
    })

    it('keeps that a proposed test was written without some of its code until it is written again from all of it, and on one a person edited', async () => {
      const doc = await add()
      const [, one, two] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      const save = (codeLeftOut: boolean) => upsertProposedCandidates({
        workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1',
        candidates: [one!, two!].map((p, k) => ({
          name: `Signs in ${k}`, description: 'd', tags: [], intent: 'happy-path' as const, sourcePartId: p.id,
          sourceTest: { file: 'e2e/login.spec.ts', title: p.title, ...(codeLeftOut ? { codeLeftOut: true } : {}) },
        })),
      })
      const { candidateIds } = await save(true)
      const cut = async () => Promise.all(candidateIds.map(async id => (await CandidateTest.findById(id).lean())!.sourceTest?.codeLeftOut))
      expect(await cut()).toEqual([true, true])
      await updateCandidate(candidateIds[0]!, { name: 'My own name' })
      expect((await save(false)).keptAsEdited).toEqual([candidateIds[0]])
      expect(await cut()).toEqual([true, undefined])
    })

    it("keeps the code behind a proposed test's results, its typed check whole, until a read writes it again, and on one a person edited", async () => {
      const doc = await add()
      const [, one, two] = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!
      const checks = [
        { words: 'The box is checked', code: 'expect(box).toBeChecked()', check: { kind: 'checked' as const, target: 'the box', value: true }, runs: 'always' as const },
        { words: 'The heading is in view', code: 'expect(heading).toBeInViewport()', runs: 'sometimes' as const },
        { words: 'The list shows', code: 'expect(list).toBeVisible()' },
      ]
      const save = (kept: object) => upsertProposedCandidates({
        workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1',
        candidates: [one!, two!].map((p, k) => ({
          name: `Signs in ${k}`, description: 'd', tags: [], intent: 'happy-path' as const, sourcePartId: p.id,
          sourceTest: { file: 'e2e/login.spec.ts', title: p.title, ...kept },
        })),
      })
      const { candidateIds } = await save({ checks, checksIncomplete: true, signsIn: false })
      const saved = async () => Promise.all(candidateIds.map(async id => (await CandidateTest.findById(id).lean())!.sourceTest))
      const first = { file: 'e2e/login.spec.ts', title: one!.title, checks, checksIncomplete: true, signsIn: false }
      expect(await saved()).toEqual([first, { ...first, title: two!.title }])
      await updateCandidate(candidateIds[0]!, { name: 'My own name' })
      await save({ checks: [], signsIn: true })
      expect(await saved()).toEqual([first, { file: 'e2e/login.spec.ts', title: two!.title, checks: [], signsIn: true }])
    })

    it('reads a suite too long for its model one test at a time, says why a test is not proposed, and proposes it on a model with more room', async () => {
      const long = (n: number) => `// ${'x'.repeat(n)}\n`
      const { doc } = await addExistingTests({
        workspaceId: WS, applicationId: APP, userId: 'u-1', fileName: 'suite.zip', proposePer: 'file',
        zip: await zipOf({
          'playwright.config.ts': SUITE['playwright.config.ts'],
          'package.json': '{"name":"suite"}',
          'e2e/a.spec.ts': "import { test } from '@playwright/test'\nimport './forms'\ntest('a', async () => {})\n",
          'e2e/b.spec.ts': "import { test } from '@playwright/test'\nimport './forms'\ntest('b', async () => {})\n",
          'e2e/c.spec.ts': "import { test } from '@playwright/test'\ntest('c', async () => {})\n",
          'e2e/d.spec.ts': `import { test } from '@playwright/test'\n${long(3_000)}test('d', async () => {})\n`,
          'e2e/forms.ts': long(2_500),
        }),
      })
      const rounds: Array<{ round: unknown; tests: string[] }> = []
      // Writes every test of its round, but for one whose form list was left out.
      model.answer.mockImplementation(async (input: { extractedText: string; partRound: { start: number; end: number }; fixedParts: string[] }) => {
        rounds.push({ round: input.partRound, tests: [...input.extractedText.matchAll(/^Part \d+: the whole file e2e\/(\w)/gm)].map(m => m[1]!) })
        const asked = Array.from({ length: input.partRound.end - input.partRound.start }, (_, k) => input.partRound.start + k)
        const refused = (i: number) => input.extractedText.includes('Left out') && input.fixedParts[i] === 'e2e/a.spec.ts'
        return {
          output: { candidates: asked.filter(i => !refused(i)).map(i => ({ name: input.fixedParts[i], description: 'd', intent: 'happy-path', tags: [], partIndex: i })), backgroundContext: '' },
          unreadableParts: asked.filter(refused).map(partIndex => ({ partIndex, reason: 'It uses a form list that is not provided.', needs: ['the form list'] })),
          modelId: 'm', refinerModelId: 'm', proposerVersion: 'p@1',
        }
      })
      const prompt = await existingTestsPromptLength({ filename: doc.filename, fixedParts: doc.parts!.map(p => p.title), partRound: { start: 0, end: 3 } })
      const read = async (room: number) => {
        model.room = prompt + room
        rounds.length = 0
        for (let i = 0; i < 10; i++) {
          const out = await candidateProposerTransport.dispatch({ _id: `job-${room}-${i}`, applicationId: APP, referenceDocId: doc.id, workspaceId: WS, attempts: 0 } as never)
          if (out.kind !== 'continue') return out.kind
        }
        return 'never ended'
      }
      const parts = async () => new Map((await repo.findReferenceDoc(APP, doc.id))!.doc.parts!.map(p => [p.title, { reason: p.unreadReason, by: p.unreadBy, cut: p.codeLeftOut, missing: p.missingImport }]))
      const proposed = async () => (await CandidateTest.find({ referenceDocId: doc.id }).sort({ 'sourceTest.file': 1 }).lean()).map(c => c.sourceTest)
      const tooLong = { reason: 'Its code is too long for the AI model to read all of it.', by: 'proposer', cut: undefined, missing: undefined }
      const whole = { reason: undefined, by: undefined, cut: undefined, missing: undefined }

      expect(await read(2_000)).toBe('sent')
      // Each too-long test alone, and no call for the one whose own file is too long.
      expect(rounds.map(r => [r.round, r.tests])).toEqual([
        [{ start: 0, end: 1 }, ['a']], [{ start: 1, end: 2 }, ['b']], [{ start: 2, end: 3 }, ['c']],
      ])
      expect(await parts()).toEqual(new Map<string, object>([
        ['e2e/a.spec.ts', tooLong], ['e2e/b.spec.ts', { ...whole, cut: true }], ['e2e/c.spec.ts', whole], ['e2e/d.spec.ts', tooLong],
      ]))
      expect(await proposed()).toEqual([{ file: 'e2e/b.spec.ts', codeLeftOut: true }, { file: 'e2e/c.spec.ts' }])

      expect(await read(100_000)).toBe('sent')
      expect(rounds.map(r => r.tests)).toEqual([['a', 'b', 'c'], ['d']])
      expect([...(await parts()).values()]).toEqual([whole, whole, whole, whole])
      expect(await proposed()).toEqual(['a', 'b', 'c', 'd'].map(n => ({ file: `e2e/${n}.spec.ts` })))
    })
  })

  describe('a test split for running signed in and signed out — real Mongo', () => {
    const idea = (name: string) => ({ name, description: 'd', intent: 'happy-path' as const, tags: [], partIndex: 0 })
    const answer = (candidates: object[], readExistingTests: object[]) => ({
      output: { candidates, backgroundContext: '' }, readExistingTests, modelId: 'm', refinerModelId: 'm', proposerVersion: 'p@1',
    })
    const read = (more: object) => ({ checks: [], checksIncomplete: false, ...more })
    const SPLIT = answer([idea('Signs in (signed in)'), idea('Signs in (signed out)')], [read({ signsIn: true, split: true }), read({ signsIn: false, split: false })])
    const SIGNED_IN_HALF = answer([idea('Signs in (signed in)')], [read({ signsIn: true })])
    const start = async () => {
      const doc = await add('file')
      const login = (await repo.findReferenceDoc(APP, doc.id))!.doc.parts!.find(p => p.sourceTest?.file === 'e2e/login.spec.ts')!
      return { doc, login, halfId: signedOutPartId(doc.id, login.sourceKey!) }
    }
    const readAll = async (docId: string) => {
      model.room = 1_000_000
      for (let i = 0; i < 5; i++) {
        const out = await candidateProposerTransport.dispatch({ _id: `job-${docId}-${i}`, applicationId: APP, referenceDocId: docId, workspaceId: WS, attempts: 0 } as never)
        if (out.kind !== 'continue') return out.kind
      }
      return 'never ended'
    }
    const partsOf = async (docId: string) => (await repo.findReferenceDoc(APP, docId))!.doc.parts!
    const proposedOf = async (docId: string) => new Map((await CandidateTest.find({ referenceDocId: docId }).lean()).map(c => [c.sourcePartId!, c]))
    const saveSignedOut = (docId: string, halfId: string) => upsertProposedCandidates({
      workspaceId: WS, applicationId: APP, referenceDocId: docId, proposerVersion: 'p@1',
      candidates: [{ name: 'Signs in (signed out)', description: 'd', tags: [], intent: 'happy-path', sourcePartId: halfId, sourceTest: { file: 'e2e/login.spec.ts', signsIn: false } }],
    })
    /** Both halves, each a part and a proposed test, the signed-out one right after the other. */
    const expectSplit = async (docId: string, loginId: string, halfId: string) => {
      const parts = await partsOf(docId)
      const at = parts.findIndex(p => p.id === loginId)
      expect(parts.filter(p => p.id === halfId)).toHaveLength(1)
      expect(parts[at]!.sourceTest).toMatchObject({ file: 'e2e/login.spec.ts', signedIn: true })
      expect(parts[at + 1]).toMatchObject({
        id: halfId, title: 'e2e/login.spec.ts (signed out)', origin: 'document', sourceKey: 'file:e2e/login.spec.ts#signed-out',
        sourceTest: { file: 'e2e/login.spec.ts', signedIn: false },
      })
      const proposed = await proposedOf(docId)
      expect(proposed.size).toBe(2)
      expect(proposed.get(loginId)!.sourceTest?.signsIn).toBe(true)
      expect(proposed.get(halfId)!.sourceTest?.signsIn).toBe(false)
      return proposed
    }

    it('keeps the part as the signed-in half and adds the signed-out one right after it, each with its proposed test', async () => {
      const { doc, login, halfId } = await start()
      model.answer.mockResolvedValue(SPLIT)
      expect(await readAll(doc.id)).toBe('sent')
      await expectSplit(doc.id, login.id, halfId)
      expect(model.answer.mock.calls.at(-1)![0].splits.mayBeTwo).toEqual(new Set([0]))
    })

    it('after a stop with only the signed-out test saved, adds its part with no model call and asks for the signed-in one alone, an edit kept', async () => {
      const { doc, login, halfId } = await start()
      const [outId] = (await saveSignedOut(doc.id, halfId)).candidateIds
      await updateCandidate(outId!, { name: 'My own signed-out name' })
      model.answer.mockImplementation(async (input: { splits: { mayBeTwo: Set<number>; halves: Map<number, boolean> } }) => {
        // The part was added before the call.
        expect((await partsOf(doc.id)).some(p => p.id === halfId)).toBe(true)
        expect([...input.splits.halves]).toEqual([[0, true]])
        expect(input.splits.mayBeTwo.size).toBe(0)
        return SIGNED_IN_HALF
      })
      expect(await readAll(doc.id)).toBe('sent')
      const proposed = await expectSplit(doc.id, login.id, halfId)
      expect(proposed.get(halfId)!._id).toBe(outId)
      expect(proposed.get(halfId)!.name).toBe('My own signed-out name')
    })

    it('after a stop with both tests saved, adds the part and keeps both tests, each under its own id', async () => {
      const { doc, login, halfId } = await start()
      const { candidateIds } = await upsertProposedCandidates({
        workspaceId: WS, applicationId: APP, referenceDocId: doc.id, proposerVersion: 'p@1',
        candidates: [
          { name: 'Signs in (signed out)', description: 'd', tags: [], intent: 'happy-path', sourcePartId: halfId, sourceTest: { file: 'e2e/login.spec.ts', signsIn: false } },
          { name: 'Signs in (signed in)', description: 'd', tags: [], intent: 'happy-path', sourcePartId: login.id, sourceTest: { file: 'e2e/login.spec.ts', signsIn: true } },
        ],
      })
      model.answer.mockResolvedValue(SIGNED_IN_HALF)
      expect(await readAll(doc.id)).toBe('sent')
      const proposed = await expectSplit(doc.id, login.id, halfId)
      expect([proposed.get(halfId)!._id, proposed.get(login.id)!._id]).toEqual(candidateIds)
    })

    it('after a stop between marking the part and adding the other, adds the other', async () => {
      const { doc, login, halfId } = await start()
      await saveSignedOut(doc.id, halfId)
      await Application.updateOne(
        { _id: APP },
        { $set: { 'referenceDocs.$[doc].parts.$[part].sourceTest.signedIn': true } },
        { arrayFilters: [{ 'doc.id': doc.id }, { 'part.id': login.id }] },
      )
      model.answer.mockResolvedValue(SIGNED_IN_HALF)
      expect(await readAll(doc.id)).toBe('sent')
      await expectSplit(doc.id, login.id, halfId)
    })

    it('adds the part once, tried again or twice at once, and leaves a deleted document as it is', async () => {
      const { doc, login, halfId } = await start()
      await saveSignedOut(doc.id, halfId)
      const added = await Promise.all([1, 2].map(() => repo.addSplitPart(APP, doc.id, login.id, doc.contentHash)))
      expect(added.filter(Boolean)).toHaveLength(1)
      expect(await repo.addSplitPart(APP, doc.id, login.id, doc.contentHash)).toBe(false)
      expect((await partsOf(doc.id)).filter(p => p.id === halfId)).toHaveLength(1)
      // Not on a changed text.
      expect(await repo.addSplitPart(APP, doc.id, login.id, 'another text')).toBe(false)

      await Application.updateOne({ _id: APP }, { $pull: { referenceDocs: { id: doc.id } } })
      expect(await repo.addSplitPart(APP, doc.id, login.id, doc.contentHash)).toBe(false)
      expect(await CandidateTest.countDocuments({ referenceDocId: doc.id })).toBe(1)
    })
  })
}
