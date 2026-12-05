/**
 * The two import routes, and Undo of an import, over HTTP: the rights they
 * ask for, the upload and its passphrase, the size cap, each refusal of
 * the file in its own words, a blocked import, a production target, and
 * the audit row. The import's own work is a stand-in here: what it reads
 * and writes is covered by `importTests.integration.test.ts`.
 *
 * Real Mongo for the application and variant checks, the copy records
 * Undo reads and the audit rows. Probe-and-skip on local Mongo (27018);
 * runs in CI.
 */
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-import-routes'

const state = vi.hoisted(() => ({
  role: 'tester' as string,
  requested: [] as string[],
  maxPackedBytes: 1024 * 1024,
  opened: [] as Array<Record<string, unknown>>,
  openError: null as null | (() => Error),
  blocks: [] as unknown[],
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: (action: string) => {
    state.requested.push(action)
    return (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'casey@example.test', name: 'Casey Morgan', isSuperadmin: false } as never
      ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-a'
      ;(req as unknown as { workspaceRole: string }).workspaceRole = state.role
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
      next()
    }
  },
}))

// The import itself is a stand-in, recording what it was opened with.
vi.mock('@server/application/testCopy/importTests.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@server/application/testCopy/importTests.js')>()
  return {
    ...real,
    importLimits: () => ({ maxPackedBytes: state.maxPackedBytes, maxUnpackedBytes: 10 * 1024 * 1024 }),
    openImport: async (input: Record<string, unknown>) => {
      state.opened.push(input)
      if (state.openError) throw state.openError()
      return {
        about: {
          application: { id: 'app-laptop', name: 'Demo Shop' },
          variant: { id: 'var-local', name: 'Local' },
          exportedAt: '2026-11-20T12:00:00.000Z',
          ottotesterVersion: 'v1.2.3',
        },
        preview: async () => ({ blocks: state.blocks, newTests: [{ sourceId: 't-1', name: 'Place an order' }], heldBack: [] }),
        run: async (_person: unknown, copyId: string) => ({
          copyId, added: 1, replaced: 0, beforeVersion: 'abc123', addedTestCaseIds: ['n-1'], replacedTestCaseIds: [],
          heldBack: [{ name: 'Buy a gift card', reason: 'Its script is missing from the export.' }],
          addedSetIds: ['set-1'], addedLoginIds: ['login-1'],
        }),
      }
    },
  }
})

let available = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

let server: Server
let baseUrl = ''

beforeAll(async () => {
  if (!available) return
  const { default: router } = await import('@server/routes/testCases.js')
  const app = express()
  app.use(express.json())
  app.use('/api/test-cases', router)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  if (!available) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!available) return
  state.role = 'tester'
  state.maxPackedBytes = 1024 * 1024
  state.opened.length = 0
  state.openError = null
  state.blocks = []
  await mongoose.connection.db!.dropDatabase()
  const db = mongoose.connection.db!
  await db.collection('applications').insertOne({ _id: 'app-1' as never, workspaceId: 'ws-a', name: 'Demo Shop' })
  await db.collection('variants').insertMany([
    { _id: 'v-stg' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Staging', status: 'development', baseUrl: 'https://staging.acme.test' },
    { _id: 'v-prod' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Production', status: 'production', baseUrl: 'https://acme.test' },
  ])
})

/** POST an upload with its form fields. */
async function upload(p: string, fields: Record<string, string>, file: Buffer | null = Buffer.from('a zip')) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  if (file) form.append('file', new Blob([new Uint8Array(file)]), 'tests.zip')
  const res = await fetch(`${baseUrl}${p}`, { method: 'POST', body: form })
  return { status: res.status, body: await res.json() as any }
}

const PASSPHRASE = 'correct horse battery staple'
const auditRows = () => mongoose.connection.collection('auditEvents').find({}).toArray()

