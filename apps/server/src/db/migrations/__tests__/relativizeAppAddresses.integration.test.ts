/**
 * Real-Mongoose integration test for the relativizeSavedAppAddresses startup
 * pass: seed tests and plan steps saved with the variant's
 * full address, run it with the rewrite the server hands it, and check the
 * rows now name pages by path, a rollback copy was written for each changed
 * row only, and a second run changes nothing and copies nothing. The
 * download re-sync (`syncApplicationToMain`) is a spy; appRepo's own tests
 * cover it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'

const { syncSpy } = vi.hoisted(() => ({ syncSpy: vi.fn() }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  syncApplicationToMain: syncSpy,
}))

import { relativizeSavedAppAddresses, ROLLBACK_COLLECTION } from '../relativizeAppAddresses.js'
import { saveAppAddressesAsPaths } from '@server/application/scriptProcessing/index.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-relativize-app-addresses-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[relativizeSavedAppAddresses.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

/** The rewrite the server hands the pass (index.ts). */
const rewrite = (code: string, file: string, address: string) => saveAppAddressesAsPaths(code, file, [address]).code

const spec = (body: string) => `import { test, expect } from '@playwright/test'\ntest('x', async ({ page }) => {\n${body}\n})\n`

suite('relativizeSavedAppAddresses — real Mongoose', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await Promise.all([TestCase.init(), TestScript.init()])
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    const db = mongoose.connection.db!
    await Promise.all(['testcases', 'testscripts', 'applications', 'variants', ROLLBACK_COLLECTION].map(c => db.collection(c).deleteMany({})))
    syncSpy.mockReset()
    syncSpy.mockResolvedValue({ committed: true, sha: 'deadbeef' })
  })

  async function seed() {
    const db = mongoose.connection.db!
    await db.collection('applications').insertMany([
      { _id: 'app-a', name: 'App A', workspaceId: 'ws-1' },
      { _id: 'app-b', name: 'App B', workspaceId: 'ws-1' },
    ] as never)
    await db.collection('variants').insertMany([
      { _id: 'v-1', applicationId: 'app-a', workspaceId: 'ws-1', name: 'Local', baseUrl: 'https://site/basic/' },
      { _id: 'v-2', applicationId: 'app-b', workspaceId: 'ws-1', name: 'Other', baseUrl: 'https://other.site/' },
    ] as never)
    await db.collection('testcases').insertMany([
      {
        _id: 'tc-1', name: 'Search', file: 'tests/search.spec.ts', variantId: 'v-1', applicationId: 'app-a',
        mcpSteps: [
          { perform: 'Navigate to https://site/basic/search.', expect: [{ kind: 'url_matches', pattern: 'https://site/basic/search' }] },
          { perform: 'Click Search', expect: [{ kind: 'text_equals', target: 'the link', value: 'https://site/basic/help' }] },
        ],
        cleanupSteps: [{ perform: 'Open https://site/basic/saved and delete it', expect: [] }],
      },
      { _id: 'tc-fix', name: 'Sign in', file: 'tests/_fixtures/admin.spec.ts', type: 'fixture', role: 'Admin', variantId: 'v-1', applicationId: 'app-a', mcpSteps: [] },
      { _id: 'tc-lib', name: 'Login.gov', file: 'tests/_fixtures/applicant.spec.ts', type: 'fixture', sourceLibraryId: 'loginGov', variantId: 'v-1', applicationId: 'app-a', mcpSteps: [] },
      { _id: 'tc-new', name: 'Already paths', file: 'tests/new.spec.ts', variantId: 'v-1', applicationId: 'app-a', mcpSteps: [{ perform: 'Navigate to /search', expect: [] }] },
      { _id: 'tc-other', name: 'Other app', file: 'tests/o.spec.ts', variantId: 'v-2', applicationId: 'app-b', mcpSteps: [{ perform: 'Navigate to https://site/basic/search', expect: [] }] },
    ] as never)
    const base = { applicationId: 'app-a', variantId: 'v-1', createdByRunId: 'r-1' }
    await db.collection('testscripts').insertMany([
      { _id: 's-1', testCaseId: 'tc-1', name: 'Search', hash: 'h1', ...base, scriptCode: spec("  await page.goto('https://site/basic/search?q=1')\n  await expect(page).toHaveURL('https://site/basic/search?q=1')") },
      { _id: 's-fix', testCaseId: 'tc-fix', name: 'Sign in', hash: 'h2', ...base, scriptCode: spec("  await page.goto('https://site/basic/login')") },
      { _id: 's-lib', testCaseId: 'tc-lib', name: 'Login.gov', hash: 'h3', ...base, scriptCode: spec("  await page.goto('https://site/basic/')") },
      { _id: 's-sso', testCaseId: 'tc-1', name: 'Search copy', hash: 'h4', ...base, scriptCode: spec("  await page.goto('https://secure.login.gov/') // https://site/basic/") },
      { _id: 's-other', testCaseId: 'tc-other', name: 'Other app', hash: 'h5', applicationId: 'app-b', variantId: 'v-2', createdByRunId: 'r-1', scriptCode: spec("  await page.goto('https://site/basic/search')") },
    ] as never)
  }

  const db = () => mongoose.connection.db!
  const codeOf = async (id: string) => (await db().collection('testscripts').findOne({ _id: id as never }))?.scriptCode as string
  const caseOf = async (id: string) => db().collection('testcases').findOne({ _id: id as never })

  it("rewrites each variant's saved tests and steps against that variant's own address", async () => {
    await seed()
    const res = await relativizeSavedAppAddresses(rewrite)

    expect(await codeOf('s-1')).toContain("page.goto(appUrl('/search?q=1'))")
    expect(await codeOf('s-1')).toContain("toHaveURL(appUrl('/search?q=1'))")
    expect(await codeOf('s-1')).toContain("import { appUrl } from './app'")
    expect(await codeOf('s-fix')).toContain("import { appUrl } from '../app'")

    const tc = await caseOf('tc-1')
    expect(tc?.mcpSteps[0].perform).toBe('Navigate to /search.')
    expect(tc?.mcpSteps[0].expect[0]).toMatchObject({ kind: 'url_matches', pattern: '/search' })
    expect(tc?.mcpSteps[1].expect[0]).toMatchObject({ value: 'https://site/basic/help' })
    expect(tc?.cleanupSteps[0].perform).toBe('Open /saved and delete it')

    // Left alone: a library sign-in helper, another site in code and in a
    // comment, and another variant whose own address is different.
    expect(await codeOf('s-lib')).toContain("page.goto('https://site/basic/')")
    expect(await codeOf('s-sso')).toContain("page.goto('https://secure.login.gov/') // https://site/basic/")
    expect(await codeOf('s-other')).toContain("page.goto('https://site/basic/search')")
    expect((await caseOf('tc-other'))?.mcpSteps[0].perform).toBe('Navigate to https://site/basic/search')

    expect(res).toMatchObject({ scriptsRewritten: 2, casesRewritten: 1, appsResynced: 1, rollbackCollection: ROLLBACK_COLLECTION })
    const copies = await db().collection(ROLLBACK_COLLECTION).find({}).sort({ _id: 1 }).toArray()
    expect(copies.map(c => c._id)).toEqual(['case:tc-1', 'script:s-1', 'script:s-fix'])
    expect(copies.find(c => String(c._id) === 'script:s-1')?.oldScriptCode).toContain("page.goto('https://site/basic/search?q=1')")
    expect(copies.find(c => String(c._id) === 'case:tc-1')?.oldMcpSteps[0].perform).toBe('Navigate to https://site/basic/search.')
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy.mock.calls[0][0]).toMatchObject({ _id: 'app-a' })
  })

  it('changes nothing and copies nothing when it runs again', async () => {
    await seed()
    await relativizeSavedAppAddresses(rewrite)
    const after = await db().collection('testscripts').find({}).sort({ _id: 1 }).toArray()
    await db().collection(ROLLBACK_COLLECTION).deleteMany({})
    syncSpy.mockClear()

    const res = await relativizeSavedAppAddresses(rewrite)
    expect(res).toMatchObject({ scriptsRewritten: 0, casesRewritten: 0, appsResynced: 0, rollbackCollection: null })
    expect(await db().collection('testscripts').find({}).sort({ _id: 1 }).toArray()).toEqual(after)
    expect(await db().collection(ROLLBACK_COLLECTION).countDocuments({})).toBe(0)
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it('takes the address out of a regex, escaped or not, and reads no script of another site', async () => {
    await seed()
    const base = { applicationId: 'app-a', variantId: 'v-1', createdByRunId: 'r-1' }
    await db().collection('testscripts').insertMany([
      { _id: 's-escaped', testCaseId: 'tc-1', name: 'Escaped', hash: 'h6', ...base, scriptCode: spec(String.raw`  await expect(page).toHaveURL(/https:\/\/site\/basic\/search(\?|$)/)`) },
      { _id: 's-plain', testCaseId: 'tc-1', name: 'Plain', hash: 'h7', ...base, scriptCode: spec('  await expect(page).toHaveURL(new RegExp("https://site/basic/search"))') },
      { _id: 's-elsewhere', testCaseId: 'tc-1', name: 'Elsewhere', hash: 'h8', ...base, scriptCode: spec(String.raw`  await expect(page).toHaveURL(/https:\/\/login\.example\/basic/)`) },
    ] as never)
    const read: string[] = []
    const res = await relativizeSavedAppAddresses((code, file, address) => { read.push(code); return rewrite(code, file, address) })
    expect(await codeOf('s-escaped')).toContain(String.raw`toHaveURL(appUrl(/\/search(\?|$)/))`)
    expect(await codeOf('s-escaped')).toContain("import { appUrl } from './app'")
    expect(await codeOf('s-plain')).toContain('new RegExp(appUrl("/search"))')
    expect(read.some(code => code.includes('login\\.example'))).toBe(false)
    expect(res).toMatchObject({ scriptsRewritten: 4, scriptsLeft: 0 })
    expect((await db().collection(ROLLBACK_COLLECTION).findOne({ _id: 'script:s-escaped' as never }))?.oldScriptCode).toContain(String.raw`/https:\/\/site\/basic\/search(\?|$)/`)

    expect((await relativizeSavedAppAddresses(rewrite)).scriptsRewritten).toBe(0)
  })

  it('leaves a script the rewrite throws on as it is, rewrites the rest, says how many, and goes on', async () => {
    await seed()
    const before = await codeOf('s-1')
    const lines: string[] = []
    const res = await relativizeSavedAppAddresses((code, file, address) => {
      if (code === before) throw new Error('could not read it')
      return rewrite(code, file, address)
    }, (_level, msg) => lines.push(msg))
    expect(await codeOf('s-1')).toBe(before)
    expect(await codeOf('s-fix')).toContain('appUrl(')
    expect(res).toMatchObject({ scriptsRewritten: 1, scriptsLeft: 1, casesRewritten: 1 })
    expect(await db().collection(ROLLBACK_COLLECTION).countDocuments({ _id: 'script:s-1' as never })).toBe(0)
    expect(lines.join('\n')).toContain("left 1 script(s) it couldn't rewrite")
    expect(lines.join('\n')).not.toContain('site/basic')
  })
})
