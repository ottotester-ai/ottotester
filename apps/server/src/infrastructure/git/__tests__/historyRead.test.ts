/**
 * historyRead integration tests — same ephemeral-repo + mocked-models
 * fixture as appRepo.test.ts, focused on the read-side surface
 * (listHistoryForTestCase + readRevisionForTestCase + classifyPhase).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as os from 'os'
import * as path from 'path'
import * as fsp from 'fs/promises'

const state = vi.hoisted(() => ({
  applications: new Map<string, { _id: string; name: string; workspaceId: string }>(),
  testCases: [] as Array<Record<string, unknown>>,
  testScripts: [] as Array<Record<string, unknown>>,
}))

vi.mock('@server/db/models/index.js', () => {
  const Application = {
    findById(id: string) {
      return {
        lean: async () => state.applications.get(id) ?? null,
        select: () => ({ lean: async () => state.applications.get(id) ?? null }),
      }
    },
  }
  const TestCase = {
    find(filter: { applicationId: string }) {
      return {
        lean: async () => state.testCases.filter(tc => tc.applicationId === filter.applicationId),
      }
    },
  }
  const Workspace = {
    findById(_id: string) { return { select: () => ({ lean: async () => null }) } },
  }
  return { Application, TestCase, Workspace }
})

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByApplication: async (applicationId: string) =>
    state.testScripts.filter(s => s.applicationId === applicationId),
}))

// Each test's file carries its data link; these tests have none.
vi.mock('@server/domain/dataBindings/dataBindingRepository.js', () => ({
  findRowsByTestCaseIds: async () => [],
}))

import { simpleGit } from 'simple-git'
import * as appRepo from '@server/infrastructure/git/appRepo.js'
import { getRepoPath } from '@server/infrastructure/git/stateLayout.js'
import {
  classifyPhase,
  listHistoryForTestCase,
  readRevisionForTestCase,
} from '@server/infrastructure/git/historyRead.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

const APP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeffff0000'
const VARIANT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
let stateDir: string

beforeEach(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ottotester-history-'))
  process.env.OTTOTESTER_STATE_DIR = stateDir
  process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '0'
  state.applications.clear()
  state.testCases.length = 0
  state.testScripts.length = 0
})

afterEach(async () => {
  delete process.env.OTTOTESTER_STATE_DIR
  delete process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS
  await fsp.rm(stateDir, { recursive: true, force: true })
})

function seedApp(): { _id: string; name: string; workspaceId: string } {
  const app = { _id: APP_ID, name: 'Demo App', workspaceId: 'ws-1' }
  state.applications.set(app._id, app)
  return app
}

function addTestCase(overrides: Partial<Record<string, unknown>> = {}): void {
  state.testCases.push({
    _id: `tc-${state.testCases.length + 1}`,
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: APP_ID,
    variantId: VARIANT_ID,
    name: `Hist Test ${state.testCases.length + 1}`,
    description: '',
    workflow: '',
    intent: 'happy-path',
    categories: [],
    priority: 'P1',
    status: 'planned',
    mcpSteps: [{ perform: 'Visit page', expect: [{ kind: 'freeform', text: 'Loads' }] }],
    snapshots: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  })
}

function addTestScript(overrides: Partial<Record<string, unknown>> = {}): void {
  const name = (overrides.name as string | undefined) ?? `Hist Test ${state.testScripts.length + 1}`
  // Materialize only renders a script whose TestCase is live (it skips
  // orphans). Link the script to the same-named case by default so its spec
  // materializes; an explicit testCaseId override still wins.
  const testCaseId =
    (overrides.testCaseId as string | undefined) ?? state.testCases.find(tc => tc.name === name)?._id
  state.testScripts.push({
    _id: `s-${state.testScripts.length + 1}`,
    applicationId: APP_ID,
    variantId: VARIANT_ID,
    testCaseId,
    name,
    scriptCode: `import { test } from '@playwright/test'\ntest('one', async () => {})\n`,
    ...overrides,
  })
}

const ALICE = { kind: 'user', name: 'Alice', email: 'alice@example.com', userId: 'u1' } as const
const DAY_MS = 86_400_000

/** Rewrite the newest commit on main as if it was made `daysAgo` days ago.
 * Git takes commit times from the clock, so this is how a test makes an
 * earlier test's commits really be older, without waiting. The author
 * stays as it was, so the commit keeps its phase. */
