/**
 * A script changed by hand never holds its variant's address: the route runs
 * the step every script is saved with, against real Mongo through the real
 * route and repositories. A sign-in helper from the library, whose stored
 * fingerprint is taken from its source, is saved as sent.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_URI = 'mongodb://localhost:27018/ottotester-script-address-route-test'
const WS = 'ws-1'

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const reachable = await probeMongo()

vi.mock('@server/infrastructure/auth/middleware.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  requireWorkspacePermission: () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: 'u-1', email: 'casey@example.test', name: 'Casey Morgan' } as never
    ;(req as unknown as { workspaceId: string }).workspaceId = WS
    next()
  },
}))
vi.mock('@server/infrastructure/git/appRepo.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), upsertCanonicalOnMain: vi.fn(async () => ({ committed: true })) }))

let server: Server
let base = ''
const col = (name: string) => mongoose.connection.db!.collection(name)

beforeAll(async () => {
  if (!reachable) return
  const app = express()
  app.use(express.json())
  app.use('/test-scripts', (await import('@server/routes/testScripts.js')).default)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/test-scripts`
}, 120_000)

afterAll(async () => {
  if (!reachable) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

const PLAIN = "await page.goto('https://site.example/basic/search')\nawait expect(page).toHaveURL(/https:\\/\\/site\\.example\\/basic\\/search(\\?|$)/)\n"
const spec = (body: string) => `import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => {\n${body}})\n`

beforeEach(async () => {
  if (!reachable) return
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({})
  await col('variants').insertMany([
    { _id: 'var-1', workspaceId: WS, applicationId: 'app-1', name: 'Dev', baseUrl: 'https://site.example/basic/' },
    { _id: 'var-2', workspaceId: 'ws-2', applicationId: 'app-2', name: 'Other', baseUrl: 'https://site.example/basic/' },
  ] as never)
  const script = (id: string, testCaseId: string, variantId = 'var-1') => ({ _id: id, workspaceId: WS, applicationId: 'app-1', variantId, testCaseId, name: id, scriptCode: '// old', hash: id, createdByRunId: 'run-0', createdAt: new Date(), updatedAt: new Date() })
  await col('testcases').insertMany([
    { _id: 'tc-1', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', name: 'Search', type: 'test', file: 'tests/search.spec.ts' },
    { _id: 'tc-sign-in', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', name: 'Sign in', type: 'fixture', file: 'tests/_fixtures/admin.spec.ts' },
    { _id: 'tc-library', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', name: 'Library', type: 'fixture', sourceLibraryId: 'loginGov', file: 'tests/_fixtures/lib.spec.ts' },
  ] as never)
  await col('testscripts').insertMany([script('s-1', 'tc-1'), script('s-sign-in', 'tc-sign-in'), script('s-library', 'tc-library'), script('s-foreign', 'tc-1', 'var-2')] as never)
})

const put = (id: string, body: unknown) => fetch(`${base}/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const codeOf = async (id: string) => (await col('testscripts').findOne({ _id: id as never }))?.scriptCode as string

describe.skipIf(!reachable)('a script changed by hand', () => {
  it("is saved without its variant's address, in a string and in a regex, with the import it needs", async () => {
    const res = await put('s-1', { scriptCode: spec(PLAIN) })
    expect(res.status).toBe(200)
    const code = await codeOf('s-1')
    expect(code).toContain("page.goto(appUrl('/search'))")
    expect(code).toContain(String.raw`toHaveURL(appUrl(/\/search(\?|$)/))`)
    expect(code).toContain("import { appUrl } from './app'")
    expect(code).not.toContain('site')
    expect(((await res.json()) as { scriptCode: string }).scriptCode).toBe(code)
  })

  it("imports from where its file is, for a sign-in step", async () => {
    await put('s-sign-in', { scriptCode: spec(PLAIN) })
    expect(await codeOf('s-sign-in')).toContain("import { appUrl } from '../app'")
  })

  it('is saved as sent: one with no address, a sign-in helper from the library, and one whose variant is not the workspace’s', async () => {
    const other = spec("await page.goto('https://login.example/x')\n")
    for (const [id, code] of [['s-1', other], ['s-library', spec(PLAIN)], ['s-foreign', spec(PLAIN)]] as const) {
      await put(id, { scriptCode: code })
      expect(await codeOf(id), id).toBe(code)
    }
  })

  it('keeps its code when only the name changes, and answers not found for no script', async () => {
    await put('s-1', { name: 'Search again' })
    expect(await codeOf('s-1')).toBe('// old')
    expect((await put('gone', { scriptCode: spec(PLAIN) })).status).toBe(404)
  })
})
