/**
 * appRepo integration tests — exercises the full lifecycle against
 * ephemeral git repos in os.tmpdir(). Mongoose models are mocked at
 * the module boundary; git operations are real. This is the highest-
 * confidence layer because it walks the actual `git worktree` and
 * `git merge` paths simple-git wraps.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'
import * as os from 'os'
import * as path from 'path'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import { simpleGit } from 'simple-git'

// Hoisted state — mutable in tests, read by the mocked models below.
const state = vi.hoisted(() => ({
  applications: new Map<string, { _id: string; name: string; workspaceId: string }>(),
  testCases: [] as Array<Record<string, unknown>>,
  testScripts: [] as Array<Record<string, unknown>>,
  dataLinks: [] as Array<Record<string, unknown> & { testCaseId: string; workspaceId: string }>,
  // A team's shared files, as the shared files repository returns them.
  sets: new Map<string, Record<string, unknown>>(),
  // Each variant's readable logins, one secret each.
  loginSecrets: new Map<string, string[]>(),
  // Each variant's logins that fail to decrypt, by name, as one saved under
  // another MASTER_KEY does.
  unreadableLogins: new Map<string, string[]>(),
  // Variant or Set ids whose read fails as a whole.
  unreadable: new Set<string>(),
  secretReads: 0,
  caseReads: 0,
}))

vi.mock('@server/db/models/index.js', () => {
  const Application = {
    findById(id: string) {
      return {
        lean: async () => state.applications.get(id) ?? null,
        select: () => ({
          lean: async () => state.applications.get(id) ?? null,
        }),
      }
    },
  }
  const TestCase = {
    find(filter: { applicationId: string }) {
      state.caseReads += 1
      return {
        lean: async () => state.testCases.filter(tc => tc.applicationId === filter.applicationId),
      }
    },
    async distinct(field: string, filter: { _id: { $in: string[] } }) {
      return [...new Set(state.testCases.filter(tc => filter._id.$in.includes(String(tc._id))).map(tc => tc[field]))]
    },
  }
  const Workspace = {
    findById(_id: string) {
      return {
        select: () => ({ lean: async () => null }),
      }
    },
  }
  return { Application, TestCase, Workspace }
})

// appRepo loads scripts via the testScripts repo (not the
// model directly). Mock the repo to satisfy its `findByApplication`
// contract while keeping the test's hoisted state authoritative.
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByApplication: async (applicationId: string) =>
    state.testScripts.filter(s => s.applicationId === applicationId),
}))

// Each test's file carries its data link, which the shared builder reads
// through the link repository.
vi.mock('@server/domain/dataBindings/dataBindingRepository.js', () => ({
  findRowsByTestCaseIds: async (workspaceId: string, ids: readonly string[]) =>
    state.dataLinks.filter(l => l.workspaceId === workspaceId && ids.includes(l.testCaseId)),
  listForSet: async (workspaceId: string, setId: string) =>
    state.dataLinks.filter(l => l.workspaceId === workspaceId && l.setId === setId),
}))

// A planned value equal to one of the test's secrets is left out of its
// file: its Set's secret values and its variant's login secrets.
vi.mock('@server/domain/testDataSets/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/testDataSets/index.js')>()),
  findById: async (workspaceId: string, setId: string) => {
    state.secretReads += 1
    if (state.unreadable.has(setId)) throw new Error('connection reset while reading the Set')
    const set = state.sets.get(setId)
    return set && set.workspaceId === workspaceId ? set : null
  },
}))
vi.mock('@server/domain/credentials/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/credentials/index.js')>()),
  // The real `credentialSecretValues` takes the secrets from these logins.
  getCredentialsEachRead: async (variantId: string) => {
    state.secretReads += 1
    if (state.unreadable.has(variantId)) throw new Error('connection reset while reading the logins')
    return {
      credentials: (state.loginSecrets.get(variantId) ?? []).map((password, i) => ({
        id: `login-${i}`, roles: [`Role ${i}`], steps: [{ name: 'default', method: 'basic', username: 'u', password }],
      })),
      unreadable: state.unreadableLogins.get(variantId) ?? [],
    }
  },
}))

// The sweep looks up per-org retention first. With no apps it uses the
// environment's retention, so the sweep tests need no database.
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  listAllForSweep: async () => [],
}))

// The real module, with `unlink` wrapped so one test can make removing a
// link fail. Every other call goes straight through.
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>()
  return { ...real, default: real, unlink: vi.fn(real.unlink) }
})

// Import after mocks so the modules read the mocked module graph.
import * as appRepo from '@server/infrastructure/git/appRepo.js'
import { getLiveRunsRoot, getRepoPath } from '@server/infrastructure/git/stateLayout.js'
import { parseTestCase, parseTestDataSet } from '@server/infrastructure/git/serializers.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'

let stateDir: string

beforeEach(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ottotester-apprepo-'))
  process.env.OTTOTESTER_STATE_DIR = stateDir
  process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '0'
  state.applications.clear()
  state.testCases.length = 0
  state.testScripts.length = 0
  state.dataLinks.length = 0
  state.sets.clear()
  state.loginSecrets.clear()
  state.unreadableLogins.clear()
  state.unreadable.clear()
  state.secretReads = 0
  state.caseReads = 0
})

afterEach(async () => {
  // Live checkouts are outside the state folder, in one of its own.
  await fsp.rm(getLiveRunsRoot(), { recursive: true, force: true })
  delete process.env.OTTOTESTER_STATE_DIR
  delete process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS
  await fsp.rm(stateDir, { recursive: true, force: true })
})

function seedApp(): { _id: string; name: string; workspaceId: string } {
  const app = { _id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeffff0000', name: 'Demo App', workspaceId: 'ws-1' }
  state.applications.set(app._id, app)
  return app
}

function addTestCase(overrides: Partial<Record<string, unknown>> = {}): void {
  state.testCases.push({
    _id: `tc-${state.testCases.length + 1}`,
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeffff0000',
    variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    name: `Test ${state.testCases.length + 1}`,
    description: '',
    workflow: '',
    intent: 'happy-path',
    categories: [],
    priority: 'P1',
    status: 'planned',
    mcpSteps: [{ perform: 'Visit page', expect: ['Loads'] }],
    snapshots: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  })
}

function addTestScript(overrides: Partial<Record<string, unknown>> = {}): void {
  const name = (overrides.name as string | undefined) ?? `Test ${state.testScripts.length + 1}`
  // Materialize only renders a script whose TestCase is live (it skips
  // orphans). Link the script to the same-named case by default so its spec
  // materializes; an explicit testCaseId override still wins.
  const testCaseId =
    (overrides.testCaseId as string | undefined) ?? state.testCases.find(tc => tc.name === name)?._id
  state.testScripts.push({
    _id: `s-${state.testScripts.length + 1}`,
    applicationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeffff0000',
    variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    testCaseId,
    name,
    scriptCode: `import { test } from '@playwright/test'\ntest('one', async () => {})\n`,
    ...overrides,
  })
}

describe('initOnAppCreate', () => {
  it('creates a repo with .gitignore + README + bootstrap commit', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)

    // v2 id-only slug: <orgId8>-<appId8>. Mocked Workspace.findById
    // returns null so orgId resolves empty → 'noid' placeholder; appId
    // first 8 hex chars = 'aaaaaaaa'. See canonicalNames.ts (v2).
    const expectedSlug = 'noid-aaaaaaaa'
    const repoPath = getRepoPath(expectedSlug)
    expect(fs.existsSync(path.join(repoPath, '.git'))).toBe(true)
    expect(fs.existsSync(path.join(repoPath, '.gitignore'))).toBe(true)
    expect(fs.existsSync(path.join(repoPath, 'README.md'))).toBe(true)

    const log = await simpleGit({ baseDir: repoPath }).log()
    expect(log.total).toBe(1)
    expect(log.latest?.message).toContain('init')
  })

  it('is idempotent on re-invocation', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    await appRepo.initOnAppCreate(app)
    const repoPath = getRepoPath('noid-aaaaaaaa')
    const log = await simpleGit({ baseDir: repoPath }).log()
    expect(log.total).toBe(1)
  })
})

describe('checkoutWorktree + commitPhase + finalizeSuccessfulRun', () => {
  it('runs the happy path: bootstrap → run start → phase commits → merge to main', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    addTestScript()

    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '11111111-1111-1111-1111-111111111111',
    })

    expect(fs.existsSync(handle.worktreePath)).toBe(true)
    expect(fs.existsSync(path.join(handle.worktreePath, 'tests', '_cases', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'test-1.yaml'))).toBe(true)
    expect(fs.existsSync(path.join(handle.worktreePath, 'tests', '_cases', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'test-1.spec.ts'))).toBe(true)
    // The human-readable Markdown doc materializes alongside _cases.
    expect(fs.existsSync(path.join(handle.worktreePath, 'tests', '_docs', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'test-1.md'))).toBe(true)

    // Phase commits — plan adds a snapshot row, generator writes a script.
    addTestCase({ _id: 'tc-2', name: 'Test 2', mcpSteps: [{ perform: 'Click', expect: ['OK'] }] })
    const planResult = await appRepo.commitPhase({ handle, phase: 'planner' })
    expect(planResult.committed).toBe(true)

    addTestScript({ name: 'Test 2', scriptCode: `import { test } from '@playwright/test'\ntest('two', async () => {})\n` })
    const genResult = await appRepo.commitPhase({ handle, phase: 'generator' })
    expect(genResult.committed).toBe(true)

    // No-op phase — no Mongo state changed since last commit.
    const empty = await appRepo.commitPhase({ handle, phase: 'executor' })
    expect(empty.committed).toBe(false)

    // Simulate Playwright artifacts in the worktree's output folder, then finalize.
    await fsp.mkdir(path.join(runOutputDir(handle.worktreePath), 'test-results'), { recursive: true })
    await fsp.writeFile(path.join(runOutputDir(handle.worktreePath), 'test-results', 'note.txt'), 'hi')

    await appRepo.relocateArtifacts(handle)
    expect(fs.existsSync(path.join(handle.artifactsPath, 'test-results', 'note.txt'))).toBe(true)
    expect(fs.existsSync(path.join(runOutputDir(handle.worktreePath), 'test-results'))).toBe(false)

    const { mergeSha } = await appRepo.finalizeSuccessfulRun(handle)
    expect(mergeSha).toMatch(/^[a-f0-9]{40}$/)
    // Worktree gone, run tag present, branch deleted.
    expect(fs.existsSync(handle.worktreePath)).toBe(false)
    const repo = simpleGit({ baseDir: handle.repoPath })
    const tags = await repo.tags()
    expect(tags.all).toContain('run-11111111-1111-1111-1111-111111111111')
    const branches = await repo.branchLocal()
    expect(branches.all).not.toContain('run-11111111-1111-1111-1111-111111111111')
    // Phase author identities preserved on main's history.
    const log = await repo.log()
    const authors = log.all.map(l => l.author_name)
    expect(authors).toContain('ottotester-planner')
    expect(authors).toContain('ottotester-generator')
    // The doc reached main via the merge and reads like the UI.
    const mainDoc = path.join(handle.repoPath, 'tests', '_docs', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'test-1.md')
    expect(fs.existsSync(mainDoc)).toBe(true)
    expect(await fsp.readFile(mainDoc, 'utf8')).toContain('# Test 1')
  })

  it('writes docs for real tests only — fixtures get no _docs entry', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase() // 'Test 1' — a real test
    addTestCase({ type: 'fixture', name: 'Login fixture' }) // a fixture → no doc
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '99999999-9999-9999-9999-999999999999',
    })
    const docsDir = path.join(handle.worktreePath, 'tests', '_docs', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
    expect(fs.existsSync(path.join(docsDir, 'test-1.md'))).toBe(true)
    expect(fs.existsSync(path.join(docsDir, 'login-fixture.md'))).toBe(false)
  })

  it('materializeAppIntoWorktree preserves runtime-emitted files outside tests/_cases/', async () => {
    // Regression: a prior implementation wiped
    // every child of tests/ on each phase commit, deleting runtime
    // generator output (tests/<name>.spec.ts, tests/_fixtures/...)
    // before the executor phase could run against it.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '99999999-9999-9999-9999-999999999999',
    })

    // Simulate a runtime-emitted spec + fixture in the worktree, the
    // way the generator phase writes them today.
    const runtimeSpec = path.join(handle.worktreePath, 'tests', 'login.spec.ts')
    const runtimeFixture = path.join(handle.worktreePath, 'tests', '_fixtures', 'admin.spec.ts')
    await fsp.mkdir(path.join(handle.worktreePath, 'tests', '_fixtures'), { recursive: true })
    await fsp.writeFile(runtimeSpec, "import { test } from '@playwright/test'\ntest('login', async () => {})\n")
    await fsp.writeFile(runtimeFixture, "import { test } from '@playwright/test'\ntest('admin fixture', async () => {})\n")

    // Trigger another phase commit, which re-materializes from Mongo.
    addTestCase({ _id: 'tc-runtime', name: 'Runtime regression', mcpSteps: [{ perform: 'Click', expect: ['OK'] }] })
    await appRepo.commitPhase({ handle, phase: 'generator' })

    expect(fs.existsSync(runtimeSpec)).toBe(true)
    expect(fs.existsSync(runtimeFixture)).toBe(true)
  })

  it('skips empty commits when phase produces no diff', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '22222222-2222-2222-2222-222222222222',
    })
    // No Mongo state changes -> commit is a no-op.
    const out = await appRepo.commitPhase({ handle, phase: 'planner' })
    expect(out.committed).toBe(false)
  })

  it('rejects a worktree path that already exists from a prior crash', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '33333333-3333-3333-3333-333333333333',
    })
    // Don't finalize — second checkout with the same runId must throw.
    await expect(appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '33333333-3333-3333-3333-333333333333',
    })).rejects.toThrow(/already exists/)
    // Cleanup so afterEach can rm the dir.
    await appRepo.abandonRun(handle, 'test-cleanup')
  })
})

describe('the ignore list on a repo made before a file was added to it', () => {
  it('is brought up to date at run start, so the run reporter is not counted as a change', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    // A repo created before the reporter's file was renamed: its ignore
    // list names only the old file.
    const repoPath = getRepoPath('noid-aaaaaaaa')
    const old = (await fsp.readFile(path.join(repoPath, '.gitignore'), 'utf8')).replace('results-reporter.cjs\n', '')
    await fsp.writeFile(path.join(repoPath, '.gitignore'), old)
    // CI has no git identity set, so this setup commit names its own.
    await simpleGit({ baseDir: repoPath, config: ['user.name=Test', 'user.email=test@example.com'] })
      .add('.gitignore').commit('old ignore list')

    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '55555555-5555-5555-5555-555555555555',
    })
    expect(await fsp.readFile(path.join(handle.worktreePath, '.gitignore'), 'utf8')).toContain('results-reporter.cjs')

    // The run writes its reporter into the folder; nothing else changed.
    await fsp.writeFile(path.join(handle.worktreePath, 'results-reporter.cjs'), '// reporter')
    const result = await appRepo.commitPhase({ handle, phase: 'executor' })
    expect(result.committed).toBe(false)
  })
})

describe('removeCheckoutsFromBeforeTheMove', () => {
  it('removes the run checkouts older versions kept inside each app repo, once, and leaves the repo alone', async () => {
    const repo = getRepoPath('noid-aaaaaaaa')
    await fsp.mkdir(path.join(repo, '.worktrees', 'old-run', 'tests'), { recursive: true })
    await fsp.writeFile(path.join(repo, '.worktrees', 'old-run', 'tests', 'a.spec.ts'), 'old')
    await fsp.writeFile(path.join(repo, 'README.md'), 'kept')
    expect(await appRepo.removeCheckoutsFromBeforeTheMove()).toEqual({ removed: 1 })
    expect(fs.existsSync(path.join(repo, '.worktrees'))).toBe(false)
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('kept')
    expect(await appRepo.removeCheckoutsFromBeforeTheMove()).toEqual({ removed: 0 })
  })
})

describe('abandonRun', () => {
  it('removes the worktree on retention=0', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: 'aaaaaaaa-1111-1111-1111-111111111111',
    })
    await appRepo.abandonRun(handle, 'failed')
    expect(fs.existsSync(handle.worktreePath)).toBe(false)
  })

  it('preserves the worktree on retention > 0', async () => {
    process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '7'
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: 'bbbbbbbb-1111-1111-1111-111111111111',
    })
    await appRepo.abandonRun(handle, 'failed')
    expect(fs.existsSync(handle.worktreePath)).toBe(true)
  })
})

// A run folder holds a `node_modules` link to the server's own packages
// (`ensureNodeModulesLink`). On Windows it is a junction, and Git for Windows
// follows a junction when it deletes a worktree. Each cleanup below must
// remove the run folder and leave what the link points at untouched. The link
// is made with the same call `ensureNodeModulesLink` uses, pointed at a stand-in
// folder instead of the real packages. On Linux the same call makes a plain
// symlink, which git never follows, so there these pass with or without the
// guard in `worktreeRemove`; the Windows run is the one that proves it.
describe('run folder cleanup with a node_modules link', () => {
  const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

  async function makePackagesStandIn(): Promise<string> {
    const dir = path.join(stateDir, 'server-packages')
    await fsp.mkdir(path.join(dir, 'some-package', 'lib'), { recursive: true })
    await fsp.writeFile(path.join(dir, 'some-package', 'index.js'), 'module.exports = 1\n')
    await fsp.writeFile(path.join(dir, 'some-package', 'lib', 'util.js'), 'module.exports = 2\n')
    return dir
  }

  async function filesIn(dir: string): Promise<string[]> {
    const entries = await fsp.readdir(dir, { recursive: true, withFileTypes: true })
    return entries
      .filter(e => e.isFile())
      .map(e => path.relative(dir, path.join(e.parentPath, e.name)))
      .sort()
  }

  function linkPackages(runDir: string, target: string): void {
    const link = path.join(runDir, 'node_modules')
    fs.symlinkSync(target, link, 'junction')
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
  }

  async function startRun(runId: string): Promise<appRepo.AppRepoHandle> {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    return appRepo.checkoutWorktree({ appId: app._id, variantId, runId })
  }

  const EXPECTED_FILES = [path.join('some-package', 'index.js'), path.join('some-package', 'lib', 'util.js')]

  it('a finished run removes its folder and leaves the linked packages alone', async () => {
    const packages = await makePackagesStandIn()
    const handle = await startRun('cccccccc-1111-1111-1111-111111111111')
    linkPackages(handle.worktreePath, packages)

    await appRepo.finalizeSuccessfulRun(handle)

    expect(fs.existsSync(handle.worktreePath)).toBe(false)
    expect(await filesIn(packages)).toEqual(EXPECTED_FILES)
  })

  it('a failed run removes its folder and leaves the linked packages alone', async () => {
    const packages = await makePackagesStandIn()
    const handle = await startRun('cccccccc-2222-2222-2222-222222222222')
    linkPackages(handle.worktreePath, packages)

    await appRepo.abandonRun(handle, 'failed')

    expect(fs.existsSync(handle.worktreePath)).toBe(false)
    expect(await filesIn(packages)).toEqual(EXPECTED_FILES)
  })

  it('the sweep removes an old run folder and leaves the linked packages alone', async () => {
    const packages = await makePackagesStandIn()
    const handle = await startRun('cccccccc-3333-3333-3333-333333333333')
    linkPackages(handle.worktreePath, packages)
    process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '1'
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    await fsp.utimes(handle.worktreePath, old, old)

    const { removed } = await appRepo.sweepStaleWorktrees()

    expect(removed).toEqual([handle.worktreePath])
    expect(fs.existsSync(handle.worktreePath)).toBe(false)
    expect(await filesIn(packages)).toEqual(EXPECTED_FILES)
  })

  // A folder beside the run folders, past retention, that git doesn't know
  // as a worktree, so `git worktree remove` refuses it and the sweep falls
  // back to `fsp.rm`. The run started here only puts the repo in place.
  async function makeOldStrayFolder(runId: string, packages: string): Promise<{ handle: appRepo.AppRepoHandle; stray: string }> {
    const handle = await startRun(runId)
    const stray = path.join(path.dirname(handle.worktreePath), 'not-a-worktree')
    await fsp.mkdir(stray)
    await fsp.writeFile(path.join(stray, 'left-behind.txt'), 'x')
    linkPackages(stray, packages)
    process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '1'
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    await fsp.utimes(stray, old, old)
    return { handle, stray }
  }

  it('when git refuses an old folder, the sweep deletes it and leaves the linked packages alone', async () => {
    const packages = await makePackagesStandIn()
    const { handle, stray } = await makeOldStrayFolder('cccccccc-4444-4444-4444-444444444444', packages)

    const { removed } = await appRepo.sweepStaleWorktrees()

    expect(removed).toContain(stray)
    expect(fs.existsSync(stray)).toBe(false)
    expect(await filesIn(packages)).toEqual(EXPECTED_FILES)
    await appRepo.abandonRun(handle, 'test-cleanup')
  })

  it('when the link cannot be removed from an old folder, the sweep still deletes it without following the link', async () => {
    const packages = await makePackagesStandIn()
    const { handle, stray } = await makeOldStrayFolder('cccccccc-6666-6666-6666-666666666666', packages)
    // The guard fails, so `worktreeRemove` throws before git runs and the
    // fallback meets the link itself: the fallback must be safe on its own.
    vi.mocked(fsp.unlink).mockRejectedValueOnce(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }))

    const { removed } = await appRepo.sweepStaleWorktrees()

    expect(removed).toContain(stray)
    expect(fs.existsSync(stray)).toBe(false)
    expect(await filesIn(packages)).toEqual(EXPECTED_FILES)
    await appRepo.abandonRun(handle, 'test-cleanup')
  })

  it('when a link cannot be removed, git does not run and the folder is kept', async () => {
    const packages = await makePackagesStandIn()
    const handle = await startRun('cccccccc-5555-5555-5555-555555555555')
    linkPackages(handle.worktreePath, packages)
    vi.mocked(fsp.unlink).mockRejectedValueOnce(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }))

    await expect(appRepo.abandonRun(handle, 'failed')).rejects.toThrow(
      /Couldn't remove the link .*node_modules before deleting the run folder, so the folder was kept \(EPERM\)/,
    )

    expect(fs.existsSync(path.join(handle.worktreePath, 'README.md'))).toBe(true)
    expect(fs.lstatSync(path.join(handle.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(await filesIn(packages)).toEqual(EXPECTED_FILES)
    // Git still lists the folder as a worktree: it never ran.
    const list = await simpleGit({ baseDir: handle.repoPath }).raw(['worktree', 'list', '--porcelain'])
    expect(list).toContain(path.basename(handle.worktreePath))

    await appRepo.abandonRun(handle, 'test-cleanup')
  })
})

describe('syncAppToMain (reconcile main after a failed/canceled run)', () => {
  const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const casePath = (name: string) =>
    path.join(getRepoPath('noid-aaaaaaaa'), 'tests/_cases', variantId, name)

  it('writes the app tests onto main when a run is abandoned without merging', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    addTestScript()

    // Simulate a failed run: materialize a worktree (the run branch gets
    // the tests), then abandon WITHOUT finalizing — as a failed/canceled
    // run does. main stays at the bootstrap commit.
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId,
      runId: '22222222-2222-2222-2222-222222222222',
    })
    await appRepo.abandonRun(handle, 'failed')
    expect(fs.existsSync(casePath('test-1.yaml'))).toBe(false)

    const res = await appRepo.syncAppToMain(handle)
    expect(res.committed).toBe(true)

    // main (the top-level working tree) now carries the tests.
    expect(fs.existsSync(casePath('test-1.yaml'))).toBe(true)
    expect(fs.existsSync(casePath('test-1.spec.ts'))).toBe(true)

    // Authored `generator` so the history/restore panel surfaces it
    // (historyRead filters out planner/system commits).
    const log = await simpleGit({ baseDir: getRepoPath('noid-aaaaaaaa') }).log({ maxCount: 1 })
    expect(log.latest?.author_name).toContain('generator')
  })

  it('rewrites README.md on main with the OttoTester brand and no internal jargon', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId,
      runId: '44444444-4444-4444-4444-444444444444',
    })
    await appRepo.abandonRun(handle, 'failed')
    await appRepo.syncAppToMain(handle)

    const readme = await fsp.readFile(path.join(getRepoPath('noid-aaaaaaaa'), 'README.md'), 'utf8')
    expect(readme).toContain('OttoTester')
    expect(readme).toContain('variant (environment)')
    expect(readme).toContain(app._id)          // ids kept per product decision
    expect(readme).toContain(app.workspaceId)
    for (const banned of ['Mongo', 'asta-gen', 'canonicalNames', 'serialized', 'phase boundary']) {
      expect(readme).not.toContain(banned)
    }
    // Nor a reference to this repo's own issues, which readers can't open.
    expect(readme).not.toMatch(/ottotester#\d/)
  })

  it('reflects a deleted test on main (materialize wipes stale entries)', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()   // Test 1
    addTestCase()   // Test 2
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId,
      runId: '55555555-5555-5555-5555-555555555555',
    })
    await appRepo.abandonRun(handle, 'failed')
    await appRepo.syncAppToMain(handle)
    expect(fs.existsSync(casePath('test-1.yaml'))).toBe(true)
    expect(fs.existsSync(casePath('test-2.yaml'))).toBe(true)
    // Docs mirror the same lifecycle.
    const docPath = (name: string) =>
      path.join(getRepoPath('noid-aaaaaaaa'), 'tests/_docs', variantId, name)
    expect(fs.existsSync(docPath('test-1.md'))).toBe(true)
    expect(fs.existsSync(docPath('test-2.md'))).toBe(true)

    // Delete Test 2 from the database and reconcile again.
    state.testCases.splice(1, 1)
    const res = await appRepo.syncAppToMain(handle)
    expect(res.committed).toBe(true)
    expect(fs.existsSync(casePath('test-2.yaml'))).toBe(false)
    expect(fs.existsSync(casePath('test-1.yaml'))).toBe(true)
    // The deleted test's doc is gone; the kept test's doc remains.
    expect(fs.existsSync(docPath('test-2.md'))).toBe(false)
    expect(fs.existsSync(docPath('test-1.md'))).toBe(true)
  })

  it('removes a tests/_shared folder left in a copy from when imported tests ran as they were', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    const repoPath = getRepoPath('noid-aaaaaaaa')
    const leftover = path.join(repoPath, 'tests/_shared', variantId, 'team-tests/utils/greet.ts')
    fs.mkdirSync(path.dirname(leftover), { recursive: true })
    fs.writeFileSync(leftover, 'export const greet = 1\n')
    const git = simpleGit({ baseDir: repoPath })
    await git.add(['tests/_shared'])
    // Its own identity: CI has no git user set.
    await git.raw(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'a copy made while imported tests ran'])

    const handle = await appRepo.checkoutWorktree({ appId: app._id, variantId, runId: '66666666-6666-6666-6666-666666666666' })
    await appRepo.abandonRun(handle, 'failed')
    await appRepo.syncAppToMain(handle)
    expect(fs.existsSync(leftover)).toBe(false)
    expect((await git.raw(['ls-files', 'tests/_shared'])).trim()).toBe('')
  })

  it('never materializes an orphaned script whose test case is gone', async () => {
    // Defense-in-depth final seam: even if a straggler script outlives its
    // deleted case, materialize must skip it — its spec carries a dead
    // testCaseId that readData(...) can't resolve at run time.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-live', name: 'Live case' })
    addTestScript({ _id: 's-live', testCaseId: 'tc-live', name: 'Live case' })
    // A straggler: its case ('tc-gone') is not in the database.
    addTestScript({ _id: 's-orphan', testCaseId: 'tc-gone', name: 'Orphan case' })

    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId,
      runId: '66666666-6666-6666-6666-666666666666',
    })
    await appRepo.abandonRun(handle, 'failed')
    await appRepo.syncAppToMain(handle)

    // The live test's spec lands on main; the orphan's spec never appears.
    expect(fs.existsSync(casePath('live-case.spec.ts'))).toBe(true)
    expect(fs.existsSync(casePath('orphan-case.spec.ts'))).toBe(false)
  })

  it('is a no-op when the repo was never materialized (first-run case)', async () => {
    const app = seedApp()
    // No init / checkoutWorktree → no `.git`.
    const res = await appRepo.syncAppToMain({
      appId: app._id,
      variantId,
      repoPath: getRepoPath('noid-aaaaaaaa'),
      worktreePath: '',
      artifactsPath: '',
      branchName: 'run-33333333-3333-3333-3333-333333333333',
      slug: 'noid-aaaaaaaa',
    })
    expect(res.committed).toBe(false)
  })
})

describe('lazy bootstrap (ensureRepoExists)', () => {
  it('initializes the repo on first checkoutWorktree if missing', async () => {
    const app = seedApp()
    // No initOnAppCreate — simulate an app that pre-dates this issue.
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: 'cccccccc-1111-1111-1111-111111111111',
    })
    expect(fs.existsSync(path.join(handle.repoPath, '.git'))).toBe(true)
    await appRepo.abandonRun(handle, 'test-cleanup')
  })
})

describe('end-to-end: phase-author forensics', () => {
  it('tags healer commits so `git log --author=ottotester-healer` filters cleanly', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase()      // a live case so its paired script materializes
    addTestScript()
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: 'dddddddd-1111-1111-1111-111111111111',
    })
    // Healer "fixes" a script — change its code in Mongo, then commit
    // under healer identity.
    state.testScripts[0].scriptCode = `import { test } from '@playwright/test'\ntest('healed', async () => {})\n`
    const out = await appRepo.commitPhase({ handle, phase: 'healer' })
    expect(out.committed).toBe(true)
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const repo = simpleGit({ baseDir: handle.repoPath })
    const log = await repo.log({ '--author': 'ottotester-healer' })
    expect(log.total).toBeGreaterThanOrEqual(1)
    expect(log.latest?.message).toContain('healer:')
  })
})

describe('removeCanonicalFromMain', () => {
  // Helper to seed canonical files on main: run a checkout +
  // finalize cycle so the per-app repo's main has them committed.
  async function seedCanonical(): Promise<{
    app: ReturnType<typeof seedApp>
    repoPath: string
  }> {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-keep', name: 'Keep me' })
    addTestCase({ _id: 'tc-doomed', name: 'Doomed test' })
    addTestScript({ _id: 's-keep', testCaseId: 'tc-keep', name: 'Keep me' })
    addTestScript({ _id: 's-doomed', testCaseId: 'tc-doomed', name: 'Doomed test' })
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '22222222-2222-2222-2222-222222222222',
    })
    await appRepo.finalizeSuccessfulRun(handle)
    return { app, repoPath: handle.repoPath }
  }

  it('removes canonical files from main and commits, retaining history', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

    // Pre: both files exist in main.
    expect(fs.existsSync(path.join(repoPath, 'tests/_cases', variantId, 'doomed-test.spec.ts'))).toBe(true)
    expect(fs.existsSync(path.join(repoPath, 'tests/_cases', variantId, 'doomed-test.yaml'))).toBe(true)

    const result = await appRepo.removeCanonicalFromMain({
      app,
      items: [{ _id: 'tc-doomed', name: 'Doomed test', file: undefined, variantId }],
      reason: 'UI delete',
    })

    expect(result.committed).toBe(true)
    expect(result.removedCount).toBe(3) // .spec.ts + .yaml + .md
    expect(result.sha).toMatch(/^[a-f0-9]{40}$/)

    // Post: doomed gone from main HEAD, kept retained.
    expect(fs.existsSync(path.join(repoPath, 'tests/_cases', variantId, 'doomed-test.spec.ts'))).toBe(false)
    expect(fs.existsSync(path.join(repoPath, 'tests/_cases', variantId, 'doomed-test.yaml'))).toBe(false)
    expect(fs.existsSync(path.join(repoPath, 'tests/_cases', variantId, 'keep-me.spec.ts'))).toBe(true)
    // The doc is deleted with the test; the kept test's doc remains.
    expect(fs.existsSync(path.join(repoPath, 'tests/_docs', variantId, 'doomed-test.md'))).toBe(false)
    expect(fs.existsSync(path.join(repoPath, 'tests/_docs', variantId, 'keep-me.md'))).toBe(true)

    // History preserved — git log shows the file's prior commits.
    const repo = simpleGit({ baseDir: repoPath })
    const log = await repo.log({ file: `tests/_cases/${variantId}/doomed-test.spec.ts` })
    expect(log.total).toBeGreaterThanOrEqual(1) // earlier commit added it; current commit removed it
    // Commit message + author identity
    const head = await repo.log()
    expect(head.latest?.message).toContain('delete: Doomed test (UI delete)')
    expect(head.latest?.author_name).toBe('ottotester-system')
  })

  it('is idempotent when files do not exist on disk', async () => {
    const { app } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

    const result = await appRepo.removeCanonicalFromMain({
      app,
      items: [{ _id: 'tc-never-existed', name: 'Phantom', file: undefined, variantId }],
      reason: 'UI delete',
    })

    expect(result.committed).toBe(false)
    expect(result.removedCount).toBe(0)
  })

  it('is a no-op for empty items', async () => {
    const { app } = await seedCanonical()
    const result = await appRepo.removeCanonicalFromMain({ app, items: [], reason: 'noop' })
    expect(result.committed).toBe(false)
    expect(result.removedCount).toBe(0)
  })

  it('is a no-op when the per-app repo doesn\'t exist yet', async () => {
    // App seeded in Mongo state but no `.git` ever created.
    const app = seedApp()
    const result = await appRepo.removeCanonicalFromMain({
      app,
      items: [{ _id: 'x', name: 'X', file: undefined, variantId: 'v-1' }],
      reason: 'UI delete',
    })
    expect(result.committed).toBe(false)
    expect(result.removedCount).toBe(0)
  })

  it('checks out main before committing, even if working tree was on another branch', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const repo = simpleGit({ baseDir: repoPath })

    // Simulate a wrong-branch-checkout state: switch the per-app
    // repo working tree off main onto a stray branch. Without the
    // explicit `repo.checkout('main')` in removeCanonicalFromMain,
    // the delete commit would land here and main HEAD would stay
    // stale.
    await repo.checkoutLocalBranch('stray-branch')
    const beforeMain = (await repo.revparse(['main'])).trim()

    await appRepo.removeCanonicalFromMain({
      app,
      items: [{ _id: 'tc-doomed', name: 'Doomed test', file: undefined, variantId }],
      reason: 'UI delete',
    })

    // Main HEAD has advanced (delete committed there, not stray).
    const afterMain = (await repo.revparse(['main'])).trim()
    expect(afterMain).not.toBe(beforeMain)
    // Current branch is main now (the helper checked it out).
    const currentBranch = (await repo.revparse(['--abbrev-ref', 'HEAD'])).trim()
    expect(currentBranch).toBe('main')
  })

  it('batches multiple items into a single commit', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

    const result = await appRepo.removeCanonicalFromMain({
      app,
      items: [
        { _id: 'tc-keep', name: 'Keep me', file: undefined, variantId },
        { _id: 'tc-doomed', name: 'Doomed test', file: undefined, variantId },
      ],
      reason: 'plan delete',
    })

    expect(result.committed).toBe(true)
    expect(result.removedCount).toBe(6) // 2 items × (.spec.ts + .yaml + .md)

    const repo = simpleGit({ baseDir: repoPath })
    const head = await repo.log()
    // Single commit covering both files; pluralized message.
    expect(head.latest?.message).toContain('delete: 2 TestCase(s) (plan delete)')
  })
})

describe('canonical path uses TestCase.file when set', () => {
  it('writes nested directories under _cases/<variantId>/ matching tc.file structure', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    // tc.file with a category prefix — canonical should preserve
    // `account-management/` under `_cases/<variantId>/`, not collapse
    // to a flat basename (legacy behavior).
    addTestCase({
      _id: 'tc-1',
      name: 'Transfer funds',
      file: 'tests/account-management/transfer-funds.spec.ts',
    })
    addTestScript({ testCaseId: 'tc-1', name: 'Transfer funds' })

    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '33333333-3333-3333-3333-333333333333',
    })

    const expectedSpec = path.join(handle.worktreePath, 'tests/_cases/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/account-management/transfer-funds.spec.ts')
    const expectedYaml = path.join(handle.worktreePath, 'tests/_cases/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/account-management/transfer-funds.yaml')
    expect(fs.existsSync(expectedSpec)).toBe(true)
    expect(fs.existsSync(expectedYaml)).toBe(true)

    // Two TestCases on the same variant with the same basename but
    // different category prefixes no longer collide on canonical disk.
    addTestCase({
      _id: 'tc-2',
      name: 'Transfer funds',  // same name (intentional — basename collision risk)
      file: 'tests/search/transfer-funds.spec.ts',
    })
    addTestScript({ testCaseId: 'tc-2', name: 'Transfer funds' })
    await appRepo.commitPhase({ handle, phase: 'generator' })

    const otherSpec = path.join(handle.worktreePath, 'tests/_cases/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/search/transfer-funds.spec.ts')
    expect(fs.existsSync(otherSpec)).toBe(true)
    // Both still exist — different category subdirs prevent collision.
    expect(fs.existsSync(expectedSpec)).toBe(true)
  })
})

describe('upsertCanonicalOnMain', () => {
  // Same setup as the delete-side block — seed an app with two
  // TestCases + scripts and finalize a successful run so main has
  // both committed canonical files.
  async function seedCanonical(): Promise<{
    app: ReturnType<typeof seedApp>
    repoPath: string
  }> {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-edit', name: 'Edit me' })
    addTestScript({ _id: 's-edit', testCaseId: 'tc-edit', name: 'Edit me' })
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runId: '44444444-4444-4444-4444-444444444444',
    })
    await appRepo.finalizeSuccessfulRun(handle)
    return { app, repoPath: handle.repoPath }
  }

  it('removes the spec from main when the database has no script for the test', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const specPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.spec.ts')
    const yamlPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.yaml')
    expect(fs.existsSync(specPath)).toBe(true)

    const tc = {
      _id: 'tc-edit', workspaceId: 'ws-1', planId: 'plan-1', applicationId: app._id, variantId,
      name: 'Edit me', description: '', workflow: '', intent: 'happy-path', categories: [],
      priority: 'P1', status: 'planned', mcpSteps: [], snapshots: [],
      createdAt: new Date(), updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']

    const result = await appRepo.upsertCanonicalOnMain({ app, testCase: tc, testScript: null, reason: 'script delete' })

    expect(result.committed).toBe(true)
    expect(fs.existsSync(specPath)).toBe(false)
    expect(fs.existsSync(yamlPath)).toBe(true)
    const tracked = await simpleGit({ baseDir: repoPath }).raw(['ls-tree', '-r', '--name-only', 'main'])
    expect(tracked).not.toContain('edit-me.spec.ts')
    expect(tracked).toContain('edit-me.yaml')
  })

  it('leaves the spec alone when no script is passed at all', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const specPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.spec.ts')
    const tc = {
      _id: 'tc-edit', workspaceId: 'ws-1', planId: 'plan-1', applicationId: app._id, variantId,
      name: 'Edit me', description: 'metadata only', workflow: '', intent: 'happy-path', categories: [],
      priority: 'P1', status: 'planned', mcpSteps: [], snapshots: [],
      createdAt: new Date(), updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']

    await appRepo.upsertCanonicalOnMain({ app, testCase: tc, reason: 'UI edit' })

    expect(fs.existsSync(specPath)).toBe(true)
  })

  it('rewrites the spec + yaml on main with new content and commits', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const specPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.spec.ts')
    const yamlPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.yaml')

    // The canonical files exist with the seeded content.
    const originalSpec = fs.readFileSync(specPath, 'utf8')
    expect(originalSpec).toContain(`test('one'`)

    const editedTc = {
      _id: 'tc-edit',
      workspaceId: 'ws-1',
      planId: 'plan-1',
      applicationId: app._id,
      variantId,
      name: 'Edit me',
      description: 'edited description',
      workflow: '',
      intent: 'happy-path',
      categories: [],
      priority: 'P1',
      status: 'planned',
      mcpSteps: [{ perform: 'Visit page', expect: ['Loads'] }],
      snapshots: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']
    const editedScript = { scriptCode: `import { test } from '@playwright/test'\ntest('edited', async () => {})\n` }

    const result = await appRepo.upsertCanonicalOnMain({
      app,
      testCase: editedTc,
      testScript: editedScript,
      reason: 'UI edit',
    })

    expect(result.committed).toBe(true)
    expect(result.sha).toMatch(/^[a-f0-9]{40}$/)

    const newSpec = fs.readFileSync(specPath, 'utf8')
    expect(newSpec).toContain(`test('edited'`)
    const newYaml = fs.readFileSync(yamlPath, 'utf8')
    expect(newYaml).toContain('description: edited description')

    const repo = simpleGit({ baseDir: repoPath })
    const head = await repo.log()
    expect(head.latest?.message).toContain('ui-edit: Edit me (UI edit)')
    expect(head.latest?.author_name).toBe('ottotester-ui-edit')
  })

  it('is a no-op when the new content matches what is on disk', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const repo = simpleGit({ baseDir: repoPath })
    const headBefore = (await repo.revparse(['HEAD'])).trim()

    // Re-write the same content (same Mongo state as seeded).
    const sameTc = state.testCases.find(tc => tc._id === 'tc-edit') as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']
    const sameScript = state.testScripts.find(s => s._id === 's-edit') as unknown as { scriptCode: string }

    const result = await appRepo.upsertCanonicalOnMain({
      app,
      testCase: sameTc,
      testScript: sameScript,
      reason: 'noop check',
    })

    expect(result.committed).toBe(false)
    expect(result.sha).toBeUndefined()
    const headAfter = (await repo.revparse(['HEAD'])).trim()
    expect(headAfter).toBe(headBefore)
  })

  it('is a no-op when the per-app repo does not exist yet', async () => {
    // App seeded in Mongo state but no .git ever created.
    const app = seedApp()
    const tc = {
      _id: 'tc-orphan',
      workspaceId: 'ws-1',
      planId: 'plan-1',
      applicationId: app._id,
      variantId: 'v-1',
      name: 'Orphan',
      description: '',
      workflow: '',
      intent: 'happy-path',
      categories: [],
      priority: 'P1',
      status: 'planned',
      mcpSteps: [],
      snapshots: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']
    const result = await appRepo.upsertCanonicalOnMain({
      app,
      testCase: tc,
      testScript: { scriptCode: 'x' },
      reason: 'UI edit',
    })
    expect(result.committed).toBe(false)
  })

  it('updates only the yaml when no testScript is supplied', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const specPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.spec.ts')
    const yamlPath = path.join(repoPath, 'tests/_cases', variantId, 'edit-me.yaml')
    const specBefore = fs.readFileSync(specPath, 'utf8')

    const editedTc = {
      _id: 'tc-edit',
      workspaceId: 'ws-1',
      planId: 'plan-1',
      applicationId: app._id,
      variantId,
      name: 'Edit me',
      description: 'metadata-only edit',
      workflow: '',
      intent: 'happy-path',
      categories: [],
      priority: 'P1',
      status: 'planned',
      mcpSteps: [{ perform: 'Visit page', expect: ['Loads'] }],
      snapshots: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']

    const result = await appRepo.upsertCanonicalOnMain({
      app,
      testCase: editedTc,
      reason: 'UI edit (metadata only)',
    })

    expect(result.committed).toBe(true)
    expect(fs.readFileSync(yamlPath, 'utf8')).toContain('description: metadata-only edit')
    expect(fs.readFileSync(specPath, 'utf8')).toBe(specBefore)
  })

  it('checks out main before committing, even if the working tree was on another branch', async () => {
    const { app, repoPath } = await seedCanonical()
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const repo = simpleGit({ baseDir: repoPath })

    await repo.checkoutLocalBranch('stray-branch')
    const beforeMain = (await repo.revparse(['main'])).trim()

    const editedTc = {
      _id: 'tc-edit',
      workspaceId: 'ws-1',
      planId: 'plan-1',
      applicationId: app._id,
      variantId,
      name: 'Edit me',
      description: 'forced onto main',
      workflow: '',
      intent: 'happy-path',
      categories: [],
      priority: 'P1',
      status: 'planned',
      mcpSteps: [],
      snapshots: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']

    await appRepo.upsertCanonicalOnMain({
      app,
      testCase: editedTc,
      testScript: { scriptCode: 'export {}\n' },
      reason: 'UI edit',
    })

    const afterMain = (await repo.revparse(['main'])).trim()
    expect(afterMain).not.toBe(beforeMain)
    const currentBranch = (await repo.revparse(['--abbrev-ref', 'HEAD'])).trim()
    expect(currentBranch).toBe('main')
  })

  it('honors commit override: real user author + verbatim message', async () => {
    // Bootstrap an app with one canonical case on main, then UI-edit it
    // with a commit override and assert the commit's author + message
    // match what the caller supplied.
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    addTestCase({ _id: 'tc-ovr', variantId, name: 'Override target' })
    addTestScript({ _id: 's-ovr', variantId, name: 'Override target' })
    const handle = await appRepo.checkoutWorktree({
      appId: app._id,
      variantId,
      runId: '22222222-2222-2222-2222-222222222222',
    })
    await appRepo.relocateArtifacts(handle)
    await appRepo.finalizeSuccessfulRun(handle)

    const repoPath = getRepoPath('noid-aaaaaaaa')
    const repo = simpleGit({ baseDir: repoPath })

    const editedTc = {
      _id: 'tc-ovr',
      workspaceId: 'ws-1',
      planId: 'plan-1',
      applicationId: app._id,
      variantId,
      name: 'Override target',
      description: 'edited via UI',
      workflow: '',
      intent: 'happy-path',
      categories: [],
      priority: 'P1',
      status: 'planned',
      mcpSteps: [{ perform: 'Visit page', expect: ['Loads'] }],
      snapshots: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase']

    await appRepo.upsertCanonicalOnMain({
      app,
      testCase: editedTc,
      testScript: { scriptCode: 'export const v = 2\n' },
      reason: 'UI edit',
      commit: {
        author: { kind: 'user', name: 'Alice Smith', email: 'alice@example.com', userId: 'u1' },
        message: 'tighten login assertion\n\nthe redirect race was flaking nightly',
      },
    })

    const log = await repo.log({ maxCount: 1 })
    expect(log.latest?.author_name).toBe('Alice Smith')
    expect(log.latest?.author_email).toBe('alice@example.com')
    expect(log.latest?.message).toContain('tighten login assertion')
    expect(log.latest?.body).toContain('the redirect race was flaking nightly')
  })
})

describe("one way to build a test's file", () => {
  const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const yamlPath = () => path.join(getRepoPath('noid-aaaaaaaa'), 'tests/_cases', variantId, 'linked.yaml')
  const link = {
    _id: 'b-1', workspaceId: 'ws-1', scriptId: 's-1', testCaseId: 'tc-link', setId: 'set-1',
    fieldMappings: { email: 'Email' }, overrides: { email: true }, consumption: 'single-use',
    wasOrphaned: false, archived: false, pendingDiff: null,
  }
  const expectedLink = {
    setId: 'set-1', fieldMappings: { email: 'Email' }, overrides: { email: true },
    consumption: 'single-use', archived: false,
  }

  it("keeps the data link when one test is edited on its own, and writes what the full sync writes", async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-link', name: 'Linked', copiedFromTestCaseId: 'original-1' })
    state.dataLinks.push(link)

    await appRepo.syncApplicationToMain(app, 'full sync')
    const fromFullSync = fs.readFileSync(yamlPath(), 'utf8')
    expect(parseTestCase(fromFullSync).dataLink).toEqual(expectedLink)

    // A step change through the single-test writer.
    const edited = { ...state.testCases[0], mcpSteps: [{ perform: 'Visit the new page', expect: [] }] }
    state.testCases[0] = edited
    await appRepo.upsertCanonicalOnMain({
      app,
      testCase: edited as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase'],
      reason: 'UI edit',
    })
    const fromEdit = parseTestCase(fs.readFileSync(yamlPath(), 'utf8'))
    expect(fromEdit.dataLink).toEqual(expectedLink)
    expect(fromEdit.testCase.mcpSteps).toEqual([{ perform: 'Visit the new page', expect: [] }])
    expect(fromEdit.testCase.copiedFromTestCaseId).toBe('original-1')

    // A full sync now changes nothing: both writers wrote the same file.
    expect((await appRepo.syncApplicationToMain(app, 'full sync again')).committed).toBe(false)
  })

  it('writes a test with no link with no data link', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-link', name: 'Linked' })
    await appRepo.syncApplicationToMain(app, 'full sync')
    expect(parseTestCase(fs.readFileSync(yamlPath(), 'utf8')).dataLink).toBeNull()
  })

  it("reads links only from the test's own workspace", async () => {
    addTestCase({ _id: 'tc-link', name: 'Linked' })
    state.dataLinks.push({ ...link, workspaceId: 'ws-other' })
    const files = await appRepo.buildTestCaseFiles(state.testCases as never)
    expect(parseTestCase(files.get('tc-link')!).dataLink).toBeNull()
  })
})

describe("a planned value equal to one of the test's secrets", () => {
  const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const plannedValues = (yaml: string) =>
    (parseTestCase(yaml).testCase.plannedDataFields as Array<{ key: string; value?: string }>)
      .map((f) => [f.key, f.value ?? null])

  it("is left out of the file when it is in the test's Set or a login of its variant, matched exactly", async () => {
    addTestCase({
      _id: 'tc-secret', name: 'Sign up', chosenDataSetId: 'set-picked',
      plannedDataFields: [
        { key: 'password', value: 'set-secret-1', source: 'fill' },
        { key: 'pickedPin', value: '4821', source: 'fill' },
        { key: 'adminPassword', value: 'login-secret', source: 'fill' },
        { key: 'note', value: 'not set-secret-1', source: 'fill' },
        { key: 'qty', value: '2', source: 'fill' },
      ],
    })
    state.dataLinks.push({ _id: 'b', workspaceId: 'ws-1', testCaseId: 'tc-secret', setId: 'set-linked', fieldMappings: {}, overrides: {}, consumption: 'reusable', archived: false })
    const column = (name: string, sensitive: boolean) => ({ id: name, name, type: 'string', sensitive, system: false })
    state.sets.set('set-linked', {
      _id: 'set-linked', workspaceId: 'ws-1',
      columns: [column('password', true), column('qty', false)],
      rows: [{ id: 'r1', values: { password: 'set-secret-1', qty: '2' }, consumed: false }],
    })
    state.sets.set('set-picked', {
      _id: 'set-picked', workspaceId: 'ws-1', columns: [{ ...column('pin', true), default: '4821' }], rows: [],
    })
    state.loginSecrets.set(variantId, ['login-secret'])

    const files = await appRepo.buildTestCaseFiles(state.testCases as never)
    expect(plannedValues(files.get('tc-secret')!)).toEqual([
      ['password', null], ['pickedPin', null], ['adminPassword', null], ['note', 'not set-secret-1'], ['qty', '2'],
    ])
  })

  it('reads no secrets for a test with no planned value', async () => {
    addTestCase({ _id: 'tc-plain', name: 'Plain', plannedDataFields: [{ key: 'receipt', source: 'fill', kind: 'file' }] })
    await appRepo.buildTestCaseFiles(state.testCases as never)
    expect(state.secretReads).toBe(0)
  })

  describe('when a source of secrets cannot be read', () => {
    const otherVariant = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const column = (name: string) => ({ id: name, name, type: 'string', sensitive: true, system: false })
    let warn: MockInstance<typeof console.warn>
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => {
      warn.mockRestore()
    })
    const warnings = () => warn.mock.calls.map((args) => args.map(String).join(' '))

    function seedVariantWithUnreadableLogin(): void {
      // Two tests on a variant with one login saved under another key and
      // one that can be read, one test reading a Set whose secret can be
      // read, and a test on another variant whose login can be read.
      addTestCase({
        _id: 'tc-a', name: 'Sign up', chosenDataSetId: 'set-ok',
        plannedDataFields: [{ key: 'pin', value: 'set-secret', source: 'fill' }, { key: 'qty', value: '2', source: 'fill' }],
      })
      addTestCase({
        _id: 'tc-b', name: 'Sign in',
        plannedDataFields: [{ key: 'user', value: 'pat', source: 'fill' }, { key: 'password', value: 'good-login-secret', source: 'fill' }],
      })
      addTestCase({
        _id: 'tc-c', name: 'Other variant', variantId: otherVariant,
        plannedDataFields: [{ key: 'adminPassword', value: 'other-login-secret', source: 'fill' }],
      })
      state.sets.set('set-ok', { _id: 'set-ok', workspaceId: 'ws-1', columns: [{ ...column('pin'), default: 'set-secret' }], rows: [] })
      state.unreadableLogins.set(variantId, ['Shopper'])
      state.loginSecrets.set(variantId, ['good-login-secret'])
      state.loginSecrets.set(otherVariant, ['other-login-secret'])
    }

    it('builds every file and still leaves out each secret that could be read, the good login beside a bad one included', async () => {
      seedVariantWithUnreadableLogin()
      const files = await appRepo.buildTestCaseFiles(state.testCases as never)
      expect([...files.keys()].sort()).toEqual(['tc-a', 'tc-b', 'tc-c'])
      expect(plannedValues(files.get('tc-a')!)).toEqual([['pin', null], ['qty', '2']])
      expect(plannedValues(files.get('tc-b')!)).toEqual([['user', 'pat'], ['password', null]])
      expect(plannedValues(files.get('tc-c')!)).toEqual([['adminPassword', null]])
      expect(files.get('tc-b')).not.toContain('good-login-secret')
    })

    it('names the login it cannot read and its variant once per build, with no value', async () => {
      seedVariantWithUnreadableLogin()
      await appRepo.buildTestCaseFiles(state.testCases as never)
      const named = warnings().filter((w) => w.includes(variantId))
      expect(named).toHaveLength(1)
      expect(named[0]).toContain(`saved login "Shopper" of variant ${variantId}`)
      for (const value of ['set-secret', 'good-login-secret', 'other-login-secret', 'pat']) expect(warnings().join('\n')).not.toContain(value)
    })

    it("builds every file without the variant's login secrets when its logins cannot be read at all, naming it", async () => {
      seedVariantWithUnreadableLogin()
      state.unreadable.add(variantId)
      const files = await appRepo.buildTestCaseFiles(state.testCases as never)
      expect([...files.keys()].sort()).toEqual(['tc-a', 'tc-b', 'tc-c'])
      expect(plannedValues(files.get('tc-a')!)).toEqual([['pin', null], ['qty', '2']])
      expect(plannedValues(files.get('tc-c')!)).toEqual([['adminPassword', null]])
      const named = warnings().filter((w) => w.includes(variantId))
      expect(named).toHaveLength(1)
      expect(named[0]).toContain(`saved logins of variant ${variantId}`)
      expect(named[0]).toContain('connection reset while reading the logins')
    })

    it('builds the file without the secrets of a Set that cannot be read, naming the Set', async () => {
      addTestCase({ _id: 'tc-set', name: 'Uses a Set', chosenDataSetId: 'set-broken', plannedDataFields: [{ key: 'qty', value: '2', source: 'fill' }] })
      state.unreadable.add('set-broken')
      const files = await appRepo.buildTestCaseFiles(state.testCases as never)
      expect(plannedValues(files.get('tc-set')!)).toEqual([['qty', '2']])
      expect(warnings().filter((w) => w.includes('Test Data Set set-broken'))).toHaveLength(1)
    })

    it('saves the repository and starts a run when a linked Set cannot be read, naming it once per build', async () => {
      const app = seedApp()
      await appRepo.initOnAppCreate(app)
      addTestCase({ _id: 'tc-linked', name: 'Linked', plannedDataFields: [{ key: 'qty', value: '2', source: 'fill' }] })
      state.dataLinks.push({ _id: 'b-broken', workspaceId: 'ws-1', testCaseId: 'tc-linked', setId: 'set-broken', fieldMappings: {}, overrides: {}, consumption: 'reusable', archived: false })
      state.unreadable.add('set-broken')
      const caseFile = (root: string) => path.join(root, 'tests/_cases', variantId, 'linked.yaml')
      const brokenSetWarnings = () => warnings().filter((w) => w.includes('Test Data Set set-broken'))

      // The secret check and the Set files share one read, so one warning.
      await appRepo.syncApplicationToMain(app, 'full sync')
      expect(plannedValues(fs.readFileSync(caseFile(getRepoPath('noid-aaaaaaaa')), 'utf8'))).toEqual([['qty', '2']])
      expect(brokenSetWarnings()).toHaveLength(1)

      const handle = await appRepo.checkoutWorktree({ appId: app._id, variantId, runId: '33333333-3333-3333-3333-333333333333' })
      expect(fs.existsSync(caseFile(handle.worktreePath))).toBe(true)
      expect(fs.existsSync(path.join(handle.worktreePath, 'tests/_sets', variantId))).toBe(false)
      expect(brokenSetWarnings()).toHaveLength(2)
    })

    it('still saves the repository and starts a run', async () => {
      const app = seedApp()
      await appRepo.initOnAppCreate(app)
      seedVariantWithUnreadableLogin()
      const caseFile = (root: string, id: string) => path.join(root, 'tests/_cases', variantId, `${id}.yaml`)

      await appRepo.syncApplicationToMain(app, 'full sync')
      expect(fs.existsSync(caseFile(getRepoPath('noid-aaaaaaaa'), 'sign-up'))).toBe(true)

      const handle = await appRepo.checkoutWorktree({ appId: app._id, variantId, runId: '22222222-2222-2222-2222-222222222222' })
      expect(fs.existsSync(caseFile(handle.worktreePath, 'sign-up'))).toBe(true)
      expect(fs.existsSync(caseFile(handle.worktreePath, 'sign-in'))).toBe(true)
    })
  })
})

describe('Test Data in the repository', () => {
  const variantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const repo = () => getRepoPath('noid-aaaaaaaa')
  const column = (name: string, over: Record<string, unknown> = {}) => ({ id: `c-${name}`, name, type: 'string', sensitive: false, system: false, ...over })
  const setDir = () => path.join(repo(), 'tests/_sets', variantId, 'sign-up-data-set-1234')

  function linkedTest(): void {
    addTestCase({ _id: 'tc-set', name: 'Sign up' })
    state.dataLinks.push({ _id: 'b', workspaceId: 'ws-1', testCaseId: 'tc-set', setId: 'set-12345678', fieldMappings: {}, overrides: {}, consumption: 'reusable', archived: false })
    state.sets.set('set-12345678', {
      _id: 'set-12345678', workspaceId: 'ws-1', name: 'Sign-up data',
      columns: [column('$CONSUMED', { type: 'boolean', system: true }), column('email'), column('password', { sensitive: true, default: 'def-pw' })],
      rows: [{ id: 'r1', values: { email: 'a@example.com', password: 'pw-secret' }, consumed: true }],
    })
  }

  it('writes each Set the tests read without its secrets, and removes it once no test reads it', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    linkedTest()

    await appRepo.syncApplicationToMain(app, 'full sync')
    const csv = fs.readFileSync(path.join(setDir(), 'data.csv'), 'utf8')
    const settings = fs.readFileSync(path.join(setDir(), 'settings.yaml'), 'utf8')
    expect(csv).toBe('$ROW_ID,email,password\nr1,a@example.com,')
    for (const secret of ['pw-secret', 'def-pw']) expect(csv + settings).not.toContain(secret)
    expect(parseTestDataSet(csv, settings).secretsLeftOut).toBe(true)
    const tracked = await simpleGit({ baseDir: repo() }).raw(['ls-files', 'tests/_sets'])
    expect(tracked.trim().split('\n').sort()).toEqual([
      `tests/_sets/${variantId}/sign-up-data-set-1234/data.csv`,
      `tests/_sets/${variantId}/sign-up-data-set-1234/settings.yaml`,
    ])

    state.dataLinks.length = 0
    expect((await appRepo.syncApplicationToMain(app, 'link removed')).committed).toBe(true)
    expect(fs.existsSync(setDir())).toBe(false)
    expect((await simpleGit({ baseDir: repo() }).raw(['ls-files', 'tests/_sets'])).trim()).toBe('')
  })

  it('runs saves to one app one at a time, in order, and runs the next after one fails', async () => {
    const order: string[] = []
    const save = (name: string, ms: number, fail = false) => async () => {
      order.push(`${name} start`)
      await new Promise((r) => setTimeout(r, ms))
      order.push(`${name} end`)
      if (fail) throw new Error(`${name} failed`)
      return name
    }
    const first = appRepo.inSaveQueue('app-q', save('first', 30, true))
    const second = appRepo.inSaveQueue('app-q', save('second', 5))
    const otherApp = appRepo.inSaveQueue('app-other', save('other', 1))
    await expect(first).rejects.toThrow('first failed')
    expect(await second).toBe('second')
    expect(await otherApp).toBe('other')
    expect(order.indexOf('second start')).toBeGreaterThan(order.indexOf('first end'))
    // Another app's save doesn't wait for this app's.
    expect(order.indexOf('other end')).toBeLessThan(order.indexOf('first end'))
  })

  it("lands a full sync and a single test's edit started together, one after the other", async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-q', name: 'Queued' })
    await appRepo.syncApplicationToMain(app, 'first sync')

    const edited = { ...state.testCases[0], description: 'edited while syncing' }
    state.testCases[0] = edited
    await Promise.all([
      appRepo.syncApplicationToMain(app, 'full sync'),
      appRepo.upsertCanonicalOnMain({
        app,
        testCase: edited as unknown as Parameters<typeof appRepo.upsertCanonicalOnMain>[0]['testCase'],
        reason: 'UI edit',
      }),
    ])
    const yaml = fs.readFileSync(path.join(repo(), 'tests/_cases', variantId, 'queued.yaml'), 'utf8')
    expect(parseTestCase(yaml).testCase.description).toBe('edited while syncing')
    expect((await simpleGit({ baseDir: repo() }).status()).isClean()).toBe(true)
  })

  it('returns the version its own save left, when a save that commits is queued right behind it', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    addTestCase({ _id: 'tc-v', name: 'Versioned' })
    await appRepo.syncApplicationToMain(app, 'first sync')
    const head = async () => (await simpleGit({ baseDir: repo() }).revparse(['main'])).trim()
    const before = await head()

    // Hold the queue, so the history save and a later save line up behind it in order.
    let release!: () => void
    const held = appRepo.inSaveQueue(app._id, () => new Promise<void>((r) => { release = r }))
    const history = appRepo.saveApplicationHistory(app, 'nothing new', 'system')
    await new Promise((r) => setTimeout(r, 50))
    // A save behind it that commits something the full sync doesn't read.
    const behind = appRepo.inSaveQueue(app._id, async () => {
      await fsp.writeFile(path.join(repo(), 'notes.txt'), 'a later save\n')
      const g = simpleGit({ baseDir: repo() })
      await g.add(['notes.txt'])
      await g.addConfig('user.email', 't@example.com')
      await g.addConfig('user.name', 'T')
      await g.commit('later save')
    })
    release()
    await held

    expect(await history).toEqual({ version: before, committed: false })
    await behind
    expect(await head()).not.toBe(before)
  })

  it('syncs the app whose tests read a changed Set, once for a burst of changes', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    linkedTest()
    await appRepo.syncApplicationToMain(app, 'first sync')

    // Hold the app's queue so both changes arrive while a sync is waiting.
    let release!: () => void
    const held = appRepo.inSaveQueue(app._id, () => new Promise<void>((r) => { release = r }))
    ;(state.sets.get('set-12345678')!.rows as Array<{ values: Record<string, string> }>)[0].values.email = 'new@example.com'
    state.caseReads = 0
    const changes = [
      appRepo.keepTestDataCurrent('ws-1', { setIds: ['set-12345678'] }, 'row changed'),
      appRepo.keepTestDataCurrent('ws-1', { setIds: ['set-12345678'] }, 'row changed'),
    ]
    await new Promise((r) => setTimeout(r, 20))
    release()
    await held
    await Promise.all(changes)

    expect(state.caseReads).toBe(1)
    expect(fs.readFileSync(path.join(setDir(), 'data.csv'), 'utf8')).toContain('new@example.com')
  })

  it('skips a change that no test reads', async () => {
    const app = seedApp()
    await appRepo.initOnAppCreate(app)
    state.caseReads = 0
    await appRepo.keepTestDataCurrent('ws-1', { setIds: ['set-nobody-reads'], testCaseIds: [null] }, 'row changed')
    expect(state.caseReads).toBe(0)
  })
})
