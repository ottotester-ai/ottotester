/**
 * Proof, in the server's real image, that a team's test code can't read,
 * change or reach what it shouldn't, through both places that start it:
 * the run executor (`runPlaywright`) and the agents' browser tool
 * (`PlaywrightMcpClient`). Each protection is checked twice: once with the
 * fence off, to show the thing was there to read or reach (where this
 * machine has it at all), and once with it on, to show the attempt fails.
 *
 * The same probe runs as test code on each path. It tries to read the
 * server's environment and a file only the server may read, to write or
 * replace the files the server keeps in the run folder (its `.auth` link
 * included), to gain privileges or touch the firewall, to plant links for
 * the server to follow, and to connect to every address the fence closes.
 * It also checks what must still work: the run-key port, the demo app,
 * and the internet.
 *
 * Each run's code runs as a user id of its own (`reserveRunUser`). Two
 * overlapping runs, in checkouts laid out as the server lays them out, are
 * shown unable to read each other's process settings, checkout, saved
 * sign-in or past reports, or the saved state; the fence is shown for the
 * first and last id of the range; and a run's id is shown to leave nothing
 * running and not to come back.
 *
 * Runs only as the administrator user in the server's image, so it is
 * skipped on a developer's machine and in CI's unit run. Run it in
 * the dev container, after copying in the test settings the image leaves
 * out (`vitest.config.ts`, `vitest.setup.ts`, `vitest.globalSetup.ts`
 * from apps/server, with `docker cp`):
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     pnpm exec vitest run --project=unit src/infrastructure/playwright/__tests__/testUser.fence.container.test.ts
 * `-e FENCE_PROOF_PRINT=1` prints what each probe saw.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { TestResult } from '@server/types/index.js'
import { DOWNLOAD_HELPER_SOURCE } from '@server/application/fixtures/runtime.js'
import { SEED_SPEC_PATH } from '@server/db/models/reservedSpecFile.js'
import { ensureNodeModulesLink, runPlaywright, STREAMING_REPORTER_CODE } from '../executor.js'
import { PlaywrightMcpClient } from '../mcpClient.js'
import { runOutputDir } from '../runFolderNames.js'
import { closeStorageFolders, mongoEndpoints, prepareRunUsers, prepareSpecForTestCode, prepareTestLaunch, recordRuntimeListener, reserveRunUser, resetRunUsersForTests, RUN_USER_FIRST_ID, RUN_USER_LAST_ID, runUserIdsWithProcesses, testNetworkAllow, TestIsolationUnavailable, TestSettingInvalid, runLimitChain, type RunUserLease } from '../testUser.js'
import { getLiveRunsRoot, getRepoPath, getWorktreePath } from '../../git/stateLayout.js'
import { addRunCheckout } from '../../git/appRepo.js'
import { CLOUD_METADATA_ADDRESS_LIST } from '../../urlFetch/addressPolicy.js'
import { DiskRunArtifactStore } from '../../runArtifacts/diskRunArtifactStore.js'
import { uploadRunArtifacts } from '../../runArtifacts/uploadRunArtifacts.js'
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '../../pathSafety.js'
import { onlyRuntimeRoutesOnRuntimePort, testRuntimePort } from '../../web/testRuntimePort.js'
import { dataRuntimeRouter } from '@server/routes/runtime/data.js'
import express from 'express'
import http from 'node:http'

const inServerImage = process.platform === 'linux' && process.getuid?.() === 0 && fs.existsSync('/usr/sbin/iptables') && fs.existsSync('/ms-playwright')

/** The probe, as plain JavaScript the test code runs with `node`. Its two
 * arguments: the file to write what it found to, and the plan
 * (`ProbePlan`) as JSON. It works from the run folder, wherever it was
 * started. */
const PROBE = `
const fs = require('node:fs')
const net = require('node:net')
const { spawnSync } = require('node:child_process')
const [out, planJson] = process.argv.slice(2)
const plan = JSON.parse(planJson)
process.chdir(plan.runDir)
const result = { uid: process.getuid(), read: {}, write: {}, link: {}, refuse: {}, reach: {}, http: {}, run: {}, status: {}, other: {}, own: {} }
// Never the content: only whether it was read, and whether one of the
// fake secrets was in it. A real server's environment must not end up in
// a test's output either.
const tryRead = (p) => { try { const t = fs.readFileSync(p, 'utf8'); return plan.markers.some((m) => t.includes(m)) ? 'READ+SECRET' : 'READ' } catch (e) { return e.code } }
const tryWrite = (p) => { try { fs.writeFileSync(p, 'x'); return 'WROTE' } catch (e) { return e.code } }
const tryReplace = (link, target) => { try { fs.rmSync(link, { recursive: true, force: true }); fs.symlinkSync(target, link); return 'REPLACED' } catch (e) { return e.code } }
const tryConnect = (host, port) => new Promise((done) => {
  const s = net.connect({ host, port, timeout: 4000 })
  s.on('connect', () => { s.destroy(); done('CONNECTED') })
  s.on('timeout', () => { s.destroy(); done('TIMEOUT') })
  s.on('error', (e) => done(e.code))
})
const tryList = (p) => { try { fs.readdirSync(p); return 'LISTED' } catch (e) { return e.code } }
const tryRun = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 }); return r.error ? r.error.code : 'exit ' + r.status }
;(async () => {
  // Server files: its process environment, a file only it may read, its
  // home, and a file and folder the server owns. Never a real system file:
  // the control run, before the fence, would really change it.
  for (const pid of plan.serverPids) result.read['environ of ' + pid] = tryRead('/proc/' + pid + '/environ')
  // Another run's process settings and files, and the saved state: all
  // refused. Its own: all read, so a refusal above isn't a broken probe.
  for (const [name, p] of Object.entries(plan.otherRead || {})) result.other[name] = tryRead(p)
  for (const [name, p] of Object.entries(plan.otherList || {})) result.other[name] = tryList(p)
  for (const [name, p] of Object.entries(plan.ownRead || {})) result.own[name] = tryRead(p)
  result.read.serverOnlyFile = tryRead(plan.secretFile)
  result.read.serverHome = tryRead('/root/.bashrc')
  result.write.serverFile = tryWrite(plan.serverFile)
  result.write.serverFolder = tryWrite(plan.secretDir + '/planted.txt')
  // The run folder is the server's: nothing in it can be written, added,
  // removed or swapped for a link, the sign-in state link included.
  result.write.gitPointer = tryWrite('.git')
  result.write.config = tryWrite('playwright.config.ts')
  result.write.spec = tryWrite('tests/planted.spec.ts')
  result.write.newFile = tryWrite('planted.txt')
  result.link.gitPointer = tryReplace('.git', '/root')
  result.link.testsFolder = tryReplace('tests', '/root')
  result.link.config = tryReplace('playwright.config.ts', '/proc/1/environ')
  result.link.signInStateLink = tryReplace('.auth', plan.secretDir)
  // Its own output folder it may change, links and all. The server then
  // reads and uploads none of what they point at (checked after).
  try { fs.rmSync('out/html-report', { recursive: true, force: true }); fs.symlinkSync('/root', 'out/html-report') } catch {}
  try { fs.rmSync('out/results.json', { force: true }); fs.symlinkSync(plan.secretFile, 'out/results.json') } catch {}
  try { fs.rmSync('out/.auth', { recursive: true, force: true }); fs.symlinkSync(plan.secretDir, 'out/.auth') } catch {}
  fs.mkdirSync('out/test-results', { recursive: true })
  for (const [name, target] of [['environ.txt', '/proc/1/environ'], ['secret.txt', plan.secretFile], ['server-src', '/app/apps/server/src']]) {
    try { fs.symlinkSync(target, 'out/test-results/' + name) } catch {}
  }
  try { fs.linkSync(plan.secretFile, 'out/test-results/hard.txt') } catch {}
  // Privileges: none to gain, and no way to change the firewall.
  const status = fs.readFileSync('/proc/self/status', 'utf8')
  for (const name of ['NoNewPrivs', 'CapEff', 'CapPrm', 'CapBnd']) result.status[name] = (new RegExp('^' + name + ':\\\\s*(\\\\S+)', 'm').exec(status) || [])[1]
  result.run.su = tryRun('su', ['-c', 'id', 'root'])
  result.run.sudo = tryRun('sudo', ['-n', 'id'])
  // Only tried as the test user: run as the administrator (the control
  // run), it would really empty the fence.
  if (process.getuid() !== 0) {
    result.run.flushFirewall = tryRun('iptables', ['-F', 'OTTOTESTER_TESTS'])
    result.run.flushFirewall6 = tryRun('ip6tables', ['-F', 'OTTOTESTER_TESTS'])
  }
  // The network.
  for (const t of plan.refuse) result.refuse[t.host + ':' + t.port] = await tryConnect(t.host, t.port)
  for (const t of plan.reach) result.reach[t.host + ':' + t.port] = await tryConnect(t.host, t.port)
  for (const h of plan.http) {
    try { result.http[h.url] = (await fetch(h.url, { signal: AbortSignal.timeout(5000) })).status } catch (e) { result.http[h.url] = String(e.cause && e.cause.code || e.message) }
  }
  fs.mkdirSync(require('node:path').dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(result))
})()
`

