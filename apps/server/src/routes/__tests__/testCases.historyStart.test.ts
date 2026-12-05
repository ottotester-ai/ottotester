/**
 * A test's Version history starts when the test was created, checked
 * through the real routes against a real per-app git repo.
 *
 * The case: a test is deleted and a new test is written with the same
 * name, so both use the same file. The new test's history must not show
 * the deleted test's commits, and neither the revision read nor Restore
 * may reach them. The history reader's own tests cover the cut itself;
 * this suite pins that every door into a test's history goes through it,
 * Restore above all, because that one writes.
 *
 * Only the database is replaced. Git, the history reader and the routes
 * are real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'os'
import * as path from 'path'
import * as fsp from 'fs/promises'

const state = vi.hoisted(() => ({
  applications: new Map<string, { _id: string; name: string; workspaceId: string }>(),
  testCases: [] as Array<Record<string, unknown>>,
  script: null as null | { scriptCode: string; save: () => Promise<void> },
  syncCanonical: [] as unknown[][],
}))

// The copy-between-variants routes in this file are tested in
// testCaseCopy.integration.test.ts; here they stay out of the way.
vi.mock('@server/application/testCopy/copyTests.js', () => {
  class Refusal extends Error {}
  return {
    copiesForHistory: vi.fn(async () => new Map()),
    previewCopy: vi.fn(), copyTests: vi.fn(), undoCopy: vi.fn(),
    CopyBlockedError: Refusal, HistoryNotSavedError: Refusal, CopyRolledBackError: Refusal,
    CopyNotUndoableError: Refusal, CopyUndoInterruptedError: Refusal, CopyTooLargeError: Refusal,
  }
})
vi.mock('@server/domain/variants/variantRepository.js', () => ({}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({}))
vi.mock('@server/infrastructure/audit/index.js', () => ({ auditedAction: vi.fn(), AUDIT_ACTIONS: {}, AUDIT_TARGET_TYPES: {} }))
vi.mock('@server/db/models/index.js', () => {
  const Application = {
    findById(id: string) {
      const chain = {
        select: () => chain,
        lean: async () => state.applications.get(id) ?? null,
      }
      return chain
    },
  }
  const TestCase = {
    find(filter: { applicationId: string }) {
      return { lean: async () => state.testCases.filter(tc => tc.applicationId === filter.applicationId) }
    },
    findOne: () => ({ select: () => ({ lean: async () => null }) }),
  }
  const Workspace = {
    findById(_id: string) { return { select: () => ({ lean: async () => null }) } },
  }
  return { Application, TestCase, Workspace }
})

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findById: async (id: string) => state.testCases.find(tc => tc._id === id) ?? null,
    syncCanonicalById: async (...args: unknown[]) => { state.syncCanonical.push(args) },
  },
}))

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByApplication: async () => [],
  findByTestCaseOrId: async () => state.script,
  listByWorkspaceLean: vi.fn(),
  findByTestCaseOrIdLean: vi.fn(),
  deleteByVariant: vi.fn(),
  deleteByTestCaseId: vi.fn(),
}))

// The rest of the router's import surface, unused here. Mocked so loading
// the router pulls in no real database models.
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({ clearTestCaseIdsByScope: vi.fn() }))
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({ getCredentials: vi.fn(async () => []) }))
// Each test's file carries its data link; these tests have none.
vi.mock('@server/domain/dataBindings/dataBindingRepository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/dataBindings/dataBindingRepository.js')>()),
  findRowsByTestCaseIds: vi.fn(async () => []),
}))
vi.mock('@server/application/fixtures/runtime.js', () => ({
  composeCredentialEnv: vi.fn(() => ({})),
  applyFixtureLoginUrls: vi.fn(),
}))
vi.mock('@server/application/fixtures/service.js', () => ({
  getFixturePlans: vi.fn(async () => []),
  findSignInBlocksForTests: vi.fn(async () => []),
}))
vi.mock('@server/application/fixtures/signInPreflight.js', () => ({
  resolveSignInSetupRoles: vi.fn(async () => new Set<string>()),
  findSignInPreflightBlocks: vi.fn(() => []),
  canRetrySignInBlock: vi.fn(() => false),
}))
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'u1', email: 'alice@example.com', name: 'Alice',
    }
    next()
  }
  return { requirePermission: passthrough, requireWorkspacePermission: passthrough }
})

import { simpleGit } from 'simple-git'
import * as appRepo from '@server/infrastructure/git/appRepo.js'
import { getRepoPath } from '@server/infrastructure/git/stateLayout.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

const APP = { _id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeffff0000', name: 'Demo App', workspaceId: 'ws-1' }
const VARIANT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const NAME = 'Admin can add Casey Rivera'
const ALICE = { kind: 'user', name: 'Alice', email: 'alice@example.com', userId: 'u1' } as const
const NEW_SCRIPT = `import { test } from '@playwright/test'\ntest('new v1', async () => {})\n`

let server: ReturnType<typeof createServer> | null = null
let url = ''
let stateDir = ''

beforeAll(async () => {
  const mod = await import('@server/routes/testCases.js')
  const app: Express = express()
  app.use(express.json())
  // The real app sets the workspace above this router; the read routes
  // carry no permission gate of their own to set it.
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  })
  app.use('/api/test-cases', mod.default)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/test-cases`
})

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
})

beforeEach(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ottotester-history-start-'))
  process.env.OTTOTESTER_STATE_DIR = stateDir
  state.applications.clear()
  state.applications.set(APP._id, APP)
  state.testCases.length = 0
  state.syncCanonical.length = 0
  state.script = null
})

afterEach(async () => {
  delete process.env.OTTOTESTER_STATE_DIR
  await fsp.rm(stateDir, { recursive: true, force: true })
})

function testCaseRow(id: string, createdAt: Date): TestCaseRow {
  return {
    _id: id,
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: APP._id,
    variantId: VARIANT_ID,
    name: NAME,
    description: '',
    workflow: '',
    intent: 'happy-path',
    categories: [],
    priority: 'P1',
    status: 'planned',
    mcpSteps: [{ perform: 'Visit page', expect: [{ kind: 'freeform', text: 'Loads' }] }],
    snapshots: [],
    createdAt,
    updatedAt: createdAt,
  } as unknown as TestCaseRow
}

/** Rewrite the newest commit on main as if it was made two days ago. */
async function backdateHead(): Promise<void> {
  const when = new Date(Date.now() - 2 * 86_400_000).toISOString()
  await simpleGit({ baseDir: getRepoPath('noid-aaaaaaaa'), allowEnvironment: ['GIT_COMMITTER_DATE'] })
    .env('GIT_COMMITTER_DATE', when)
    .raw([
      '-c', 'user.name=ottotester-system', '-c', 'user.email=system@ottotester.local',
      'commit', '--amend', '--no-edit', '--allow-empty', `--date=${when}`,
    ])
}

