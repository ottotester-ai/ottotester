/**
 * Video capture on run templates, against a real database.
 *
 * Two things a mocked model can't show. A choice saved through the edit
 * path has to come back when the template is opened again (the edit path
 * once dropped every per-kind field). And a template saved before the
 * setting existed is read without schema defaults by the run lookup, so
 * the field is simply absent there: the run start, not the schema, has to
 * turn that into "failures only".
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The run start also reads the variant, the app and the tests; those
// lookups are not what this file is about.
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: async () => ({
    _id: 'v-1', workspaceId: 'ws-1', applicationId: 'app-1', name: 'Prod',
    baseUrl: 'https://example.com', status: 'live', pathPrefix: '', browser: {},
  }),
  findWorkspaceIdById: async () => 'ws-1',
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findById: async () => ({ _id: 'app-1', name: 'Demo', workspaceId: 'ws-1' }),
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findIdsByApplication: async (_app: unknown, among?: string[]) => [...(among ?? [])],
    findIdsByVariant: async () => ['tc-a'],
  },
}))

const TEST_DB = 'ottotester-runtemplate-video-capture-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const KINDS = ['replay', 'generation', 'resume'] as const

describe.skipIf(!mongoReachable)('Video capture on run templates', () => {
  beforeEach(async () => {
    const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
    await RunTemplate.deleteMany({})
  })

  async function createTemplate(kind: (typeof KINDS)[number]) {
    const repo = await import('../runTemplateRepository.js')
    return repo.create({
      kind, workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1',
      name: `A ${kind} template`, isDefault: false, pool: 'manual',
    } as Parameters<typeof repo.create>[0])
  }

  it.each(KINDS)('a %s template keeps the saved choice when opened again', async (kind) => {
    const repo = await import('../runTemplateRepository.js')
    const created = await createTemplate(kind)
    expect((created as { captureVideo?: string }).captureVideo).toBe('on-failure')

    await repo.updateOneByIdInWorkspace(String(created._id), 'ws-1', { captureVideo: 'always' })
    const reopened = await repo.findOneByIdInWorkspace(String(created._id), 'ws-1')
    expect((reopened as { captureVideo?: string }).captureVideo).toBe('always')

    await repo.updateOneByIdInWorkspace(String(created._id), 'ws-1', { captureVideo: 'off' })
    const again = await repo.findById(String(created._id))
    expect((again as { captureVideo?: string }).captureVideo).toBe('off')
  })

  it.each(KINDS)('a %s template refuses a blank, null or unknown choice, as a one-off run does', async (kind) => {
    const repo = await import('../runTemplateRepository.js')
    const created = await createTemplate(kind)
    for (const bad of ['sometimes', '', null]) {
      await expect(repo.updateOneByIdInWorkspace(String(created._id), 'ws-1', { captureVideo: bad }), String(bad))
        .rejects.toThrow()
    }
    await expect(repo.create({
      kind, workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1',
      name: `Null ${kind}`, isDefault: false, pool: 'manual', captureVideo: null,
    } as unknown as Parameters<typeof repo.create>[0])).rejects.toThrow()
    const kept = await repo.findById(String(created._id))
    expect((kept as { captureVideo?: string }).captureVideo).toBe('on-failure')
  })

  it.each(KINDS)('an older %s template without the field keeps failures only', async (kind) => {
    const { buildRunRequest } = await import('@server/application/runs/buildRunRequest.js')
    const { writeRunConfig } = await import('@server/application/pipeline/runArtifacts.js')
    // Written straight to the collection, the way a row saved before the
    // setting looks: no captureVideo at all.
    const _id = randomUUID()
    await mongoose.connection.db!.collection<{ _id: string } & Record<string, unknown>>('runtemplates').insertOne({
      _id, kind, workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1',
      name: `Old ${kind}`, isDefault: false, pool: 'manual',
      playwrightTimeout: 30000, captureTrace: 'on-failure', logLevel: 'info', testDataMode: 'off',
      ...(kind === 'replay' ? { browser: 'chromium', healOnFailure: false, captureScreenshot: 'on-failure' } : {}),
      ...(kind === 'generation' ? { phases: ['plan', 'generate', 'execute', 'heal'], maxTestCases: 1 } : {}),
    })

    // The real run lookup: a lean read, so no schema default fills the gap.
    const repo = await import('../runTemplateRepository.js')
    expect(Object.keys((await repo.findById(_id))!)).not.toContain('captureVideo')

    const built = await buildRunRequest('run-old', { templateId: _id })
    expect(built.request.captureVideo).toBe('on-failure')

    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-capture-'))
    try {
      writeRunConfig(runDir, built.request, built.browserConfig, { groups: [], signIns: [] })
      const cfg = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf8')
      expect(cfg).toContain(`video: 'retain-on-failure'`)
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('a saved Always reaches the written config', async () => {
    const repo = await import('../runTemplateRepository.js')
    const { buildRunRequest } = await import('@server/application/runs/buildRunRequest.js')
    const { writeRunConfig } = await import('@server/application/pipeline/runArtifacts.js')
    const created = await createTemplate('replay')
    await repo.updateOneByIdInWorkspace(String(created._id), 'ws-1', { captureVideo: 'always' })

    const built = await buildRunRequest('run-always', { templateId: String(created._id) })
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-capture-'))
    try {
      writeRunConfig(runDir, built.request, built.browserConfig, { groups: [], signIns: [] })
      const cfg = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf8')
      expect(cfg).toContain(`video: 'on'`)
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })
})