async function backdateHead(daysAgo: number): Promise<void> {
  const when = new Date(Date.now() - daysAgo * DAY_MS).toISOString()
  await simpleGit({ baseDir: getRepoPath('noid-aaaaaaaa'), allowEnvironment: ['GIT_COMMITTER_DATE'] })
    .env('GIT_COMMITTER_DATE', when)
    .raw([
      '-c', 'user.name=ottotester-system', '-c', 'user.email=system@ottotester.local',
      'commit', '--amend', '--no-edit', '--allow-empty', `--date=${when}`,
    ])
}

/** The case this guards: a test made two changes two days ago and was
 * deleted, and a new test with the same name, so the same file, was
 * created now and changed once. Returns the new test and the shas of the
 * deleted test's commits on that file. */
async function seedReusedFileName(): Promise<{
  app: { _id: string; name: string; workspaceId: string }
  newTc: TestCaseRow
  oldShas: string[]
}> {
  const app = seedApp()
  await appRepo.initOnAppCreate(app)
  const name = 'Admin can add Casey Rivera'

  addTestCase({ _id: 'tc-old', name, createdAt: new Date(Date.now() - 3 * DAY_MS) })
  const oldTc = state.testCases[0] as unknown as TestCaseRow
  const oldShas: string[] = []
  for (const version of [1, 2]) {
    const { sha } = await appRepo.upsertCanonicalOnMain({
      app,
      testCase: oldTc,
      testScript: { scriptCode: `import { test } from '@playwright/test'\ntest('old v${version}', async () => {})\n` },
      reason: 'UI edit',
      commit: { author: ALICE, message: `old test, version ${version}` },
    })
    expect(sha).toBeDefined()
    await backdateHead(2)
  }
  await appRepo.removeCanonicalFromMain({ app, items: [oldTc], reason: 'UI delete' })
  await backdateHead(2)
  const g = simpleGit({ baseDir: getRepoPath('noid-aaaaaaaa') })
  const specPath = path.posix.join('tests', '_cases', VARIANT_ID, 'admin-can-add-casey-rivera.spec.ts')
  // Read the shas after backdating: amending gives each commit a new sha.
  oldShas.push(...(await g.raw(['log', '--format=%H', '--', specPath])).split('\n').filter(Boolean))
  state.testCases.length = 0

  addTestCase({ _id: 'tc-new', name })
  const newTc = state.testCases[0] as unknown as TestCaseRow
  await appRepo.upsertCanonicalOnMain({
    app,
    testCase: newTc,
    testScript: { scriptCode: `import { test } from '@playwright/test'\ntest('new v1', async () => {})\n` },
    reason: 'UI edit',
    commit: { author: ALICE, message: 'new test, version 1' },
  })

  // The two tests really share the file: plain git lists both tests'
  // commits on it, so the assertions below can't pass by checking nothing.
  const onPath = (await g.raw(['log', '--follow', '--format=%s', '--', specPath])).split('\n')
  expect(onPath).toEqual(expect.arrayContaining(['new test, version 1', 'old test, version 2', 'old test, version 1']))
  expect(oldShas).toHaveLength(3) // two edits and the delete

  return { app, newTc, oldShas }
}

describe('classifyPhase', () => {
  it.each([
    ['planner@ottotester.local',   'planner'],
    ['generator@ottotester.local', 'generator'],
    ['executor@ottotester.local',  'executor'],
    ['healer@ottotester.local',    'healer'],
    ['system@ottotester.local',    'system'],
    ['ui-edit@ottotester.local',   'manual-anon'],
    ['alice@example.com',          'manual'],
    ['',                           'manual'],
  ])('maps %s → %s', (email, expected) => {
    expect(classifyPhase(email)).toBe(expected)
  })

  it('treats an unknown phase prefix as manual', () => {
    expect(classifyPhase('unknownphase@ottotester.local')).toBe('manual')
  })
})