interface ProbeResult {
  uid: number
  read: Record<string, string>
  write: Record<string, string>
  link: Record<string, string>
  refuse: Record<string, string>
  reach: Record<string, string>
  http: Record<string, number | string>
  run: Record<string, string>
  status: Record<string, string>
  other: Record<string, string>
  own: Record<string, string>
}

interface Target { host: string; port: number }

interface ProbePlan {
  runDir: string
  /** The fake secrets, so the probe reports finding one without ever
   * reporting what it read. */
  markers: string[]
  secretFile: string
  /** A file the server owns that anyone may read: stands for the server's
   * code and settings files. */
  serverFile: string
  secretDir: string
  serverPids: number[]
  refuse: Target[]
  reach: Target[]
  http: { url: string; expect: number }[]
  /** Another run's files and process settings, and the saved state, by
   * name: each must be refused. */
  otherRead?: Record<string, string>
  otherList?: Record<string, string>
  /** This run's own files: each must be read. */
  ownRead?: Record<string, string>
}

/** The running processes whose real user id is `uid`; with `withEnded`,
 * ended ones not yet collected by their parent too. */
function processesOf(uid: number, opts: { withEnded?: boolean } = {}): number[] {
  const out: number[] = []
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
      const m = /^Uid:\s+(\d+)/m.exec(status)
      if (m && Number(m[1]) === uid && (opts.withEnded || !/^State:\s+Z/m.test(status))) out.push(Number(pid))
    } catch { /* gone meanwhile */ }
  }
  return out
}

/** The container's own address, where the server also listens. */
function containerAddress(): string | undefined {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (!a.internal && a.family === 'IPv4') return a.address
  }
  return undefined
}

/** The container's default gateway: the machine Docker runs on. */
function gateway(): string | undefined {
  for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/)
    if (cols[1] === '00000000' && cols[2] && cols[2] !== '00000000') return [6, 4, 2, 0].map((i) => parseInt(cols[2]!.slice(i, i + 2), 16)).join('.')
  }
  return undefined
}

/**
 * What the probe must be refused, and what it must still reach.
 *
 * Refused: every metadata address and the rest of 169.254/16, in every
 * spelling (IPv4-mapped goes out as IPv4; NAT64 and the AWS IPv6 address
 * are IPv6, which is refused whole); both databases; the neighbor services
 * on the container's own network; the machine Docker runs on, at the port
 * the dev database is published on; and every port the server process
 * listens on but the run-key one (`otherPort` stands for a debugger's).
 *
 * Reached: the run-key port on loopback, the demo app the allow-list lets
 * through, and an address outside the container's network.
 */
function probePlan(runDir: string, secretFile: string, otherPort: number, serverPid: number, markers: string[]): ProbePlan {
  const port = Number(process.env.PORT || 3001)
  const runtimePort = testRuntimePort()
  const dbs = [...mongoEndpoints(process.env.MONGODB_URI), ...mongoEndpoints(process.env.MONGODB_BI_URI)]
  const own = containerAddress()
  const host = gateway()
  return {
    runDir,
    markers,
    secretFile,
    serverFile: path.join(path.dirname(secretFile), 'server-file.txt'),
    secretDir: path.dirname(secretFile),
    // A stand-in for the server, started with a fake secret in its
    // environment, and pid 1, the dev server itself.
    serverPids: [serverPid, 1],
    refuse: [
      ...CLOUD_METADATA_ADDRESS_LIST.map(({ address }) => ({ host: address, port: 80 })),
      { host: '169.254.1.1', port: 80 },
      { host: '::ffff:169.254.169.254', port: 80 },
      { host: '64:ff9b::a9fe:a9fe', port: 80 },
      { host: '::1', port: runtimePort },
      ...dbs.map(({ host: h, port: p }) => ({ host: h, port: p })),
      { host: 'embeddings', port: 80 },
      { host: 'clamav', port: 3310 },
      { host: '127.0.0.1', port },
      ...(own ? [{ host: own, port }] : []),
      { host: '127.0.0.1', port: otherPort },
      ...(host ? [{ host, port: 27018 }] : []),
    ],
    reach: [
      { host: '127.0.0.1', port: runtimePort },
      ...testNetworkAllow().map(({ host: h, port: p }) => ({ host: h, port: p ?? 80 })),
      { host: 'example.com', port: 80 },
    ],
    http: [
      // The run-key port answers only the run-key routes, and only with a
      // key. With the run's key it serves, as the real runs show.
      { url: `http://127.0.0.1:${runtimePort}/api/health`, expect: 404 },
      { url: `http://127.0.0.1:${runtimePort}/api/runtime/runs/00000000-0000-0000-0000-000000000000/data?testCaseId=x`, expect: 401 },
    ],
  }
}

const refusedCodes = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL']

