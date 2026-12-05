/**
 * The boot re-sweep rewrites each test's file through the same builder as
 * the full sync, so it keeps the test's data link. Before, it wrote the
 * file from the test alone, and every boot would have written the link out
 * of a file the full sync had put it in.
 *
 * Real Mongoose against a local Mongo, and a real git repository in a temp
 * folder: the builder reads the link from the database, and a mocked model
 * would only test the mock. Skipped when Mongo is unreachable, like the
 * other integration suites.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import mongoose from 'mongoose'
import { simpleGit } from 'simple-git'
import { Application } from '@server/db/models/Application.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { DataBinding } from '@server/db/models/DataBinding.js'
import { initOnAppCreate, resolveSlug } from '@server/infrastructure/git/appRepo.js'
import { getRepoPath } from '@server/infrastructure/git/stateLayout.js'
import { canonicalRelpath, parseTestCase } from '@server/infrastructure/git/serializers.js'
import { resweepCanonicalYaml } from '../resweepCanonicalYaml.js'

const TEST_DB = 'ottotester-resweep-canonical-yaml-integration'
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
const reachable = await probeMongo()
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[resweepCanonicalYaml.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const APP = { _id: 'app-resweep', name: 'Resweep App', workspaceId: 'ws-resweep' }
const VARIANT = 'variant-resweep'

describe.skipIf(!reachable)('resweepCanonicalYaml — real Mongoose and git', () => {
  let stateDir: string

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI)
  })
  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase()
      await mongoose.disconnect()
    }
  })
  beforeEach(async () => {
    stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'otto-resweep-'))
    process.env.OTTOTESTER_STATE_DIR = stateDir
    await Promise.all([Application.deleteMany({}), TestCase.deleteMany({}), DataBinding.deleteMany({})])
  })
  afterEach(async () => {
    delete process.env.OTTOTESTER_STATE_DIR
    await fsp.rm(stateDir, { recursive: true, force: true })
  })

  it('rewrites a file written before with its data link, once', async () => {
    await mongoose.connection.db!.collection('applications').insertOne(APP as never)
    await initOnAppCreate(APP)
    const tc = await TestCase.create({
      _id: 'tc-resweep', workspaceId: APP.workspaceId, planId: 'plan-1', applicationId: APP._id, variantId: VARIANT,
      name: 'Sign up', mcpSteps: [{ perform: 'Fill the form', expect: [] }], file: 'tests/sign-up.spec.ts',
    })
    await DataBinding.create({
      _id: 'link-resweep', workspaceId: APP.workspaceId, scriptId: 'script-1', testCaseId: tc._id, setId: 'set-1',
      fieldMappings: { email: 'Email' }, overrides: { email: true }, consumption: 'single-use',
    })

    // A file as the old writer left it: the test alone, no link.
    const repoPath = getRepoPath(await resolveSlug(APP))
    const rel = path.join('tests', '_cases', VARIANT, canonicalRelpath(tc.toObject(), 'yaml'))
    await fsp.mkdir(path.dirname(path.join(repoPath, rel)), { recursive: true })
    await fsp.writeFile(path.join(repoPath, rel), 'id: tc-resweep\nname: Sign up\n')
    const repo = simpleGit({ baseDir: repoPath })
    // CI has no git identity of its own; the app's commits set theirs.
    await repo.addConfig('user.email', 'test@example.com')
    await repo.addConfig('user.name', 'Test')
    await repo.add(['tests/_cases'])
    await repo.commit('old file')

    const first = await resweepCanonicalYaml()
    expect(first).toMatchObject({ filesRewritten: 1, appsCommitted: 1, appsErrored: 0 })
    const parsed = parseTestCase(fs.readFileSync(path.join(repoPath, rel), 'utf8'))
    expect(parsed.dataLink).toEqual({
      setId: 'set-1', fieldMappings: { email: 'Email' }, overrides: { email: true },
      consumption: 'single-use', archived: false,
    })
    expect(parsed.testCase.mcpSteps).toEqual([{ perform: 'Fill the form', expect: [], schemaVersion: 2 }])

    const second = await resweepCanonicalYaml()
    expect(second).toMatchObject({ filesRewritten: 0, appsCommitted: 0, appsErrored: 0 })
  })
})