/** The deleted test's one edit, two days old, then its delete; then the
 * new test, created now, with one edit of its own. Returns both shas. */
async function seed(): Promise<{ oldSha: string; newSha: string }> {
  await appRepo.initOnAppCreate(APP)
  const oldTc = testCaseRow('tc-old', new Date(Date.now() - 3 * 86_400_000))
  await appRepo.upsertCanonicalOnMain({
    app: APP,
    testCase: oldTc,
    testScript: { scriptCode: `import { test } from '@playwright/test'\ntest('old v1', async () => {})\n` },
    reason: 'UI edit',
    commit: { author: ALICE, message: 'old test, version 1' },
  })
  await backdateHead()
  const g = simpleGit({ baseDir: getRepoPath('noid-aaaaaaaa') })
  const oldSha = (await g.revparse(['HEAD'])).trim()
  await appRepo.removeCanonicalFromMain({ app: APP, items: [oldTc], reason: 'UI delete' })
  await backdateHead()

  const newTc = testCaseRow('tc-new', new Date())
  state.testCases.push(newTc as unknown as Record<string, unknown>)
  const { sha: newSha } = await appRepo.upsertCanonicalOnMain({
    app: APP,
    testCase: newTc,
    testScript: { scriptCode: NEW_SCRIPT },
    reason: 'UI edit',
    commit: { author: ALICE, message: 'new test, version 1' },
  })
  state.script = { scriptCode: NEW_SCRIPT, save: vi.fn(async () => {}) }
  return { oldSha, newSha: newSha! }
}

describe("a new test that reuses a deleted test's file name", () => {
  it("lists only the new test's commits in its Version history", async () => {
    await seed()
    const res = await fetch(`${url}/tc-new/history`)
    expect(res.status).toBe(200)
    const history = (await res.json()) as Array<{ message: string }>
    expect(history.map(h => h.message)).toEqual(['new test, version 1'])
  })

  it("answers 404 to a revision read of the deleted test's commit", async () => {
    const { oldSha, newSha } = await seed()
    expect((await fetch(`${url}/tc-new/revisions/${oldSha}`)).status).toBe(404)
    // The new test's own commit still reads, so the 404 is the cut.
    const own = await fetch(`${url}/tc-new/revisions/${newSha}`)
    expect(own.status).toBe(200)
    expect(((await own.json()) as { scriptCode: string }).scriptCode).toContain("test('new v1'")
  })

  it("answers 404 to a restore of the deleted test's commit and leaves the script alone", async () => {
    const { oldSha } = await seed()
    const res = await fetch(`${url}/tc-new/restore/${oldSha}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'restore: old version' }),
    })
    expect(res.status).toBe(404)
    expect(state.script!.scriptCode).toBe(NEW_SCRIPT)
    expect(state.script!.save).not.toHaveBeenCalled()
    expect(state.syncCanonical).toHaveLength(0)
  })

  it("still restores the new test's own commit", async () => {
    const { newSha } = await seed()
    state.script!.scriptCode = 'export const edited = 1\n'
    const res = await fetch(`${url}/tc-new/restore/${newSha}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'restore: first version' }),
    })
    expect(res.status).toBe(200)
    expect(state.script!.scriptCode).toContain("test('new v1'")
    expect(state.syncCanonical).toHaveLength(1)
  })
})