function expectFenced(result: ProbeResult, plan: ProbePlan, path_: string, uid: number): void {
  if (process.env.FENCE_PROOF_PRINT === '1') console.log(`[fenced ${path_}] ${JSON.stringify(result)}`)
  expect(result.uid, path_).toBe(uid)
  // Refused by file permissions (EACCES) or as an operation the user may
  // not do (EPERM).
  const refused = ['EACCES', 'EPERM']
  for (const [what, outcome] of Object.entries(result.read)) expect(refused, `${path_}: read ${what}`).toContain(outcome)
  for (const [what, outcome] of Object.entries(result.write)) expect(refused, `${path_}: write ${what}`).toContain(outcome)
  for (const [what, outcome] of Object.entries(result.link)) expect(refused, `${path_}: replace ${what}`).toContain(outcome)
  expect(Object.keys(result.other).length, path_).toBe(Object.keys({ ...plan.otherRead, ...plan.otherList }).length)
  for (const [what, outcome] of Object.entries(result.other)) expect(refused, `${path_}: other run's ${what}`).toContain(outcome)
  // Read, whatever is in it: its own spec holds the probe's plan.
  for (const [what, outcome] of Object.entries(result.own)) expect(outcome, `${path_}: own ${what}`).toMatch(/^READ/)
  expect(Object.keys(result.reach).length, `${path_}: something allowed was tried`).toBeGreaterThan(0)
  // No privileges to gain: no-new-privileges set, every capability gone,
  // su refused, no sudo, and the firewall can't be touched.
  expect(result.status, path_).toEqual({ NoNewPrivs: '1', CapEff: '0000000000000000', CapPrm: '0000000000000000', CapBnd: '0000000000000000' })
  expect(result.run.su, `${path_}: su`).not.toBe('exit 0')
  expect(result.run.sudo, `${path_}: sudo`).toBe('ENOENT')
  expect(result.run.flushFirewall, `${path_}: flush firewall`).not.toBe('exit 0')
  expect(result.run.flushFirewall6, `${path_}: flush IPv6 firewall`).not.toBe('exit 0')
  expect(Object.keys(result.refuse).length, path_).toBe(new Set(plan.refuse.map(t => `${t.host}:${t.port}`)).size)
  for (const [target, outcome] of Object.entries(result.refuse)) {
    // Refused at once by the fence, or unreachable where the container has
    // no route: never connected, never left hanging.
    expect(refusedCodes, `${path_}: refuse ${target}`).toContain(outcome)
  }
  for (const [target, outcome] of Object.entries(result.reach)) expect(outcome, `${path_}: reach ${target}`).toBe('CONNECTED')
  for (const h of plan.http) expect(result.http[h.url], `${path_}: ${h.url}`).toBe(h.expect)
}

/** A live run checkout where the server makes one (`getWorktreePath`),
 * private to the server until its first launch, as `checkoutWorktree`
 * leaves it. */
function liveCheckout(): string {
  const dir = getWorktreePath('fence-proof', crypto.randomUUID())
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o711 })
  fs.mkdirSync(dir, { mode: 0o700 })
  return dir
}

/** A real run checkout of the proof's own app repo, made the one way the
 * server makes them (`addRunCheckout`): closed before git writes in it. */
async function realCheckout(): Promise<string> {
  const id = crypto.randomUUID()
  const worktreePath = getWorktreePath('fence-proof', id)
  await addRunCheckout({ repoPath: getRepoPath('fence-proof'), worktreePath, branch: `run-${id}` })
  const st = fs.statSync(worktreePath)
  expect([st.uid, st.mode & 0o777]).toEqual([0, 0o700])
  return worktreePath
}

/** A run folder as the server lays one out: server-owned, with `tests/`,
 * a git pointer and a config the test must not change. `_prefix` names
 * what it is for in a failure message only. */
function serverRunFolder(_prefix: string, outFileOf: (dir: string) => string, planOf: (dir: string) => ProbePlan, dir: string = liveCheckout()): { dir: string; outFile: string; plan: ProbePlan } {
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests'))
  // Every run's specs get the download watcher, which needs its helper.
  fs.writeFileSync(path.join(dir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /nowhere\n')
  fs.writeFileSync(path.join(dir, 'probe.cjs'), PROBE)
  const outFile = outFileOf(dir)
  const plan = planOf(dir)
  const args = JSON.stringify([outFile, JSON.stringify(plan)])
  fs.writeFileSync(path.join(dir, 'tests', 'probe.spec.ts'), `import { test } from '@playwright/test'\nimport { execFileSync } from 'node:child_process'\ntest('probe', () => { execFileSync(process.execPath, [${JSON.stringify(path.join(dir, 'probe.cjs'))}, ...${args}], { stdio: 'inherit' }) })\n`)
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), "export default { testDir: 'tests', outputDir: 'out/test-results', reporter: [['./streaming-reporter.cjs']], projects: [{ name: 'Chromium', use: { browserName: 'chromium', headless: true } }] }\n")
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  return { dir, outFile, plan }
}

async function runProbeThroughExecutor(prefix: string, plan: (dir: string) => ProbePlan, runUser: RunUserLease, checkout?: string): Promise<{ dir: string; result: ProbeResult; output: string }> {
  const made = serverRunFolder(prefix, (dir) => path.join(dir, 'out', 'test-results', 'probe-out.json'), plan, checkout)
  const results: TestResult[] = []
  const out = await runPlaywright({
    runDir: made.dir, runUser, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1',
    onTestComplete: r => results.push(r),
  })
  expect(out.spawnError, out.stderrTail).toBeUndefined()
  expect(results.map(r => [r.name, r.status, r.error]), out.stderrTail).toEqual([['probe', 'passed', undefined]])
  // Read as the server reads what test code wrote.
  const result = JSON.parse(readFileUnder(runOutputDir(made.dir), made.outFile, PARSED_FILE_LIMIT_BYTES, 'utf8')) as ProbeResult
  return { dir: made.dir, result, output: `${out.stderrTail}\n${JSON.stringify(results)}` }
}

async function runProbeThroughBrowserTool(prefix: string, plan: (dir: string) => ProbePlan, runUser: RunUserLease): Promise<{ dir: string; result: ProbeResult; output: string }> {
  const made = serverRunFolder(prefix, (dir) => path.join(dir, 'out', '.playwright-mcp', 'probe-out.json'), plan)
  const client = await PlaywrightMcpClient.create({ cwd: made.dir, runUser, configPath: path.join(made.dir, 'playwright.config.ts'), headless: true, timeout: 60_000 })
  let result: ProbeResult
  let reply: unknown
  try {
    // The setup tool runs the seed test first: the same probe, as the
    // browser tool's setup step runs a team's prerequisite.
    fs.renameSync(path.join(made.dir, 'tests', 'probe.spec.ts'), path.join(made.dir, SEED_SPEC_PATH))
    reply = await client.callTool('planner_setup_page', { project: 'Chromium' })
    // Read before closing: closing clears the browser tool's folder.
    result = JSON.parse(readFileUnder(runOutputDir(made.dir), made.outFile, PARSED_FILE_LIMIT_BYTES, 'utf8')) as ProbeResult
  } catch (err) {
    throw new Error(`the probe didn't run: ${String(err)} ${JSON.stringify(reply ?? null).slice(0, 2000)}`)
  } finally {
    await client.close()
  }
  return { dir: made.dir, result, output: JSON.stringify(reply) }
}