describe('listHistoryForTestCase', () => {
  it('returns [] when the per-app repo does not exist yet', async () => {
    const app = seedApp()
    addTestCase()
    const tc = state.testCases[0] as unknown as TestCaseRow
    const history = await listHistoryForTestCase(app, tc)
    expect(history).toEqual([])
  })

  it('filters out system-phase commits from the listed history', async () => {
    // System commits are run-lifecycle housekeeping ("run start:
    // from Mongo" bootstraps + finalize merges). They're noise from
    // the operator's perspective and would otherwise pile up across
    // runs. Confirm they don't surface in the listed history.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    addTestScript()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: '11111111-1111-1111-1111-111111111111',
    })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tc = state.testCases[0] as unknown as TestCaseRow

    // Sanity check: the raw git history must contain at least one
    // system-authored commit on these paths, so the filter assertion
    // below isn't true only because there is nothing to check. checkoutWorktree's bootstrap is
    // always the first such commit.
    const repoPath = getRepoPath('noid-aaaaaaaa')
    const raw = await simpleGit({ baseDir: repoPath }).raw([
      'log', '--all', '--follow', '--pretty=format:%ae',
      '--', path.posix.join('tests', '_cases', VARIANT_ID, 'hist-test-1.spec.ts'),
    ])
    const rawAuthors = raw.split('\n').map(l => l.trim()).filter(Boolean)
    expect(rawAuthors).toContain('system@ottotester.local')

    const history = await listHistoryForTestCase(app, tc)
    expect(history.every(h => h.phase !== 'system')).toBe(true)
  })

  it('classifies a generator-phase commit as "generator"', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-a', name: 'Initial case' })
    addTestScript({ name: 'Initial case' })
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: 'aaaaaaaa-1111-1111-1111-111111111111',
    })
    // Simulate the generator producing a new test case + spec by
    // appending to the mocked Mongo state, then committing the phase.
    // commitPhase re-serializes from Mongo, so the new files become a
    // staged change → real commit attributed to the generator phase.
    addTestCase({ _id: 'tc-b', name: 'New case from generator' })
    addTestScript({ name: 'New case from generator' })
    const result = await appRepo.commitPhase({ handle, phase: 'generator' })
    expect(result.committed).toBe(true)

    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    // Query history for the NEW test case (the one whose files the
    // generator wrote) — that's where the 'generator' commit will show.
    const newTc = state.testCases.find(tc => tc._id === 'tc-b') as unknown as TestCaseRow
    const history = await listHistoryForTestCase(app, newTc)
    const generator = history.find(h => h.phase === 'generator')
    expect(generator).toBeDefined()
    expect(generator!.authorEmail).toBe('generator@ottotester.local')
  })

  it('filters out planner-phase commits from the listed history', async () => {
    // Planner commits only touch .yaml; the spec-pane diff against
    // them would render no changes. Confirm they don't surface.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-p', name: 'Planner filter target' })
    addTestScript({ name: 'Planner filter target' })
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: 'eeeeeeee-1111-2222-3333-444444444444',
    })
    // Add a new TC so the planner phase has something to commit.
    addTestCase({ _id: 'tc-pp', name: 'Planner added case' })
    addTestScript({ name: 'Planner added case' })
    const planResult = await appRepo.commitPhase({ handle, phase: 'planner' })
    expect(planResult.committed).toBe(true)
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tc = state.testCases.find(t => t._id === 'tc-pp') as unknown as TestCaseRow

    // Sanity check first: the raw git history (before the listHistory
    // filter) must contain at least one planner-authored commit on
    // these paths, so `every(... !== 'planner')` isn't true only because there is nothing to check.
    const repoPath = getRepoPath('noid-aaaaaaaa')
    const raw = await simpleGit({ baseDir: repoPath }).raw([
      'log', '--all', '--follow', '--pretty=format:%ae',
      '--', path.posix.join('tests', '_cases', VARIANT_ID, 'planner-added-case.spec.ts'),
    ])
    const rawAuthors = raw.split('\n').map(l => l.trim()).filter(Boolean)
    expect(rawAuthors).toContain('planner@ottotester.local')

    const history = await listHistoryForTestCase(app, tc)
    // History may be empty for this fixture (the only commit that
    // touched the new test's files was the planner commit, which we
    // just filtered out). The contract under test is that nothing
    // planner-attributed surfaces — not that the list is non-empty.
    expect(history.every(h => h.phase !== 'planner')).toBe(true)
  })

  it('unions commits that touched .yaml OR .spec.ts (no double-counting)', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    addTestScript()

    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: '22222222-2222-2222-2222-222222222222',
    })
    await appRepo.commitPhase({ handle, phase: 'planner' })   // touches both
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    // UI edit with a real-user override — touches both files in one commit.
    const tc = state.testCases[0] as unknown as TestCaseRow
    await appRepo.upsertCanonicalOnMain({
      app,
      testCase: { ...tc, description: 'edited' } as unknown as TestCaseRow,
      testScript: { scriptCode: `import { test } from '@playwright/test'\ntest('edited', async () => {})\n` },
      reason: 'UI edit',
      commit: {
        author: { kind: 'user', name: 'Alice', email: 'alice@example.com', userId: 'u1' },
        message: 'manual tighten',
      },
    })

    const history = await listHistoryForTestCase(app, tc)
    const shaSet = new Set(history.map(h => h.fullSha))
    // No duplicate entries even though both files changed in the same commit.
    expect(shaSet.size).toBe(history.length)

    const top = history[0]
    expect(top.phase).toBe('manual')
    expect(top.authorName).toBe('Alice')
    expect(top.authorEmail).toBe('alice@example.com')
    expect(top.message).toBe('manual tighten')
  })

  it('returns all entries when most commits have empty bodies (parser regression)', async () => {
    // Reproduces the bug where the old `%x00%x00` record terminator
    // collided with the empty-body NUL: history past the first
    // body-less commit silently disappeared. We seed six commits, all
    // with bodyless subjects, and assert every one shows up.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-empty', name: 'Empty body parser' })
    addTestScript({ name: 'Empty body parser' })
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: 'cccccccc-1111-2222-3333-444444444444',
    })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tc = state.testCases[0] as unknown as TestCaseRow

    // Six successive UI edits with subject-only messages (no body).
    for (let i = 1; i <= 6; i++) {
      await appRepo.upsertCanonicalOnMain({
        app,
        testCase: { ...tc, description: `v${i}` } as unknown as TestCaseRow,
        testScript: { scriptCode: `export const v = ${i}\n` },
        reason: 'UI edit',
        commit: {
          author: { kind: 'user', name: 'Alice', email: 'alice@example.com', userId: 'u1' },
          message: `bodyless commit ${i}`,
        },
      })
    }

    const history = await listHistoryForTestCase(app, tc)
    const bodyless = history.filter(h => h.message.startsWith('bodyless commit'))
    expect(bodyless).toHaveLength(6)
    for (const entry of bodyless) {
      expect(entry.fullSha).toMatch(/^[0-9a-f]{40}$/)
      expect(entry.body).toBe('')
    }
  })

  it('captures commit body separately from subject', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    addTestScript()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: '33333333-3333-3333-3333-333333333333',
    })
    await appRepo.commitPhase({ handle, phase: 'generator' })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tc = state.testCases[0] as unknown as TestCaseRow
    await appRepo.upsertCanonicalOnMain({
      app,
      testCase: { ...tc, description: 'v2' } as unknown as TestCaseRow,
      testScript: { scriptCode: 'export const v = 2\n' },
      reason: 'UI edit',
      commit: {
        author: { kind: 'user', name: 'Bob', email: 'bob@example.com', userId: 'u2' },
        message: 'fix login\n\nthe redirect was flaking',
      },
    })

    const history = await listHistoryForTestCase(app, tc)
    expect(history[0].message).toBe('fix login')
    expect(history[0].body).toBe('the redirect was flaking')
  })

  it("leaves out a deleted test's commits when a new test reuses its file name", async () => {
    const { app, newTc } = await seedReusedFileName()
    const history = await listHistoryForTestCase(app, newTc)
    expect(history.map(h => h.message)).toEqual(['new test, version 1'])
  })

  it('keeps a commit made in the same second the test was created', async () => {
    // Git keeps whole seconds and the database keeps milliseconds. A test
    // created at .999 of a second whose first commit lands at .000 of that
    // second must still see that commit.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-sec', name: 'Same second' })
    const tc = state.testCases[0] as unknown as TestCaseRow
    const { sha } = await appRepo.upsertCanonicalOnMain({
      app,
      testCase: tc,
      testScript: { scriptCode: 'export const v = 1\n' },
      reason: 'UI edit',
      commit: { author: ALICE, message: 'first version' },
    })
    const epoch = Number(
      (await simpleGit({ baseDir: getRepoPath('noid-aaaaaaaa') }).raw(['show', '-s', '--format=%ct', sha!])).trim(),
    )
    const createdLate = { ...tc, createdAt: new Date(epoch * 1000 + 999) } as TestCaseRow

    const history = await listHistoryForTestCase(app, createdLate)
    expect(history.map(h => h.fullSha)).toEqual([sha])
    const rev = await readRevisionForTestCase(app, createdLate, sha!)
    expect(rev.scriptCode).toContain('export const v = 1')
  })

  it('cuts nothing when the test has no creation date', async () => {
    // A row without a usable date keeps the whole file history, as before:
    // hiding a test's own changes is the worse miss.
    const { app, newTc } = await seedReusedFileName()
    const undated = { ...newTc, createdAt: undefined } as unknown as TestCaseRow
    const history = await listHistoryForTestCase(app, undated)
    expect(history.map(h => h.message)).toEqual(
      expect.arrayContaining(['new test, version 1', 'old test, version 2', 'old test, version 1']),
    )
  })
})