describe.skipIf(!available)('importing tests over the API', () => {
  it('asks for the rights its writes need: tests, Test Data and logins', () => {
    for (const right of ['testCases.write', 'testData.write', 'credentials.write']) {
      expect(state.requested).toContain(right)
    }
  })

  it('summarizes the import, opening the upload with the passphrase in the form', async () => {
    const res = await upload('/api/test-cases/app-1/import-to/v-stg/preview', { passphrase: PASSPHRASE })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ blocks: [], newTests: [{ name: 'Place an order' }] })
    expect(state.opened[0]).toMatchObject({
      workspaceId: 'ws-a', orgId: 'org-1', actorUserId: 'u-1', passphrase: PASSPHRASE,
      target: { _id: 'v-stg', name: 'Staging', status: 'development', baseUrl: 'https://staging.acme.test' },
    })
    expect(Buffer.from(state.opened[0]!.zip as Uint8Array).toString()).toBe('a zip')
    expect(await auditRows()).toEqual([])
  })

  it('imports, writing one audit row that names the export and never the passphrase', async () => {
    const res = await upload('/api/test-cases/app-1/import-to/v-stg', { passphrase: PASSPHRASE })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      copyId: expect.any(String), added: 1, replaced: 0, setsAdded: 1, loginsAdded: 1,
      heldBack: [{ name: 'Buy a gift card', reason: 'Its script is missing from the export.' }],
    })
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'testCases.imported', result: 'success', actorUserId: 'u-1', targetType: 'test_copy', targetId: res.body.copyId,
      meta: {
        targetVariantId: 'v-stg',
        export: { applicationId: 'app-laptop', applicationName: 'Demo Shop', variantId: 'var-local', variantName: 'Local', exportedAt: '2026-11-20T12:00:00.000Z', ottotesterVersion: 'v1.2.3' },
      },
      after: { addedTestCaseIds: ['n-1'], addedSetIds: ['set-1'], addedLoginIds: ['login-1'], heldBack: ['Buy a gift card'] },
    })
    expect(JSON.stringify(rows)).not.toContain(PASSPHRASE)
  })

  it('answers a blocked import with its blocks, in its own words, and no audit row', async () => {
    state.blocks = [{ kind: 'runGoing' }]
    const res = await upload('/api/test-cases/app-1/import-to/v-stg', { passphrase: PASSPHRASE })
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'The import is blocked', blocks: [{ kind: 'runGoing' }] })
    expect(await auditRows()).toEqual([])
  })

  it("needs a production variant's name typed", async () => {
    const refused = await upload('/api/test-cases/app-1/import-to/v-prod', { passphrase: PASSPHRASE })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('Type Production to confirm importing into it.')
    const done = await upload('/api/test-cases/app-1/import-to/v-prod', { passphrase: PASSPHRASE, confirmName: 'Production' })
    expect(done.status).toBe(200)
  })

  it('refuses with no file, and with no passphrase, before opening anything', async () => {
    const noFile = await upload('/api/test-cases/app-1/import-to/v-stg/preview', { passphrase: PASSPHRASE }, null)
    expect(noFile).toEqual({ status: 400, body: { error: 'Pick an export to import.' } })
    const noPassphrase = await upload('/api/test-cases/app-1/import-to/v-stg/preview', {})
    expect(noPassphrase).toEqual({ status: 400, body: { code: 'needsPassphrase', error: "Type the export's passphrase." } })
    expect(state.opened).toEqual([])
  })

  it('says a zip of Playwright tests goes to Add existing tests, with or without a passphrase, and opens nothing', async () => {
    const { default: JSZip } = await import('jszip')
    const zip = new JSZip()
    zip.file('suite/playwright.config.ts', 'export default {}\n')
    zip.file('suite/e2e/home.spec.ts', "import { test } from '@playwright/test'\n")
    const file = await zip.generateAsync({ type: 'nodebuffer' })
    const { PLAYWRIGHT_TESTS_NOT_AN_EXPORT } = await import('@server/application/testCopy/importTests.js')
    for (const fields of [{}, { passphrase: PASSPHRASE }] as Array<Record<string, string>>) {
      expect(await upload('/api/test-cases/app-1/import-to/v-stg/preview', fields, file))
        .toEqual({ status: 400, body: { code: 'playwrightTests', error: PLAYWRIGHT_TESTS_NOT_AN_EXPORT } })
    }
    expect(state.opened).toEqual([])
  })

  it('refuses an upload larger than MAX_TEST_IMPORT_MB before it is read', async () => {
    state.maxPackedBytes = 4
    const res = await upload('/api/test-cases/app-1/import-to/v-stg/preview', { passphrase: PASSPHRASE }, Buffer.alloc(64))
    expect(res.status).toBe(413)
    expect(res.body).toMatchObject({ code: 'tooLarge' })
    expect(state.opened).toEqual([])
  })

  it.each([
    ['a wrong passphrase', async () => new (await import('@server/application/testCopy/importTests.js')).WrongPassphraseError(), 400, 'wrongPassphrase', 'Wrong passphrase.'],
    ['a file that is not an export', async () => new (await import('@server/application/testCopy/importTests.js')).NotAnExportError(), 400, 'notAnExport', "This file isn't an OttoTester export."],
    ['an export that unpacks too large', async () => new (await import('@server/application/testCopy/importTests.js')).ExportTooLargeError(1024 * 1024), 413, 'tooLarge', 'This export unpacks to more than 1 MB, more than this install takes.'],
  ])('refuses %s in plain words', async (_label, make, status, code, error) => {
    const err = await make()
    state.openError = () => err
    const res = await upload('/api/test-cases/app-1/import-to/v-stg/preview', { passphrase: PASSPHRASE })
    expect(res).toEqual({ status, body: { code, error } })
  })

  it('refuses a variant of another app, or none, with one 404', async () => {
    expect((await upload('/api/test-cases/app-2/import-to/v-stg/preview', { passphrase: PASSPHRASE })).status).toBe(404)
    expect((await upload('/api/test-cases/app-1/import-to/v-nope/preview', { passphrase: PASSPHRASE })).status).toBe(404)
  })

  it('refuses to Undo an import that added Test Data for someone who may not change logins', async () => {
    const { TestCopy } = await import('@server/db/models/TestCopy.js')
    await TestCopy.collection.insertOne({
      _id: 'copy-1' as never, workspaceId: 'ws-a', applicationId: 'app-1', sourceVariantId: 'var-local', targetVariantId: 'v-stg',
      copiedByUserId: 'u-1', status: 'copied', beforeVersion: 'abc', addedTestCaseIds: [], createdSuiteIds: [], replaced: [],
      addedSetIds: ['set-1'], addedLoginIds: ['login-1'], finishedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    })
    state.role = 'reviewer'
    const res = await fetch(`${baseUrl}/api/test-cases/copies/copy-1/undo`, { method: 'POST' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe("Undoing this import removes the Test Data and logins it added, which your role can't change.")
    expect((await TestCopy.findById('copy-1').lean())!.status).toBe('copied')
  })
})