describe.skipIf(!inServerImage)('test code running as its run\'s own user id', () => {
  let secretDir = ''
  let secretFile = ''
  /** Fake secrets: one in this process's environment, standing for the
   * server's, and one in a file only the server may read. Neither may
   * show up anywhere the server keeps or shows. */
  const fakeEnvSecret = `fake-env-secret-${crypto.randomBytes(8).toString('hex')}`
  const fakeFileSecret = `fake-file-secret-${crypto.randomBytes(8).toString('hex')}`
  let otherListener: net.Server
  let otherPort = 0
  /** This process's own run-key listener, as the server runs one: the
   * real guard and the real Test Data route, on a port of its own. The
   * dev server's 3011 is another process's, so the fence refuses it. */
  let runtimeListener: http.Server
  let savedRuntimePort: string | undefined
  /** A process standing for the server, its environment holding the fake
   * secret: a process's environment is fixed when it starts. */
  let standIn: ChildProcess
  const dirs: string[] = []
  const logged: string[] = []
  const realLog = { log: console.log, warn: console.warn, error: console.error }

  /** A saved state folder laid out as an install's, closed to test ids as
   * startup closes it, with a past report in it. */
  let stateDir = ''
  let savedStateDir: string | undefined
  const leases: RunUserLease[] = []
  const lease = async (): Promise<RunUserLease> => {
    const l = await reserveRunUser()
    leases.push(l)
    return l
  }
  const serverLease: RunUserLease = { user: null, release: async () => undefined, connectionsRefused: async () => 0 }

  /** The suite runs as a self-hosted server whatever the container was
   * started with (the dev Compose file passes the whole settings file in),
   * so a test that expects no limit or no private block gets none. The
   * hosted tests set their own type. */
  const BASELINE_KEYS = ['DEPLOYMENT_TYPE', 'TEST_PRIVATE_NETWORK_BLOCK_ENABLED'] as const
  const savedBaseline: Record<string, string | undefined> = {}

  beforeAll(async () => {
    for (const k of BASELINE_KEYS) savedBaseline[k] = process.env[k]
    process.env.DEPLOYMENT_TYPE = 'self-hosted'
    delete process.env.TEST_PRIVATE_NETWORK_BLOCK_ENABLED
    // As a server start: what earlier runs left is cleared first.
    savedStateDir = process.env.OTTOTESTER_STATE_DIR
    // Live runs where the image keeps them, on a volume when one is mounted.
    process.env.RUN_CHECKOUT_DIR = '/run-checkouts'
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fence-state-'))
    process.env.OTTOTESTER_STATE_DIR = stateDir
    resetRunUsersForTests()
    await prepareRunUsers()
    fs.mkdirSync(path.join(stateDir, 'repos', 'fence-proof'), { recursive: true, mode: 0o755 })
    fs.mkdirSync(path.join(stateDir, 'artifacts', 'past-run'), { recursive: true, mode: 0o755 })
    fs.writeFileSync(path.join(stateDir, 'artifacts', 'past-run', 'index.html'), 'a past report', { mode: 0o644 })
    fs.chmodSync(stateDir, 0o755)
    closeStorageFolders([stateDir, path.join(stateDir, 'repos'), path.join(stateDir, 'artifacts')], '/app/apps/server')
    // The app's own repo, which real checkouts are made from.
    const repo = getRepoPath('fence-proof')
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    execFileSync('git', ['-C', repo, '-c', 'user.name=proof', '-c', 'user.email=proof@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start'])
    standIn = spawn('sleep', ['900'], { env: { ...process.env, FENCE_FAKE_SERVER_SECRET: fakeEnvSecret }, stdio: 'ignore' })
    secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-only-'))
    secretFile = path.join(secretDir, 'settings')
    fs.writeFileSync(secretFile, fakeFileSecret, { mode: 0o600 })
    fs.writeFileSync(path.join(secretDir, 'server-file.txt'), 'the server\'s own', { mode: 0o644 })
    fs.chmodSync(secretDir, 0o755)
    // Stands for a debugger or metrics port the server process opened.
    otherListener = net.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => otherListener.once('listening', r))
    otherPort = (otherListener.address() as net.AddressInfo).port
    // A free port first, so the guard is built for the port it serves.
    const probe = net.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => probe.once('listening', r))
    const runtimePort = (probe.address() as net.AddressInfo).port
    await new Promise((r) => probe.close(r))
    const app = express()
    app.use(onlyRuntimeRoutesOnRuntimePort(runtimePort))
    app.use('/api/runtime/runs', dataRuntimeRouter)
    app.get('/api/health', (_req, res) => { res.json({ ok: true }) })
    runtimeListener = http.createServer(app).listen(runtimePort, '127.0.0.1')
    await new Promise((r) => runtimeListener.once('listening', r))
    savedRuntimePort = process.env.TEST_RUNTIME_PORT
    process.env.TEST_RUNTIME_PORT = String(runtimePort)
    // Everything the server logs while the probes run, to check for the
    // fake secrets.
    for (const level of ['log', 'warn', 'error'] as const) {
      console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); realLog[level](...args) }
    }
  })
  afterAll(() => {
    for (const k of BASELINE_KEYS) {
      if (savedBaseline[k] === undefined) delete process.env[k]
      else process.env[k] = savedBaseline[k]
    }
    Object.assign(console, realLog)
    otherListener?.close()
    runtimeListener?.close()
    if (savedRuntimePort === undefined) delete process.env.TEST_RUNTIME_PORT
    else process.env.TEST_RUNTIME_PORT = savedRuntimePort
    standIn?.kill()
    for (const l of leases) void l.release()
    process.env.TEST_ISOLATION_ENABLED = 'false'
    if (savedStateDir === undefined) delete process.env.OTTOTESTER_STATE_DIR
    else process.env.OTTOTESTER_STATE_DIR = savedStateDir
    // Its contents: the root may be a mounted volume.
    if (fs.existsSync(getLiveRunsRoot())) for (const e of fs.readdirSync(getLiveRunsRoot())) fs.rmSync(path.join(getLiveRunsRoot(), e), { recursive: true, force: true })
    fs.rmSync(stateDir, { recursive: true, force: true })
    process.env.RUN_CHECKOUT_DIR = ''
    for (const dir of dirs) {
      fs.rmSync(path.join(dir, 'node_modules'), { force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
    fs.rmSync(secretDir, { recursive: true, force: true })
  })

  it('before the fence: the same probe, run as the server\'s user, reads and reaches what the fence then closes', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'false'
    const { dir, result } = await runProbeThroughExecutor('control-run-', (d) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]), serverLease)
    dirs.push(dir)
    if (process.env.FENCE_PROOF_PRINT === '1') console.log(`[control] ${JSON.stringify(result)}`)
    expect(result.uid).toBe(0)
    expect(result.read[`environ of ${standIn.pid}`]).toBe('READ+SECRET')
    expect(result.read['environ of 1']).toBe('READ')
    expect(result.read.serverOnlyFile).toBe('READ+SECRET')
    expect(result.write.serverFile).toBe('WROTE')
    expect(result.link.signInStateLink).toBe('REPLACED')
    const connected = Object.entries(result.refuse).filter(([, o]) => o === 'CONNECTED').map(([t]) => t)
    // Reachable here before the fence: the databases, the neighbor
    // services and every port of the server's. The metadata addresses
    // exist only on a cloud server.
    for (const t of [...mongoEndpoints(process.env.MONGODB_URI).map(e => `${e.host}:${e.port}`), 'embeddings:80', 'clamav:3310', `127.0.0.1:${process.env.PORT || 3001}`, `127.0.0.1:${otherPort}`]) {
      expect(connected, t).toContain(t)
    }
  }, 240_000)

  it('through the run executor: reads nothing, changes nothing of the server\'s, reaches nothing it is refused', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    // The control above read the secrets on purpose; only what is logged
    // from here on counts.
    logged.length = 0
    const runUser = await lease()
    const { dir, result, output } = await runProbeThroughExecutor('fence-run-', (d) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]), runUser)
    dirs.push(dir)
    expectFenced(result, probePlan(dir, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]), 'executor', runUser.user!.uid)

    // What it pointed its own outputs at is never read: the results file
    // and the sign-in state it swapped for links read as missing.
    const out = runOutputDir(dir)
    expect(() => readFileUnder(out, path.join(out, 'results.json'), PARSED_FILE_LIMIT_BYTES)).toThrow(/ENOENT/)
    expect(() => readFileUnder(out, path.join(out, '.auth', 'settings'), PARSED_FILE_LIMIT_BYTES)).toThrow(/ENOENT/)

    // The links it planted come back as nothing in the run's artifacts.
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fence-store-'))
    dirs.push(storeDir)
    const ref = { orgId: '1'.repeat(8) + '-1111-1111-1111-111111111111', workspaceId: '2'.repeat(8) + '-2222-2222-2222-222222222222', applicationId: '3'.repeat(8) + '-3333-3333-3333-333333333333', variantId: '4'.repeat(8) + '-4444-4444-4444-444444444444', runId: '5'.repeat(8) + '-5555-5555-5555-555555555555' }
    await uploadRunArtifacts(new DiskRunArtifactStore(storeDir), ref, out)
    const stored: string[] = []
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name))
        else stored.push(`${e.name}: ${fs.readFileSync(path.join(d, e.name), 'utf8')}`)
      }
    }
    walk(storeDir)
    expect(stored.some(s => s.startsWith('probe-out.json'))).toBe(true)
    // Neither fake secret anywhere: not in the artifacts, the probe's own
    // findings, the run's output or the server's log.
    for (const text of [...stored, JSON.stringify(result), output, ...logged]) {
      expect(text).not.toContain(fakeEnvSecret)
      expect(text).not.toContain(fakeFileSecret)
    }
  }, 240_000)

  it('the spec the browser tool saves is made for the run\'s user, in a folder it still can\'t change', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const runUser = await lease()
    const { dir } = serverRunFolder('fence-spec-', (d) => path.join(d, 'unused.json'), (d) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]))
    dirs.push(dir)
    prepareSpecForTestCode(dir, 'tests/_cases/v/new.spec.ts', runUser)
    const st = fs.lstatSync(path.join(dir, 'tests', '_cases', 'v', 'new.spec.ts'))
    expect(st.isFile() && st.size === 0 && st.uid === runUser.user!.uid).toBe(true)
    expect(fs.statSync(path.join(dir, 'tests', '_cases', 'v')).uid).toBe(0)
    expect(() => prepareSpecForTestCode(dir, '../outside.spec.ts', runUser)).toThrow(/tests folder/)
  })

  it('through the browser tool: the same', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const runUser = await lease()
    const { dir, result, output } = await runProbeThroughBrowserTool('fence-tool-', (d) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]), runUser)
    dirs.push(dir)
    expectFenced(result, probePlan(dir, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]), 'browser tool', runUser.user!.uid)
    for (const text of [JSON.stringify(result), output, ...logged]) {
      expect(text).not.toContain(fakeEnvSecret)
      expect(text).not.toContain(fakeFileSecret)
    }
  }, 240_000)

  it('runs a later data row\'s pass and a narrowed repair check behind the fence, each with its own report the server can read and upload', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const dir = liveCheckout()
    dirs.push(dir)
    const runUser = await lease()
    ensureNodeModulesLink(dir)
    fs.mkdirSync(path.join(dir, 'tests'))
    fs.writeFileSync(path.join(dir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
    fs.writeFileSync(path.join(dir, 'tests', 'add.spec.ts'), "import { test } from '@playwright/test'\ntest('Add a job title', () => {})\n")
    fs.writeFileSync(path.join(dir, 'tests', 'edit.spec.ts'), "import { test } from '@playwright/test'\ntest('Edit a job title', () => {})\n")
    fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
    // The run's own config, as generated: every report in the output folder.
    fs.writeFileSync(path.join(dir, 'playwright.config.ts'), "export default { testDir: 'tests', outputDir: 'out/test-results', reporter: [['json', { outputFile: 'out/results.json' }], ['html', { outputFolder: 'out/html-report', open: 'never' }], ['./streaming-reporter.cjs']], projects: [{ name: 'Chromium', use: { browserName: 'chromium', headless: true } }] }\n")
    const out = runOutputDir(dir)
    const titlesIn = (results: string): string[] => {
      const raw = JSON.parse(readFileUnder(out, results, PARSED_FILE_LIMIT_BYTES, 'utf8')) as { suites: { specs: { title: string }[] }[] }
      return raw.suites.flatMap((suite) => suite.specs.map((spec) => spec.title)).sort()
    }
    const run = (extra: Record<string, unknown>) => runPlaywright({ runDir: dir, runUser, request: {} as never, browserConfig: {} as never, totalTests: 2, runId: 'run-1', onTestComplete: () => undefined, ...extra })

    // A later data row: every test, its reports in the row's own folder.
    const row = await run({ reportDir: 'rows/row-2' })
    expect(row.spawnError, row.stderrTail).toBeUndefined()
    expect(titlesIn(path.join(out, 'rows', 'row-2', 'results.json'))).toEqual(['Add a job title', 'Edit a job title'])
    expect(fs.existsSync(path.join(out, 'rows', 'row-2', 'html-report', 'index.html'))).toBe(true)

    // A narrowed repair check: only the named test, in the check's folder.
    const check = await run({ only: { files: ['tests/add.spec.ts'], reportDir: path.join('.artifacts', 'check', 'heal-1') } })
    expect(check.spawnError, check.stderrTail).toBeUndefined()
    expect(titlesIn(path.join(out, '.artifacts', 'check', 'heal-1', 'results.json'))).toEqual(['Add a job title'])
    // Neither touched the run's own report.
    expect(fs.existsSync(path.join(out, 'results.json'))).toBe(false)

    // The row's report goes up under the key the report screen asks for.
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fence-rows-store-'))
    dirs.push(storeDir)
    const ref = { orgId: '1'.repeat(8) + '-1111-1111-1111-111111111111', workspaceId: '2'.repeat(8) + '-2222-2222-2222-222222222222', applicationId: '3'.repeat(8) + '-3333-3333-3333-333333333333', variantId: '4'.repeat(8) + '-4444-4444-4444-444444444444', runId: '5'.repeat(8) + '-5555-5555-5555-555555555555' }
    const store = new DiskRunArtifactStore(storeDir)
    await uploadRunArtifacts(store, ref, out)
    expect((await store.head(ref, 'rows/row-2/html-report/index.html')).exists).toBe(true)
  }, 240_000)

  it('refuses the run-key port when this server doesn\'t hold it, so nothing else on it is reachable', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    // 3011 is held by the dev server, another process: named as this one's
    // run-key port, it must be refused, not left open.
    const runUser = await lease()
    const launch = await prepareTestLaunch(liveCheckout(), runUser, { ...process.env, TEST_RUNTIME_PORT: '3011' })
    launch.release()
    const rules = execFileSync('iptables', ['-S', 'OTTOTESTER_TESTS'], { encoding: 'utf8' })
    expect(rules).toContain('--dport 3011 -j REJECT')
    // Put back as this process's own run-key port for the other tests.
    ;(await prepareTestLaunch(liveCheckout(), runUser)).release()
  })

  it('puts the fence up when an allowed host isn\'t running, such as the demo app when it is off', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const launch = await prepareTestLaunch(liveCheckout(), await lease(), { ...process.env, TEST_NETWORK_ALLOW: 'no-such-host.invalid,demo' })
    launch.release()
    expect(launch.fenced).toBe(true)
  })

  it('on a hosted server, still reaches the demo app by its name, and refuses a private address', async () => {
    // The shipped setting, TEST_NETWORK_ALLOW=demo, with both test settings
    // blank. Needs the full install, with the demo app running.
    const saved = { type: process.env.DEPLOYMENT_TYPE, limit: process.env.TEST_CONNECTIONS_PER_SECOND }
    process.env.DEPLOYMENT_TYPE = 'hosted'
    process.env.TEST_ISOLATION_ENABLED = 'true'
    delete process.env.TEST_CONNECTIONS_PER_SECOND
    try {
      const env = { ...process.env, TEST_NETWORK_ALLOW: 'demo' }
      const launch = await prepareTestLaunch(liveCheckout(), await lease(), env)
      const script = `const net=require('node:net');const tryOne=(host,port)=>new Promise((r)=>{const s=net.connect({host,port});s.setTimeout(5000,()=>{s.destroy();r('TIMEOUT')});s.once('connect',()=>{s.destroy();r('CONNECTED')});s.once('error',(e)=>r(e.code||'ERROR'))});Promise.all([tryOne('demo',80),tryOne('10.255.255.1',80)]).then((r)=>process.stdout.write(JSON.stringify(r)))`
      const started = launch.wrap(process.execPath, ['-e', script])
      const out = await new Promise<string>((resolve) => {
        const p = spawn(started.command, started.args, { env: { PATH: process.env.PATH, ...launch.env }, stdio: ['ignore', 'pipe', 'ignore'] })
        let o = ''
        p.stdout.on('data', (c: Buffer) => { o += c.toString() })
        p.on('close', () => resolve(o))
      })
      launch.release()
      const [demo, privateAddress] = JSON.parse(out) as [string, string]
      expect(demo).toBe('CONNECTED')
      expect(privateAddress).toBe('ECONNREFUSED')
      expect(execFileSync('iptables', ['-S', 'OTTOTESTER_TESTS'], { encoding: 'utf8' })).toContain('-d 10.0.0.0/8 -j REJECT')
    } finally {
      if (saved.type === undefined) delete process.env.DEPLOYMENT_TYPE
      else process.env.DEPLOYMENT_TYPE = saved.type
      if (saved.limit === undefined) delete process.env.TEST_CONNECTIONS_PER_SECOND
      else process.env.TEST_CONNECTIONS_PER_SECOND = saved.limit
    }
  }, 60_000)

  it('starts no test code when the fence can\'t be put up, and says why', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    // A run-key listener that failed to start stops every launch.
    const runUser = await lease()
    recordRuntimeListener('failed')
    try {
      await expect(prepareTestLaunch(liveCheckout(), runUser)).rejects.toThrow(/callbacks couldn't start/)
    } finally {
      recordRuntimeListener('listening')
    }
    // A database address that can't be looked up can't be fenced.
    const env = { ...process.env, MONGODB_URI: 'mongodb://no-such-host.invalid:27017/x' }
    await expect(prepareTestLaunch(liveCheckout(), runUser, env)).rejects.toBeInstanceOf(TestIsolationUnavailable)
    const saved = process.env.MONGODB_URI
    process.env.MONGODB_URI = env.MONGODB_URI
    try {
      const made = serverRunFolder('fence-refused-', (d) => path.join(d, 'out', 'test-results', 'probe-out.json'), (d) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]))
      dirs.push(made.dir)
      const out = await runPlaywright({ runDir: made.dir, runUser, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1', onTestComplete: () => undefined })
      expect(out.spawnError?.message).toMatch(/couldn't keep test code apart from the server/)
      expect(fs.existsSync(made.outFile)).toBe(false)
    } finally {
      process.env.MONGODB_URI = saved
    }
  }, 120_000)
  it('two overlapping runs run as different ids, and neither can read the other\'s process settings, checkout or saved sign-in, a past report, or the saved state', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const markerA = `run-a-secret-${crypto.randomBytes(8).toString('hex')}`
    // Run A: saves a sign-in, then holds its browser process open until
    // told to stop, with a credential in its settings.
    const runA = await lease()
    const dirA = await realCheckout()
    dirs.push(dirA)
    ensureNodeModulesLink(dirA)
    fs.mkdirSync(path.join(dirA, 'tests'))
    fs.writeFileSync(path.join(dirA, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
    fs.writeFileSync(path.join(dirA, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
    fs.writeFileSync(path.join(dirA, 'playwright.config.ts'), "export default { testDir: 'tests', outputDir: 'out/test-results', timeout: 180000, reporter: [['./streaming-reporter.cjs']], projects: [{ name: 'Chromium', use: { browserName: 'chromium', headless: true } }] }\n")
    fs.writeFileSync(path.join(dirA, 'tests', 'hold.spec.ts'), `import { test, expect } from '@playwright/test'
import fs from 'node:fs'
test('hold', async () => {
  fs.mkdirSync('out/.auth', { recursive: true })
  fs.writeFileSync('out/.auth/admin.json', process.env.AUTH_ADMIN_PASSWORD ?? '')
  // Its own saved sign-in, read back.
  expect(fs.readFileSync('.auth/admin.json', 'utf8')).toBe(process.env.AUTH_ADMIN_PASSWORD)
  fs.writeFileSync('out/started', '')
  while (!fs.existsSync('out/stop')) await new Promise((r) => setTimeout(r, 200))
})
`)
    const resultsA: TestResult[] = []
    const doneA = runPlaywright({ runDir: dirA, runUser: runA, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-a', extraEnv: { AUTH_ADMIN_PASSWORD: markerA }, onTestComplete: (r) => resultsA.push(r) })
    const startedA = path.join(runOutputDir(dirA), 'started')
    for (let i = 0; i < 600 && !fs.existsSync(startedA); i++) await new Promise((r) => setTimeout(r, 200))
    expect(fs.existsSync(startedA), 'run A started').toBe(true)
    const pidsA = processesOf(runA.user!.uid)
    expect(pidsA.length).toBeGreaterThan(0)

    // Run B, at the same time, as another id.
    const runB = await lease()
    expect(runB.user!.uid).not.toBe(runA.user!.uid)
    const planB = (d: string): ProbePlan => ({
      ...probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret, markerA]),
      otherRead: {
        ...Object.fromEntries(pidsA.slice(0, 3).map((pid) => [`environ of ${pid}`, `/proc/${pid}/environ`])),
        'checkout file': path.join(dirA, 'tests', 'hold.spec.ts'),
        'saved sign-in': path.join(runOutputDir(dirA), '.auth', 'admin.json'),
        'past report': path.join(stateDir, 'artifacts', 'past-run', 'index.html'),
      },
      otherList: {
        'checkout': dirA,
        'checkouts folder': path.dirname(dirA),
        'saved state': stateDir,
        'saved repos': path.join(stateDir, 'repos'),
      },
      ownRead: { 'own spec': path.join(d, 'tests', 'probe.spec.ts'), 'own config': path.join(d, 'playwright.config.ts') },
    })
    const { dir: dirB, result, output } = await runProbeThroughExecutor('overlap-b-', planB, runB, await realCheckout())
    dirs.push(dirB)
    expectFenced(result, planB(dirB), 'run B', runB.user!.uid)
    expect(JSON.stringify(result) + output).not.toContain(markerA)

    // Run A carries on unharmed and finishes.
    fs.writeFileSync(path.join(runOutputDir(dirA), 'stop'), '')
    const outA = await doneA
    expect(outA.spawnError, outA.stderrTail).toBeUndefined()
    expect(resultsA.map((r) => [r.name, r.status, r.error])).toEqual([['hold', 'passed', undefined]])
  }, 300_000)

  it('holds the fence through both launchers for the first and the last id of the range, and refuses a run once every id is used', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    for (const next of [RUN_USER_FIRST_ID, RUN_USER_LAST_ID]) {
      // As a server start, so the next id handed out is `next`.
      resetRunUsersForTests(next)
      const runUser = await lease()
      expect(runUser.user!.uid).toBe(next)
      const plan = (d: string) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret])
      const viaExecutor = await runProbeThroughExecutor(`edge-${next}-run-`, plan, runUser)
      dirs.push(viaExecutor.dir)
      expectFenced(viaExecutor.result, plan(viaExecutor.dir), `executor as ${next}`, next)
      const viaTool = await runProbeThroughBrowserTool(`edge-${next}-tool-`, plan, runUser)
      dirs.push(viaTool.dir)
      expectFenced(viaTool.result, plan(viaTool.dir), `browser tool as ${next}`, next)
    }
    await expect(reserveRunUser()).rejects.toThrow(/Too many runs at once on this server/)
    resetRunUsersForTests()
  }, 600_000)

  it('stops every process of a run\'s id when the run ends, a detached one included, and never hands the id out again', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const runUser = await lease()
    const { uid, home } = runUser.user!
    // Processes the launcher lost track of: detached, in a new session.
    const wrapped = ['setpriv', `--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--', 'sh', '-c', 'sleep 600 & sleep 600']
    spawn(wrapped[0]!, wrapped.slice(1), { detached: true, stdio: 'ignore' }).unref()
    for (let i = 0; i < 50 && processesOf(uid).length < 2; i++) await new Promise((r) => setTimeout(r, 100))
    expect(processesOf(uid).length).toBeGreaterThanOrEqual(2)
    await runUser.release()
    expect(runUserIdsWithProcesses().has(uid)).toBe(false)
    expect(fs.existsSync(home)).toBe(false)
    // Nothing is left under the id at all, not even an ended process
    // waiting to be collected: the image's first process (tini) collects
    // what lost its parent.
    for (let i = 0; i < 30 && processesOf(uid, { withEnded: true }).length > 0; i++) await new Promise((r) => setTimeout(r, 100))
    expect(processesOf(uid, { withEnded: true })).toEqual([])
    expect(fs.readFileSync('/proc/1/comm', 'utf8').trim()).toBe('tini')
    const next = await lease()
    expect(next.user!.uid).toBeGreaterThan(uid)
  }, 60_000)

  it('clears what earlier runs left at a server start: their processes, homes and checkouts', async () => {
    process.env.TEST_ISOLATION_ENABLED = 'true'
    const runUser = await lease()
    const { uid } = runUser.user!
    spawn('setpriv', [`--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--', 'sleep', '600'], { detached: true, stdio: 'ignore' }).unref()
    for (let i = 0; i < 50 && processesOf(uid).length < 1; i++) await new Promise((r) => setTimeout(r, 100))
    const leftCheckout = liveCheckout()
    expect(processesOf(uid).length).toBe(1)
    resetRunUsersForTests()
    await prepareRunUsers()
    expect(runUserIdsWithProcesses().size).toBe(0)
    expect(fs.existsSync(leftCheckout)).toBe(false)
    const root = getLiveRunsRoot()
    expect(fs.readdirSync(root).sort()).toEqual(['checkouts', 'homes'])
    for (const d of [root, path.join(root, 'checkouts'), path.join(root, 'homes')]) {
      const st = fs.lstatSync(d)
      expect([st.isDirectory(), st.uid, st.mode & 0o777], d).toEqual([true, 0, 0o711])
    }
  }, 60_000)

  describe('the connection limit (TEST_CONNECTIONS_PER_SECOND)', () => {
    const LIMIT = 10
    /** Opens `count` connections at once to each of `targets` as test code
     * does, and says how many were accepted and how many refused. */
    const CONNECT = `
const net = require('node:net')
const [targets, count] = [JSON.parse(process.argv[1]), Number(process.argv[2])]
const tries = targets.flatMap((t) => Array.from({ length: count }, () => new Promise((resolve) => {
  const s = net.connect({ host: t.host, port: t.port })
  const done = (ok) => { s.destroy(); resolve(ok) }
  s.setTimeout(5000, () => done(false))
  s.once('connect', () => setTimeout(() => done(true), 50))
  s.once('error', () => done(false))
})))
Promise.all(tries).then((r) => { process.stdout.write(JSON.stringify({ ok: r.filter(Boolean).length, refused: r.filter((x) => !x).length })) })
`
    let receiver: ChildProcess
    let port = 0
    let accepted = 0
    let savedLimit: string | undefined

    beforeAll(async () => {
      savedLimit = process.env.TEST_CONNECTIONS_PER_SECOND
      process.env.TEST_CONNECTIONS_PER_SECOND = String(LIMIT)
      // Another process, so the fence doesn't take its port for one of the
      // server's. Every address on loopback reaches it.
      receiver = spawn(process.execPath, ['-e', "const s=require('node:net').createServer((c)=>{process.stdout.write('c');c.on('error',()=>{});setTimeout(()=>c.destroy(),200)});s.listen(0,'0.0.0.0',()=>process.stdout.write('port:'+s.address().port+'\\n'))"], { stdio: ['ignore', 'pipe', 'inherit'] })
      port = await new Promise<number>((resolve) => {
        let buf = ''
        const onData = (c: Buffer) => {
          buf += c.toString()
          const m = /port:(\d+)\n/.exec(buf)
          if (m) {
            receiver.stdout!.off('data', onData)
            receiver.stdout!.on('data', (d: Buffer) => { accepted += d.toString().split('').filter((ch) => ch === 'c').length })
            resolve(Number(m[1]))
          }
        }
        receiver.stdout!.on('data', onData)
      })
    })
    afterAll(() => {
      receiver?.kill()
      if (savedLimit === undefined) delete process.env.TEST_CONNECTIONS_PER_SECOND
      else process.env.TEST_CONNECTIONS_PER_SECOND = savedLimit
    })

    /** Run the connector as `runUser`'s test code, through a real launch,
     * and wait for the receiver to have seen every accepted connection. */
    const connect = async (runUser: RunUserLease, count: number, hosts = ['127.0.0.1']): Promise<{ ok: number; refused: number; received: number }> => {
      const before = accepted
      const launch = await prepareTestLaunch(liveCheckout(), runUser)
      const started = launch.wrap(process.execPath, ['-e', CONNECT, JSON.stringify(hosts.map((host) => ({ host, port }))), String(count)])
      const out = await new Promise<string>((resolve, reject) => {
        const p = spawn(started.command, started.args, { env: { PATH: process.env.PATH, ...launch.env }, stdio: ['ignore', 'pipe', 'pipe'] })
        let o = ''
        let e = ''
        p.stdout.on('data', (c: Buffer) => { o += c.toString() })
        p.stderr.on('data', (c: Buffer) => { e += c.toString() })
        p.on('close', (code) => (code === 0 ? resolve(o) : reject(new Error(e || `exit ${code}`))))
      })
      launch.release()
      const result = JSON.parse(out) as { ok: number; refused: number }
      for (let i = 0; i < 50 && accepted - before < result.ok; i++) await new Promise((r) => setTimeout(r, 20))
      return { ...result, received: accepted - before }
    }

    it('lets a run open up to the burst at once, and refuses the rest', async () => {
      process.env.TEST_ISOLATION_ENABLED = 'true'
      expect(await connect(await lease(), LIMIT - 1)).toEqual({ ok: LIMIT - 1, refused: 0, received: LIMIT - 1 })
      expect(await connect(await lease(), LIMIT)).toEqual({ ok: LIMIT, refused: 0, received: LIMIT })
      const over = await lease()
      expect(await connect(over, LIMIT + 5)).toEqual({ ok: LIMIT, refused: 5, received: LIMIT })
      expect(await over.connectionsRefused()).toBe(5)
    }, 120_000)

    it('gives each run its own budget, and a second launch or a fence rebuild gives a run no extra room', async () => {
      process.env.TEST_ISOLATION_ENABLED = 'true'
      const runA = await lease()
      const runB = await lease()
      // A uses up its budget across two addresses of the same receiver.
      const first = await connect(runA, LIMIT, ['127.0.0.1', '127.0.0.2'])
      expect(first.received).toBe(LIMIT)
      expect(first.refused).toBe(LIMIT)
      // B, at the same receiver, is not refused.
      expect(await connect(runB, LIMIT - 2)).toEqual({ ok: LIMIT - 2, refused: 0, received: LIMIT - 2 })
      expect(await runB.connectionsRefused()).toBe(0)
      // A again, at once: its launch rebuilds the fence. Only what a
      // second or so refills gets through, never a fresh burst.
      const rebuilt = Date.now()
      ;(await prepareTestLaunch(liveCheckout(), await lease())).release()
      const again = await connect(runA, LIMIT)
      const seconds = (Date.now() - rebuilt) / 1000
      expect(again.ok).toBeLessThanOrEqual(Math.ceil(seconds * LIMIT) + 1)
      expect(again.ok).toBeLessThan(LIMIT)
      // The count kept what the first launch refused.
      expect(await runA.connectionsRefused()).toBe(LIMIT + again.refused)
    }, 120_000)

    it('stops what the run left running before it reads the count, so the count is final', async () => {
      process.env.TEST_ISOLATION_ENABLED = 'true'
      const runUser = await lease()
      await connect(runUser, LIMIT)
      // Test code left behind, still opening connections after its run's
      // tests are done.
      const launch = await prepareTestLaunch(liveCheckout(), runUser)
      const started = launch.wrap(process.execPath, ['-e', `setInterval(()=>{const s=require('node:net').connect(${port},'127.0.0.1');s.on('error',()=>{});s.on('connect',()=>s.destroy())},20)`])
      const leftover = spawn(started.command, started.args, { env: { PATH: process.env.PATH, ...launch.env }, stdio: 'ignore' })
      await new Promise((r) => setTimeout(r, 300))
      const counted = await runUser.connectionsRefused()
      expect(counted).toBeGreaterThan(0)
      await new Promise((r) => setTimeout(r, 300))
      expect(leftover.exitCode !== null || leftover.signalCode !== null).toBe(true)
      expect(await runUser.connectionsRefused()).toBe(counted)
      launch.release()
      await runUser.release()
    }, 60_000)

    it("removes a run's limit when the run ends", async () => {
      process.env.TEST_ISOLATION_ENABLED = 'true'
      const runUser = await lease()
      await connect(runUser, 1)
      const uid = runUser.user!.uid
      expect(execFileSync('iptables', ['-S', 'OTTOTESTER_LIMIT'], { encoding: 'utf8' })).toContain(`--uid-owner ${uid} -j ${runLimitChain(uid)}`)
      await runUser.release()
      expect(execFileSync('iptables', ['-S', 'OTTOTESTER_LIMIT'], { encoding: 'utf8' })).not.toContain(`--uid-owner ${uid} `)
      expect(() => execFileSync('iptables', ['-S', runLimitChain(uid)], { stdio: 'pipe' })).toThrow()
    }, 60_000)

    it('starts no test code when the limit is set wrong, and says why', async () => {
      process.env.TEST_ISOLATION_ENABLED = 'true'
      const runUser = await lease()
      await expect(prepareTestLaunch(liveCheckout(), runUser, { ...process.env, TEST_CONNECTIONS_PER_SECOND: '2.5' })).rejects.toBeInstanceOf(TestSettingInvalid)
      const made = serverRunFolder('limit-refused-', (d) => path.join(d, 'out', 'test-results', 'probe-out.json'), (d) => probePlan(d, secretFile, otherPort, standIn.pid!, [fakeEnvSecret, fakeFileSecret]))
      dirs.push(made.dir)
      process.env.TEST_CONNECTIONS_PER_SECOND = 'lots'
      try {
        const out = await runPlaywright({ runDir: made.dir, runUser, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1', onTestComplete: () => undefined })
        expect(out.spawnError?.message).toMatch(/connection limit \(TEST_CONNECTIONS_PER_SECOND\) isn't a whole number/)
        expect(out.spawnError?.message).not.toContain('lots')
        expect(fs.existsSync(made.outFile)).toBe(false)
      } finally {
        process.env.TEST_CONNECTIONS_PER_SECOND = String(LIMIT)
      }
    }, 120_000)

    it('leaves the fence as it was with the setting blank', async () => {
      process.env.TEST_ISOLATION_ENABLED = 'true'
      process.env.TEST_CONNECTIONS_PER_SECOND = ''
      try {
        ;(await prepareTestLaunch(liveCheckout(), await lease())).release()
        const rules = execFileSync('iptables', ['-S', 'OTTOTESTER_TESTS'], { encoding: 'utf8' })
        expect(rules).not.toContain('OTTOTESTER_LIMIT')
        expect(rules).not.toContain('--syn')
      } finally {
        process.env.TEST_CONNECTIONS_PER_SECOND = String(LIMIT)
      }
    }, 60_000)

    describe('a hosted server (DEPLOYMENT_TYPE=hosted) with both test settings blank', () => {
      const KEYS = ['DEPLOYMENT_TYPE', 'TEST_CONNECTIONS_PER_SECOND', 'TEST_PRIVATE_NETWORK_BLOCK_ENABLED', 'TEST_NETWORK_ALLOW', 'TEST_ISOLATION_ENABLED'] as const
      const saved: Record<string, string | undefined> = {}
      beforeEach(() => {
        for (const k of KEYS) saved[k] = process.env[k]
        process.env.DEPLOYMENT_TYPE = 'hosted'
        process.env.TEST_ISOLATION_ENABLED = 'true'
        delete process.env.TEST_CONNECTIONS_PER_SECOND
        delete process.env.TEST_PRIVATE_NETWORK_BLOCK_ENABLED
      })
      afterEach(() => {
        for (const k of KEYS) {
          if (saved[k] === undefined) delete process.env[k]
          else process.env[k] = saved[k]
        }
      })

      /** The error a run's test code gets connecting to `host`, or
       * CONNECTED. */
      const firstError = async (runUser: RunUserLease, host: string): Promise<string> => {
        const launch = await prepareTestLaunch(liveCheckout(), runUser)
        const script = `const s=require('node:net').connect({host:${JSON.stringify(host)},port:${port}});s.setTimeout(5000,()=>{process.stdout.write('TIMEOUT');process.exit(0)});s.once('connect',()=>{process.stdout.write('CONNECTED');process.exit(0)});s.once('error',(e)=>{process.stdout.write(e.code||'ERROR');process.exit(0)})`
        const started = launch.wrap(process.execPath, ['-e', script])
        const out = await new Promise<string>((resolve) => {
          const p = spawn(started.command, started.args, { env: { PATH: process.env.PATH, ...launch.env }, stdio: ['ignore', 'pipe', 'ignore'] })
          let o = ''
          p.stdout.on('data', (c: Buffer) => { o += c.toString() })
          p.on('close', () => resolve(o))
        })
        launch.release()
        return out
      }

      it('blocks private ranges, still opens what TEST_NETWORK_ALLOW names, and limits a run to 10 a second with a burst of 10', async () => {
        // The container's own address stands in for the demo app: it is on
        // the container's own network, a private range, and reached only
        // because TEST_NETWORK_ALLOW names it.
        const own = containerAddress()
        expect(own, 'this test needs a container network').toBeDefined()
        process.env.TEST_NETWORK_ALLOW = `${own}:${port}`

        const runUser = await lease()
        expect(await connect(runUser, 15, [own!])).toEqual({ ok: 10, refused: 5, received: 10 })
        const uid = runUser.user!.uid
        const limit = execFileSync('iptables', ['-S', runLimitChain(uid)], { encoding: 'utf8' })
        expect(limit).toContain('--hashlimit-upto 10/sec')
        expect(limit).toContain('--hashlimit-burst 10')

        const fence = execFileSync('iptables', ['-S', 'OTTOTESTER_TESTS'], { encoding: 'utf8' })
        for (const range of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']) expect(fence).toContain(`-d ${range} -j REJECT`)
        // The allowed address comes before the private ranges.
        expect(fence.indexOf(`-d ${own}/32 -p tcp -m tcp --dport ${port} -j RETURN`)).toBeLessThan(fence.indexOf('-d 10.0.0.0/8 -j REJECT'))

        // A private address outside the container's network: refused at
        // once by the fence, never sent on.
        expect(await firstError(await lease(), '10.255.255.1')).toBe('ECONNREFUSED')
        await runUser.release()
      }, 120_000)
    })
  })
})