describe('readRevisionForTestCase', () => {
  it('returns yaml + spec content at a specific sha', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-pre' })
    addTestScript()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: '44444444-4444-4444-4444-444444444444',
    })
    // Simulate the generator producing a new test case + spec by
    // appending to the mocked Mongo state, then committing. Otherwise
    // commitPhase is a no-op (bootstrap already captured everything),
    // and after filtering system commits history would be empty.
    addTestCase({ _id: 'tc-rev', name: 'Rev target' })
    addTestScript({
      name: 'Rev target',
      scriptCode: `import { test } from '@playwright/test'\ntest('v1', async () => {})\n`,
    })
    await appRepo.commitPhase({ handle, phase: 'generator' })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tc = state.testCases.find(t => t._id === 'tc-rev') as unknown as TestCaseRow
    const history = await listHistoryForTestCase(app, tc)
    expect(history.length).toBeGreaterThan(0)

    const rev = await readRevisionForTestCase(app, tc, history[0].fullSha)
    expect(rev.sha).toBe(history[0].fullSha)
    expect(rev.scriptCode).toContain("test('v1'")
    expect(rev.yamlContent).toContain('Rev target')
    // The file read into fields, for the restore dialog's comparison.
    expect(rev.plan?.format).toBe(1)
    expect(rev.plan?.fields).toMatchObject({ _id: 'tc-rev', name: 'Rev target' })
    expect(rev.plan?.firstFormatFields).toMatchObject({ name: 'Rev target', type: 'test' })
  })

  it('accepts a short sha prefix and returns the full sha back', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-pre' })
    addTestScript()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: '55555555-5555-5555-5555-555555555555',
    })
    addTestCase({ _id: 'tc-short', name: 'Short sha target' })
    addTestScript({ name: 'Short sha target' })
    await appRepo.commitPhase({ handle, phase: 'generator' })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tc = state.testCases.find(t => t._id === 'tc-short') as unknown as TestCaseRow
    const history = await listHistoryForTestCase(app, tc)
    const rev = await readRevisionForTestCase(app, tc, history[0].sha) // short sha
    expect(rev.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(rev.sha.startsWith(history[0].sha)).toBe(true)
  })

  it('throws "unknown sha" when sha is not in the repo', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    const tc = state.testCases[0] as unknown as TestCaseRow
    await expect(readRevisionForTestCase(app, tc, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'))
      .rejects.toThrow('unknown sha')
  })

  it("refuses a deleted test's commit when a new test reuses its file name", async () => {
    const { app, newTc, oldShas } = await seedReusedFileName()
    for (const sha of oldShas) {
      await expect(readRevisionForTestCase(app, newTc, sha)).rejects.toThrow('unknown sha')
      // A short prefix of the same commit gets the same answer.
      await expect(readRevisionForTestCase(app, newTc, sha.slice(0, 7))).rejects.toThrow('unknown sha')
    }
    // The new test's own commit still reads.
    const [own] = await listHistoryForTestCase(app, newTc)
    const rev = await readRevisionForTestCase(app, newTc, own.fullSha)
    expect(rev.scriptCode).toContain("test('new v1'")
  })

  it('throws "invalid sha format" on garbage input', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    const tc = state.testCases[0] as unknown as TestCaseRow
    await expect(readRevisionForTestCase(app, tc, 'not-a-sha!'))
      .rejects.toThrow('invalid sha format')
  })

  it('follows a rename when reading a pre-rename revision', async () => {
    // A test whose file was later moved (the flatten-folders migration is
    // the real case) must still show its old revisions. The listing already
    // crosses the rename via --follow; this guards that the CONTENT read
    // does too, instead of returning an empty pane for pre-move commits.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    // A pre-existing case so the bootstrap has something to materialize;
    // the rename target is added AFTER checkout so the generator phase is
    // what commits it (otherwise the bootstrap captures it and commitPhase
    // is a no-op).
    addTestCase({ _id: 'tc-pre' })
    addTestScript()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: VARIANT_ID,
      runId: '66666666-6666-6666-6666-666666666666',
    })
    addTestCase({
      _id: 'tc-rn',
      name: 'Rename target',
      file: 'tests/basic-search/rename-target.spec.ts',
    })
    addTestScript({
      name: 'Rename target',
      scriptCode: `import { test } from '@playwright/test'\ntest('v1-generated', async () => {})\n`,
    })
    await appRepo.commitPhase({ handle, phase: 'generator' })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const tcSub = state.testCases.find(t => t._id === 'tc-rn') as unknown as TestCaseRow
    const genSha = (await listHistoryForTestCase(app, tcSub))
      .find(h => h.phase === 'generator')?.fullSha
    expect(genSha).toBeDefined()

    // Move the spec + yaml to a flat path in a real commit — the shape of
    // the flatten-folders migration that broke this.
    const repoPath = getRepoPath('noid-aaaaaaaa')
    const g = simpleGit({ baseDir: repoPath })
    await g.raw(['checkout', '-f', 'main'])
    const subDir = path.posix.join('tests', '_cases', VARIANT_ID, 'basic-search')
    const flatDir = path.posix.join('tests', '_cases', VARIANT_ID)
    for (const ext of ['spec.ts', 'yaml']) {
      await g.raw([
        'mv',
        path.posix.join(subDir, `rename-target.${ext}`),
        path.posix.join(flatDir, `rename-target.${ext}`),
      ])
    }
    await g.raw([
      '-c', 'user.email=system@ottotester.local',
      '-c', 'user.name=ottotester-system',
      'commit', '-m', 'Reorganize test files into a flat folder',
    ])

    // The live test case now points at the flat path (what Mongo holds
    // post-migration), so canonicalRelpath resolves to the flat layout.
    const tcFlat = { ...tcSub, file: 'tests/rename-target.spec.ts' } as unknown as TestCaseRow

    // The listing still crosses the rename: the commit from before the
    // move was made after the test was created, so it stays.
    const listed = await listHistoryForTestCase(app, tcFlat)
    expect(listed.map(h => h.fullSha)).toContain(genSha)

    // Before the fix this returned scriptCode:null — the empty pane.
    const rev = await readRevisionForTestCase(app, tcFlat, genSha!)
    expect(rev.scriptCode).not.toBeNull()
    expect(rev.scriptCode).toContain("test('v1-generated'")
    expect(rev.yamlContent).toContain('Rename target')

    // A revision at/after the move still resolves via today's path (the
    // fallback branch), so current revisions stay unaffected.
    const flatHead = (await g.revparse(['HEAD'])).trim()
    const revHead = await readRevisionForTestCase(app, tcFlat, flatHead)
    expect(revHead.scriptCode).toContain("test('v1-generated'")
    // Pin the yaml sidecar on the post-move read too — both files must
    // resolve across the rename, not just the spec.
    expect(revHead.yamlContent).toContain('Rename target')
  })
})
