/**
 * Setting a test up before the generator explores it (ADR 0041), one
 * setup at a time: the browser tool session and the data lookup are stood
 * in for, the run folder is real, so the seed's write and removal are
 * checked on disk. `explorationSetup.realRun.test.ts` runs the same setup
 * against real Playwright.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const hoisted = vi.hoisted(() => ({
  created: [] as Array<{ env?: Record<string, string> }>,
  callTool: vi.fn(),
  close: vi.fn(async () => undefined),
  createFails: false,
  seedSeen: null as string | null,
  resolve: vi.fn(),
}))

vi.mock('../mcpClientFactory.js', () => ({
  createAgentMcpClient: vi.fn(async (_ctx: unknown, overrides?: { env?: Record<string, string> }) => {
    if (hoisted.createFails) throw new Error('spawn failed: secret-looking output')
    hoisted.created.push({ env: overrides?.env })
    return { callTool: hoisted.callTool, close: hoisted.close, getSdkToolSchemas: () => [], excludeTools: () => undefined }
  }),
}))
vi.mock('../mcp/catalogTrimmer.js', () => ({ trimMcpCatalog: () => undefined }))
vi.mock('@server/application/runs/runtimeDataResolver.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveFromValuesForPass: hoisted.resolve,
}))

const { setUpForExploration, SETUP_FAILED_REASON } = await import('../generator.js')
const { SETUP_SEED_MARKER } = await import('@server/application/pipeline/runArtifacts.js')

const PAUSED = 'Running 3 tests using 1 worker\n  ok 1 [project=fixtures] › tests/_fixtures/sign-in-admin.spec.ts:2:5 › Sign in as Admin (10ms)\n### Paused at end of test. ready for interaction'
const failedRun = (file: string, title: string, extra = '') =>
  `Running 3 tests using 1 worker\n  x  1 [project=p] › ${file}:2:5 › ${title} (10ms)\n${extra}\n  1 failed\n    [id=1] [project=p] › ${file}:2:5 › ${title} \n  1 did not run\nError while running the seed test.`

let runDir: string
const file = 'tests/terminate-an-employee.spec.ts'
const group = { name: 'Requires employee:exists', files: [file], dependsOn: ['Provides employee:exists'], requires: ['employee:exists'], signIns: ['s-clerk'], testCaseIds: ['tc-terminate'] }
const signInSteps = [
  { role: 'Admin', name: 'Sign in as Admin', file: 'tests/_fixtures/sign-in-admin.spec.ts' },
  { role: 'Clerk', name: 'Sign in as Clerk', file: 'tests/_fixtures/sign-in-clerk.spec.ts' },
]
let passes = 0
const services = () => ({
  dataEnv: async () => ({ OTTOTESTER_RUN_ID: 'run-1', OTTOTESTER_RUN_TOKEN: 'tok', AUTH_ADMIN_USERNAME: 'a' }),
  lockedOutRoles: new Set<string>(),
  nextPass: () => `explore-${++passes}`,
})
const logs: string[] = []
type SetupOptions = Parameters<typeof setUpForExploration>[0]
const setUp = (svc: ReturnType<typeof services>, over: Partial<SetupOptions> = {}) => setUpForExploration({
  ctx: { runId: 'run-1', runDir, browserConfig: { type: 'webkit', headless: true, timeout: 1000 }, authEnv: {} } as never,
  services: svc,
  testCase: { _id: 'tc-terminate', name: 'Terminate an employee', role: 'Clerk' },
  file,
  group,
  // Every chain test, the one being set up among them, as a run reads them.
  namesByFile: new Map([['tests/create-an-employee.spec.ts', 'Create an employee'], [file, 'Terminate an employee']]),
  signInSteps,
  plan: '{}',
  startUrl: '/pim/viewEmployeeList',
  log: (_level, msg) => { logs.push(msg) },
  ...over,
})

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'explore-setup-'))
  hoisted.created.length = 0
  hoisted.createFails = false
  hoisted.seedSeen = null
  hoisted.callTool.mockReset()
  hoisted.callTool.mockImplementation(async () => {
    hoisted.seedSeen = fs.readFileSync(path.join(runDir, file), 'utf8')
    return { isError: false, content: PAUSED }
  })
  hoisted.close.mockClear()
  hoisted.resolve.mockReset()
  hoisted.resolve.mockResolvedValue({ kind: 'ok', values: { employeeFirstName: 'AutoTest-x1' } })
  logs.length = 0
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

describe('setUpForExploration', () => {
  it('runs the seed under the test\'s run group with a pass of its own, then reads the test\'s values for that pass', async () => {
    const svc = services()
    const res = await setUp(svc)

    expect(res).toMatchObject({ ok: true, pass: `explore-${passes}`, values: { employeeFirstName: 'AutoTest-x1' } })
    expect(hoisted.created).toHaveLength(1)
    expect(hoisted.created[0]!.env).toMatchObject({ OTTOTESTER_RUN_ID: 'run-1', OTTOTESTER_RUN_TOKEN: 'tok', OTTOTESTER_RUN_PASS: `explore-${passes}` })
    expect(hoisted.callTool).toHaveBeenCalledWith(
      'generator_setup_page',
      // The group's project as the config names it, with the run's browser.
      { plan: '{}', project: 'WebKit · Requires employee:exists', seedFile: file },
      // Its own seed, so the browser tool doesn't open the run's instead.
      expect.objectContaining({ timeoutMs: expect.any(Number), ownSeed: true }),
    )
    // The shared chain: no copy.
    expect(hoisted.resolve).toHaveBeenCalledWith('run-1', 'tc-terminate', `explore-${passes}`, undefined)
    // The seed loaded the test's own role and opened its start page, and
    // is gone once setup is done.
    expect(hoisted.seedSeen!.startsWith(SETUP_SEED_MARKER)).toBe(true)
    expect(hoisted.seedSeen).toContain("test.use({ storageState: '.auth/Clerk.json' });")
    expect(hoisted.seedSeen).toContain("await page.goto('/pim/viewEmployeeList');")
    expect(fs.existsSync(path.join(runDir, file))).toBe(false)
    expect(hoisted.close).not.toHaveBeenCalled()
    // Logs name tests and count the values, never a key or a value.
    expect(logs.join('\n')).toContain('setup · done · test: Terminate an')
    expect(logs.join('\n')).toMatch(/it explores with 1 value its prerequisite tests made/)
    expect(logs.join('\n')).not.toContain('employeeFirstName')
    expect(logs.join('\n')).not.toContain('AutoTest-x1')
  })

  it('gives each setup its own pass', async () => {
    const svc = services()
    const first = await setUp(svc)
    const second = await setUp(svc)
    expect(first.ok && second.ok && first.pass !== second.pass).toBe(true)
  })

  it('puts back a script that was at the test\'s file before the seed', async () => {
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(runDir, file), '// the earlier script\n')
    await setUp(services())
    expect(fs.readFileSync(path.join(runDir, file), 'utf8')).toBe('// the earlier script\n')
    expect(fs.readdirSync(path.join(runDir, 'tests'))).toEqual(['terminate-an-employee.spec.ts'])
  })

  it('names a prerequisite test that failed, closes the session and removes the seed', async () => {
    hoisted.callTool.mockResolvedValue({ isError: true, content: failedRun('tests\\create-an-employee.spec.ts', 'Create an employee') })
    const res = await setUp(services())

    expect(res).toEqual({ ok: false, kind: 'generation', reason: 'The prerequisite test "Create an employee" failed while setting up this test, so it wasn\'t explored.' })
    expect(hoisted.close).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(runDir, file))).toBe(false)
    expect(hoisted.resolve).not.toHaveBeenCalled()
  })

  it('records a sign-in lockout before the next setup, which then signs in no more', async () => {
    const svc = services()
    hoisted.callTool.mockResolvedValue({
      isError: true,
      content: failedRun('tests\\_fixtures\\sign-in-admin.spec.ts', 'Sign in as Admin', 'Error: Too many failed attempts. Your account is temporarily locked.'),
    })
    const first = await setUp(svc)
    expect(first).toMatchObject({ ok: false, kind: 'sign-in', reason: 'Setting this test up signs in as "Admin", which was locked out, so it wasn\'t explored.' })
    expect([...svc.lockedOutRoles]).toEqual(['Admin'])

    const second = await setUp(svc)
    expect(second).toEqual({
      ok: false,
      kind: 'sign-in',
      reason: 'Setting this test up signs in as "Admin", which was locked out earlier in this run, so it wasn\'t explored.',
    })
    // No second session, sign-in or seed.
    expect(hoisted.created).toHaveLength(1)
    expect(fs.existsSync(path.join(runDir, file))).toBe(false)
  })

  it('is skipped for a role the heal loop found locked out that a prerequisite signs in as, though the test runs as another', async () => {
    const svc = services()
    svc.lockedOutRoles.add('Admin')
    expect(await setUp(svc)).toMatchObject({ ok: false, kind: 'sign-in' })
    expect(hoisted.created).toHaveLength(0)
  })

  it('is not skipped for a locked-out role its group doesn\'t sign in as', async () => {
    const svc = services()
    svc.lockedOutRoles.add('Admin')
    const res = await setUp(svc, { signInSteps: signInSteps.filter(s => s.role === 'Clerk') })
    expect(res.ok).toBe(true)
    expect(hoisted.created).toHaveLength(1)
  })

  it('gives the general reason for a timeout, with none of the tool\'s output in the log', async () => {
    hoisted.callTool.mockResolvedValue({ isError: true, content: 'MCP tool timed out: generator_setup_page', isTimeout: true })
    expect(await setUp(services())).toEqual({ ok: false, kind: 'generation', reason: SETUP_FAILED_REASON })
    expect(hoisted.close).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(runDir, file))).toBe(false)
    expect(logs.join('\n')).not.toContain('timed out')
  })

  it('gives the general reason when the seed itself failed, never naming the test as its own prerequisite', async () => {
    hoisted.callTool.mockResolvedValue({ isError: true, content: failedRun('tests\\terminate-an-employee.spec.ts', 'Set up "Terminate an employee"') })
    expect(await setUp(services())).toEqual({ ok: false, kind: 'generation', reason: SETUP_FAILED_REASON })
    expect(fs.existsSync(path.join(runDir, file))).toBe(false)
  })

  it('gives the general reason when the seed can\'t be written, and starts no session', async () => {
    // A folder where the test's file goes: the seed can't be read or written.
    fs.mkdirSync(path.join(runDir, file), { recursive: true })
    expect(await setUp(services())).toEqual({ ok: false, kind: 'generation', reason: SETUP_FAILED_REASON })
    expect(hoisted.created).toHaveLength(0)
    expect(hoisted.callTool).not.toHaveBeenCalled()
  })

  it('gives the general reason when the session can\'t start, and removes the seed', async () => {
    hoisted.createFails = true
    expect(await setUp(services())).toEqual({ ok: false, kind: 'generation', reason: SETUP_FAILED_REASON })
    expect(fs.existsSync(path.join(runDir, file))).toBe(false)
    expect(logs.join('\n')).not.toContain('secret-looking')
  })

  it('runs a test with its own copy under its copy\'s project, and reads its values in that copy', async () => {
    const copyGroup = { ...group, name: 'Requires employee:exists (copy for Terminate an employee)', dependsOn: ['Provides employee:exists (copy for Terminate an employee)'], copy: 'tc-terminate', copyFor: 'Terminate an employee' }
    const res = await setUp(services(), { group: copyGroup })

    expect(res.ok).toBe(true)
    expect(hoisted.callTool).toHaveBeenCalledWith('generator_setup_page', expect.objectContaining({ project: `WebKit · ${copyGroup.name}`, seedFile: file }), expect.anything())
    expect(hoisted.resolve).toHaveBeenCalledWith('run-1', 'tc-terminate', `explore-${passes}`, 'tc-terminate')
  })

  it('blocks a test whose copy is refused, never exploring with the shared run\'s values', async () => {
    const reason = '"Terminate an employee" runs in its own copy of a prerequisite chain, but no test of this app asks for that copy (tc-terminate). Plan again.'
    hoisted.resolve.mockResolvedValue({ kind: 'error', code: 'copy-not-found', message: reason })
    const res = await setUp(services(), { group: { ...group, copy: 'tc-terminate', copyFor: 'Terminate an employee' } })

    expect(res).toEqual({ ok: false, kind: 'generation', reason })
    expect(hoisted.close).toHaveBeenCalledTimes(1)
  })

  it('keeps 3b\'s reason for a value that didn\'t resolve for the pass', async () => {
    const reason = 'The prerequisite test "Create an employee" didn\'t hand on employeeId in this run.'
    hoisted.resolve.mockResolvedValue({ kind: 'error', code: 'handed-on-value-missing', message: reason })
    expect(await setUp(services())).toEqual({ ok: false, kind: 'generation', reason })
    expect(hoisted.close).toHaveBeenCalledTimes(1)
  })
})
