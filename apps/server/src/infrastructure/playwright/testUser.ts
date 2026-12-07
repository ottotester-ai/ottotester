/**
 * Run a team's test code as a separate, fenced-off system user.
 *
 * Two places start Playwright on a team's code: the run executor
 * (`executor.ts`) and the browser tool the agents drive (`mcpClient.ts`).
 * Both used to run it as the server's own user, in the server's container.
 * That code could then read the server's environment from the system,
 * connect to the databases, and on a cloud server ask the metadata address
 * for the server's cloud credentials. Both launchers now go through here,
 * and nothing else starts a team's code.
 *
 * Three parts, all needed:
 *
 * - **The user.** `setpriv`, part of every Debian base image, starts the
 *   process as the run's own user id, with no extra groups and no way to
 *   gain privileges back. Each run gets an id of its own for its whole
 *   life (`reserveRunUser`), so one run's test code can't read another's
 *   process settings or files. The server's environment is unreadable to
 *   it (`/proc/1/environ` belongs to the server's user), and so is
 *   anything the server keeps to itself, the saved state included
 *   (`closeStorageFolders`).
 * - **The network fence.** A firewall chain that applies to every run's
 *   id only
 *   refuses the cloud metadata addresses (the address policy's own list,
 *   `CLOUD_METADATA_ADDRESS_LIST`) and the host and port of both databases.
 *   It is rebuilt in one atomic step before every launch, with the database
 *   addresses looked up again, so a database that moved is still fenced.
 * - **The run folder.** A private checkout outside the saved state, which
 *   only its own run's id can enter. It stays the server's; test code writes only in
 *   its output folder (`runOutputDir`), where the generated configs send
 *   every output (`prepareRunFolder`). A test that could write the run
 *   folder could swap a file the server writes or reads later (a spec, the
 *   worktree's `.git`) for a link, and the server would follow it. What
 *   test code wrote is read back through `readOutputFile`.
 *
 * If any part can't be put in place, the launch is refused with a plain
 * reason (`TestIsolationUnavailable`). There is one way to turn this off,
 * `TEST_ISOLATION_ENABLED=false`, for development and tests on a machine
 * where the server doesn't run as the system's administrator user. It is
 * never set in a shipped compose file, and every launch logs a warning
 * while it is off.
 *
 * In `infrastructure/playwright/` beside the two launchers it serves,
 * rather than a module of its own: both launchers are its only callers.
 */
import { execFile, spawn } from 'node:child_process'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { openInsideFolder } from '../pathSafety.js'
import { CLOUD_METADATA_ADDRESS_LIST } from '../urlFetch/addressPolicy.js'
import { hostedDefault } from '../deploymentType.js'
import { RUN_OUTPUT_FOLDER, SIGN_IN_STATE_LINK, runOutputDir } from './runFolderNames.js'
import { getLiveRunsRoot, getRunCheckoutsRoot } from '../git/stateLayout.js'

export { SIGN_IN_STATE_LINK }

const execFileAsync = promisify(execFile)

/** The firewall chain that holds the test user's rules. */
const FENCE_CHAIN = 'OTTOTESTER_TESTS'

/** Why test code can't be started. Its message is plain and is shown to the
 * person whose run or generation didn't start. */
export class TestIsolationUnavailable extends Error {
  constructor(reason: string) {
    super(`Tests can't run on this server, because it couldn't keep test code apart from the server: ${reason}. An administrator needs to fix this; the self-hosting help explains how.`)
    this.name = 'TestIsolationUnavailable'
  }
}

/** `TEST_RUNTIME_PORT`, the run-key routes' own loopback port: 3011 unless
 * set to a valid port. The one reader, for the listener, the address test
 * code is given, and the fence, so the three can't disagree. */
export function testRuntimePort(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.TEST_RUNTIME_PORT?.trim() || '3011')
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 3011
}

/** Whether this server's run-key listener started (`testRuntimePort.ts`
 * records it). A launch is refused once it failed: the run's callbacks
 * would be unreachable. */
let runtimeListener: 'not-started' | 'listening' | 'failed' = 'not-started'

export function recordRuntimeListener(state: 'listening' | 'failed'): void {
  runtimeListener = state
}

/** The highest `TEST_CONNECTIONS_PER_SECOND` allowed: the firewall's own
 * ceiling for a burst. */
export const CONNECTIONS_PER_SECOND_MAX = 10_000

/** Why tests can't start: a setting is wrong. Its message is plain and is
 * shown to the person whose run didn't start. */
export class TestSettingInvalid extends Error {
  constructor(reason: string) {
    super(`Tests can't run on this server, because ${reason}. An administrator needs to fix this; the self-hosting help explains how.`)
    this.name = 'TestSettingInvalid'
  }
}

/**
 * `TEST_CONNECTIONS_PER_SECOND`: how many new connections one run's test
 * code may open each second, with a burst of as many at once. Undefined
 * when unset or blank, which means no limit. Any other value must be a
 * whole number from 1 to `CONNECTIONS_PER_SECOND_MAX`, or this throws
 * `TestSettingInvalid`: a typo must never turn the limit off. A limit with
 * the fence off throws too, since the fence is what applies it. Pure.
 */
export function testConnectionsPerSecond(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const own = env.TEST_CONNECTIONS_PER_SECOND?.trim()
  // Blank on a hosted server is the hosted default (`deploymentType.ts`),
  // checked the same way as a value set by hand.
  const raw = own || hostedDefault('TEST_CONNECTIONS_PER_SECOND', env)
  if (!raw) return undefined
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!(n >= 1 && n <= CONNECTIONS_PER_SECOND_MAX)) {
    // Never the value itself: the message reaches the run's page, and an
    // operator can paste anything into the wrong setting.
    throw new TestSettingInvalid(`the connection limit (TEST_CONNECTIONS_PER_SECOND) isn't a whole number from 1 to ${CONNECTIONS_PER_SECOND_MAX}. It must be one, or blank for no limit`)
  }
  if (!testIsolationEnabled(env)) {
    throw new TestSettingInvalid(own
      ? 'the connection limit (TEST_CONNECTIONS_PER_SECOND) is set, but TEST_ISOLATION_ENABLED is false, which turns off the fence that applies it'
      : `the connection limit (TEST_CONNECTIONS_PER_SECOND) is ${raw} a second by default on a hosted server (DEPLOYMENT_TYPE=hosted), but TEST_ISOLATION_ENABLED is false, which turns off the fence that applies it`)
  }
  return n
}

/** The reasons saved on a run the connection limit failed. The run page
 * reads the same words, so they live in the shared package. */
export { CONNECTION_LIMIT_REASON, CONNECTION_LIMIT_UNCHECKED_REASON } from '@ottotester/shared-types'

/** On unless `TEST_ISOLATION_ENABLED` is exactly `false`. Anything else,
 * unset included, keeps it on: a typo must not turn the fence off. */
export function testIsolationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TEST_ISOLATION_ENABLED?.trim().toLowerCase() !== 'false'
}

// ── Each run's own user id ─────────────────────────────────────────────

/** One run's system user: a number only, never a named account. `setpriv`
 * takes the number, so no entry in the system's user list is needed per
 * id. The group id is the same number, and the run's checkout is shared
 * with that group only. */
export interface TestUser {
  uid: number
  gid: number
  home: string
}

/** The range every run's user id comes from. The fence matches the whole
 * range, so it holds for any id handed out. Large enough that an id is
 * never handed out twice before the server restarts. */
export const RUN_USER_FIRST_ID = 10001
export const RUN_USER_LAST_ID = 59999

/** Why a run can't start right now: every id in the range has been used
 * since the server started. Its message is plain and shown to the person
 * whose run didn't start. */
export class TooManyRuns extends Error {
  constructor() {
    super('Too many runs at once on this server. Try again shortly.')
    this.name = 'TooManyRuns'
  }
}

/** A run's hold on its user id, from before its first launch until it
 * ends. `user` is null with isolation off. */
export interface RunUserLease {
  readonly user: TestUser | null
  /** Stop every process of the run's id, and remove its home and temp
   * folder. The id is never handed out again before a restart. Safe to
   * call more than once. */
  release(): Promise<void>
  /** How many of the run's new connections the limit refused, across
   * every launch (`TEST_CONNECTIONS_PER_SECOND`). 0 with no limit. With
   * a limit, it first stops every process of the run's id, so nothing
   * left running can be refused after the count is read: call it once
   * the run's tests are done. Read before `release`, which removes the
   * count. */
  connectionsRefused(): Promise<number>
}

/** The folder that holds every run's home, outside the saved state. */
function homesRoot(): string {
  return path.join(getLiveRunsRoot(), 'homes')
}

/** The next id to hand out. Only ever goes up: an id that was in use is
 * not given to a later run, so nothing the first run left behind can
 * reach the second. */
let nextRunUserId = RUN_USER_FIRST_ID

/**
 * Reserve a user id for one run, before the run writes its first spec or
 * starts its first browser. Every launch in the run is then started as it
 * (`prepareTestLaunch`), so files one launch writes are the next one's to
 * read, and no other run can read them. The first reservation after a
 * start clears what earlier runs left (`prepareRunUsers`). Throws
 * `TestIsolationUnavailable` when test code can't be kept apart here, and
 * `TooManyRuns` when the range is used up.
 */
export async function reserveRunUser(env: NodeJS.ProcessEnv = process.env): Promise<RunUserLease> {
  if (!testIsolationEnabled(env)) return { user: null, release: async () => undefined, connectionsRefused: async () => 0 }
  const missing = missingPiece()
  if (missing !== null) throw new TestIsolationUnavailable(missing)
  await prepareRunUsers()
  if (nextRunUserId > RUN_USER_LAST_ID) {
    console.error(`[testUser] Every test user id from ${RUN_USER_FIRST_ID} to ${RUN_USER_LAST_ID} has been used since this server started. No run starts until it restarts.`)
    throw new TooManyRuns()
  }
  const uid = nextRunUserId++
  const home = path.join(homesRoot(), String(uid))
  makePrivateFolder(home, uid)
  makePrivateFolder(path.join(home, 'tmp'), uid)
  const user: TestUser = { uid, gid: uid, home }
  let released: Promise<void> | null = null
  return {
    user,
    release: () => {
      released ??= (async () => {
        await stopProcessesOf(user)
        fs.rmSync(home, { recursive: true, force: true })
        await dropRunLimit(uid, env)
      })()
      return released
    },
    connectionsRefused: async () => {
      if (!limitedRuns.has(uid)) return 0
      if (!(await stopProcessesOf(user))) throw new Error(`some processes of test user id ${uid} wouldn't stop, so the count may not be final`)
      return readRefusals(uid)
    },
  }
}

/** Make `dir` fresh, owned by `uid` and closed to everyone else. Anything
 * already there is removed first, never followed. */
function makePrivateFolder(dir: string, uid: number): void {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { mode: 0o700 })
  fs.chownSync(dir, uid, uid)
  fs.chmodSync(dir, 0o700)
}

/** The ids, in the range, that own a running process right now, from the
 * system's process list. Linux only. */
export function runUserIdsWithProcesses(): Set<number> {
  const found = new Set<number>()
  let pids: string[] = []
  try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)) } catch { return found }
  for (const pid of pids) {
    let status = ''
    try { status = fs.readFileSync(`/proc/${pid}/status`, 'utf8') } catch { continue }
    const m = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status)
    // A process that has ended and only waits for its parent to collect it
    // runs nothing, and can't be stopped again.
    if (!m || /^State:\s+Z/m.test(status)) continue
    for (const id of m.slice(1).map(Number)) {
      if (id >= RUN_USER_FIRST_ID && id <= RUN_USER_LAST_ID) found.add(id)
    }
  }
  return found
}

/**
 * Stop every process of `user`'s id, whoever started it. A stop is sent
 * to all of them at once, by a small program run as that id: the system
 * then signals only that id's processes, so a process number reused by
 * something else in the meantime is never hit. Repeated until none is
 * left, since a process can start another while being stopped. Gives up
 * after a few seconds and returns false: at a run's end the id isn't handed
 * out again anyway, and at startup that holds back every id
 * (`prepareRunUsers`).
 */
async function stopProcessesOf(user: TestUser): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!runUserIdsWithProcesses().has(user.uid)) return true
    const kill = asTestUser(user, process.execPath, ['-e', "process.kill(-1, 'SIGKILL')"])
    await new Promise<void>((resolve) => {
      const p = spawn(kill.command, kill.args, { stdio: 'ignore' })
      p.on('error', () => resolve())
      p.on('close', () => resolve())
    })
    await new Promise((r) => setTimeout(r, 100))
  }
  console.error(`[testUser] Some processes of test user id ${user.uid} wouldn't stop.`)
  return false
}

/** Done once per server start, before the first id is handed out. */
let runUsersReady: Promise<void> | null = null

/** Tests only: start over as a server start does, with `next` the next id
 * handed out (to prove the fence for the last id of the range). */
export function resetRunUsersForTests(next: number = RUN_USER_FIRST_ID): void {
  runUsersReady = null
  nextRunUserId = next
}

/**
 * Clear what runs before this start left: stop every process in the id
 * range, then remove every old home, temp folder and run checkout, and
 * make their folders again, the server's and closed to test ids. Ids start
 * again from the first, which is safe only after this, so it throws, and
 * no id is handed out, while a process in the range is left. Called at
 * startup and, if startup didn't, by the first reservation.
 */
export function prepareRunUsers(): Promise<void> {
  runUsersReady ??= (async () => {
    for (const uid of runUserIdsWithProcesses()) await stopProcessesOf({ uid, gid: uid, home: '/' })
    // Ids start again from the first, so one whose processes outlived the
    // stop would go to a new run, whose files they could then read. No id
    // is handed out while any is left; the next reservation tries again.
    const left = runUserIdsWithProcesses()
    if (left.size > 0) {
      throw new TestIsolationUnavailable(`processes left by earlier test runs couldn't be stopped (user ids ${[...left].sort((a, b) => a - b).join(', ')})`)
    }
    const root = getLiveRunsRoot()
    // The root may be a mounted volume, which can't itself be removed: what
    // is in it goes, and the root is made the server's again. A link there
    // is replaced, never followed.
    const st = lstatOrNull(root)
    if (st !== null && !st.isDirectory()) fs.rmSync(root, { force: true })
    if (st === null || !st.isDirectory()) fs.mkdirSync(root, { recursive: true })
    for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true })
    fs.chownSync(root, process.getuid?.() ?? 0, process.getgid?.() ?? 0)
    // Entered by test ids only on the way to their own folder.
    for (const dir of [root, homesRoot(), getRunCheckoutsRoot()]) {
      if (dir !== root) fs.mkdirSync(dir, { mode: 0o711 })
      fs.chmodSync(dir, 0o711)
    }
  })()
  runUsersReady.catch(() => { runUsersReady = null })
  return runUsersReady
}

/** The command and arguments that start `command args` as the test user.
 * `setpriv` replaces itself with the command, so the process the caller
 * holds (and stops) is the command itself. Pure. */
export function asTestUser(user: TestUser, command: string, args: readonly string[]): { command: string; args: string[] } {
  return {
    command: 'setpriv',
    args: [
      `--reuid=${user.uid}`,
      `--regid=${user.gid}`,
      '--clear-groups',
      // No setuid program can hand privileges back.
      '--no-new-privs',
      '--inh-caps=-all',
      '--bounding-set=-all',
      '--',
      command,
      ...args,
    ],
  }
}

// ── The network fence ──────────────────────────────────────────────────

/** One database endpoint, as named in a connection address. */
export interface DbEndpoint {
  host: string
  port: number
  /** `mongodb+srv://`: the real hosts come from a DNS service lookup. */
  srv: boolean
}

/**
 * The hosts and ports a MongoDB connection address names. Handles a user
 * and password, several hosts, bracketed IPv6 hosts, and the `+srv` form.
 * Returns [] for an empty or unreadable address. Pure.
 */
export function mongoEndpoints(uri: string | undefined): DbEndpoint[] {
  const m = uri?.trim().match(/^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/i)
  if (!m) return []
  const srv = m[1] !== undefined
  const out: DbEndpoint[] = []
  for (const part of m[2].split(',')) {
    const hp = part.trim().match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/)
    if (!hp) continue
    const host = hp[1].replace(/^\[|\]$/g, '')
    out.push({ host, port: hp[2] ? Number(hp[2]) : 27017, srv })
  }
  return out
}

/** Every address and port a database endpoint reaches. An `+srv` address
 * is looked up as MongoDB does; a name is looked up for both IPv4 and
 * IPv6. Throws when a name can't be looked up: a database the fence can't
 * name can't be fenced. */
async function resolveEndpoint(ep: DbEndpoint): Promise<{ address: string; port: number }[]> {
  const targets = ep.srv
    ? (await dns.resolveSrv(`_mongodb._tcp.${ep.host}`)).map((r) => ({ host: r.name, port: r.port }))
    : [{ host: ep.host, port: ep.port }]
  const out: { address: string; port: number }[] = []
  for (const t of targets) {
    if (net.isIP(t.host)) {
      out.push({ address: t.host, port: t.port })
      continue
    }
    const found = await dns.lookup(t.host, { all: true })
    for (const a of found) out.push({ address: a.address, port: t.port })
  }
  return out
}

/** What the fence refuses and allows for one address family. Everything
 * is an address (or a range, `address/width`), never a name. */
export interface FencePlan {
  metadata: readonly string[]
  databases: readonly { address: string; port: number }[]
  /** Every port the server process listens on except the run-key one,
   * refused on loopback. */
  serverPorts: readonly number[]
  /** The name servers, so names still resolve. */
  dns: readonly string[]
  /** `TEST_NETWORK_ALLOW`, looked up: an address, with a port when the
   * entry named one. */
  allow: readonly { address: string; port?: number }[]
  /** The Docker host, as the container's gateway and
   * `host.docker.internal`: refused, ports it publishes included, unless
   * an allowed entry opens one of its ports first. */
  hostGateway: readonly string[]
  /** The container's own networks. */
  subnets: readonly string[]
  /** `TEST_PRIVATE_NETWORK_BLOCK_ENABLED`: every private range too. */
  blockPrivate: boolean
  /** `TEST_CONNECTIONS_PER_SECOND` is set: the runs that have a limit, and
   * the run-key port on loopback, whose callbacks don't count. Left out,
   * the rules are the same as with no limit. */
  limit?: { runIds: readonly number[]; callbackPort: number }
}

const PRIVATE_RANGES_V4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10'] as const

const LOOPBACK_V4 = '127.0.0.0/8'

/** The whole link-local range the cloud metadata services live in, so a
 * new service there, or another address of a known one, is refused too.
 * The IPv4-mapped IPv6 spelling (`::ffff:169.254.169.254`) goes out as
 * IPv4 and meets this rule. */
const METADATA_RANGE_V4 = '169.254.0.0/16'

/** The chain that sends each new connection to its run's limit. Rebuilt
 * with the fence; it holds only jumps, never a run's count. */
const LIMIT_CHAIN = 'OTTOTESTER_LIMIT'

/** One run's own chain: its budget and its refusal count. Made once, at
 * the run's first launch, and never rebuilt, so a later launch or a fence
 * rebuild gives the run no extra room and keeps its count. */
export function runLimitChain(uid: number): string {
  return `OTTOTESTER_RUN_${uid}`
}

/**
 * The rules of one run's chain, as `iptables-restore` input. The budget is
 * a named firewall meter (`hashlimit`), one bucket for the whole run:
 * `perSecond` new connections a second, and a burst of as many at once.
 * Past that, the connection is refused, and the refusing rule's packet
 * count is the run's refusal count. Pure.
 */
export function runLimitRules(uid: number, perSecond: number): string {
  const C = runLimitChain(uid)
  return [
    '*filter',
    `:${C} - [0:0]`,
    `-A ${C} -m hashlimit --hashlimit-upto ${perSecond}/sec --hashlimit-burst ${perSecond} --hashlimit-name ottorun${uid} -j RETURN`,
    `-A ${C} -p tcp -j REJECT --reject-with tcp-reset`,
    'COMMIT',
    '',
  ].join('\n')
}

/** The packets the refusing rule of one run's chain has counted, from
 * `iptables -L <chain> -n -v -x`. 0 when the listing has no such rule. */
export function refusalsInListing(listing: string): number {
  for (const line of listing.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols[2] === 'REJECT' && /^\d+$/.test(cols[0])) return Number(cols[0])
  }
  return 0
}

/**
 * The firewall rules for one address family, as `iptables-restore` input.
 * Declaring the chain empties it, so the whole set is replaced in one step.
 * For IPv4, in order, first match wins: refuse the metadata addresses and
 * all of 169.254/16 (every port), the databases (their port), and the
 * server's own ports on loopback; let name lookups and the allowed hosts
 * through; refuse the container's own networks; and, when switched on,
 * every private range. Anything else goes on as normal: the internet, and
 * a self-hoster's own network outside the container. IPv6 is refused
 * whole.
 *
 * With `plan.limit`, every new TCP connection test code may make also
 * passes through its run's limit (`runLimitRules`): one to an allowed host
 * just before that host's rule, and any other just before the end. Name
 * lookups and the run-key callbacks are let through first, uncounted.
 * Refused connections never reach the limit. Pure.
 */
export function fenceRules(family: 4 | 6, plan: FencePlan): string {
  const C = FENCE_CHAIN
  // IPv6 is refused outright: test code has no need of it, and every IPv6
  // spelling of a metadata address (NAT64, compatible, link-local) is shut
  // with it. Loopback too: Playwright talks to its browsers over pipes,
  // the container's name server is IPv4, and Node falls back to 127.0.0.1
  // when `localhost` is refused on ::1.
  if (family === 6) return ['*filter', `:${C} - [0:0]`, `-A ${C} -j REJECT`, 'COMMIT', ''].join('\n')
  const host = (a: string) => (a.includes('/') ? a : `${a}/32`)
  const rules = new Set<string>()
  for (const a of plan.metadata) rules.add(`-A ${C} -d ${host(a)} -j REJECT`)
  rules.add(`-A ${C} -d ${METADATA_RANGE_V4} -j REJECT`)
  // Both databases are often one server: one rule each, however named.
  for (const db of plan.databases) rules.add(`-A ${C} -d ${host(db.address)} -p tcp --dport ${db.port} -j REJECT --reject-with tcp-reset`)
  for (const port of plan.serverPorts) rules.add(`-A ${C} -d ${LOOPBACK_V4} -p tcp --dport ${port} -j REJECT --reject-with tcp-reset`)
  for (const a of plan.dns) {
    rules.add(`-A ${C} -d ${host(a)} -p udp --dport 53 -j RETURN`)
    rules.add(`-A ${C} -d ${host(a)} -p tcp --dport 53 -j RETURN`)
  }
  const limit = plan.limit
  if (limit) rules.add(`-A ${C} -d ${LOOPBACK_V4} -p tcp --dport ${limit.callbackPort} -j RETURN`)
  for (const a of plan.allow) {
    if (limit) rules.add(a.port === undefined ? `-A ${C} -d ${host(a.address)} -p tcp --syn -j ${LIMIT_CHAIN}` : `-A ${C} -d ${host(a.address)} -p tcp --dport ${a.port} --syn -j ${LIMIT_CHAIN}`)
    rules.add(a.port === undefined ? `-A ${C} -d ${host(a.address)} -j RETURN` : `-A ${C} -d ${host(a.address)} -p tcp --dport ${a.port} -j RETURN`)
  }
  for (const a of plan.hostGateway) rules.add(`-A ${C} -d ${host(a)} -j REJECT`)
  for (const s of plan.subnets) rules.add(`-A ${C} -d ${host(s)} -j REJECT`)
  if (plan.blockPrivate) for (const r of PRIVATE_RANGES_V4) rules.add(`-A ${C} -d ${r} -j REJECT`)
  if (!limit) return ['*filter', `:${C} - [0:0]`, ...rules, 'COMMIT', ''].join('\n')
  rules.add(`-A ${C} -p tcp --syn -j ${LIMIT_CHAIN}`)
  const jumps = limit.runIds.map((uid) => `-A ${LIMIT_CHAIN} -m owner --uid-owner ${uid} -j ${runLimitChain(uid)}`)
  return ['*filter', `:${C} - [0:0]`, `:${LIMIT_CHAIN} - [0:0]`, ...rules, ...jumps, 'COMMIT', ''].join('\n')
}

/** `TEST_NETWORK_ALLOW`: hosts on the container's network, or on the
 * Docker host, that test code may reach, each as `host` or `host:port`
 * (`demo`, `host.docker.internal:3000`). Pure. */
export function testNetworkAllow(env: NodeJS.ProcessEnv = process.env): { host: string; port?: number }[] {
  return (env.TEST_NETWORK_ALLOW ?? '').split(',').map((h) => h.trim()).filter(Boolean).map((entry) => {
    const m = /^(.+):(\d{1,5})$/.exec(entry)
    return m ? { host: m[1], port: Number(m[2]) } : { host: entry }
  })
}

/**
 * `TEST_PRIVATE_NETWORK_BLOCK_ENABLED`: whether every private range is
 * closed to test code too.
 *
 * On a self-hosted server, on only when exactly `true`, as before. On a
 * hosted server (`deploymentType.ts`), blank means on, and a value must be
 * `true` or `false`: anything else throws `TestSettingInvalid`, so a typo
 * can't quietly turn the block off.
 */
export function privateNetworkBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TEST_PRIVATE_NETWORK_BLOCK_ENABLED?.trim().toLowerCase() ?? ''
  const hosted = hostedDefault('TEST_PRIVATE_NETWORK_BLOCK_ENABLED', env)
  if (hosted === undefined) return raw === 'true'
  const value = raw || hosted
  if (value === 'true') return true
  if (value === 'false') return false
  // Never the value itself, as for the connection limit.
  throw new TestSettingInvalid('the private network switch (TEST_PRIVATE_NETWORK_BLOCK_ENABLED) is neither true nor false. On a hosted server (DEPLOYMENT_TYPE=hosted) it must be true or false, or blank for on')
}

/**
 * The ports this process listens on, from the system's socket tables:
 * every TCP socket in the listening state whose handle this process holds.
 * A port opened later (a debugger, say) is found at the next launch, since
 * the fence is rebuilt before each one. Linux only; [] elsewhere.
 */
export function serverListeningPorts(): number[] {
  const inodes = new Set<string>()
  try {
    for (const fd of fs.readdirSync('/proc/self/fd')) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/self/fd/${fd}`))
        if (m) inodes.add(m[1])
      } catch { /* closed meanwhile */ }
    }
  } catch {
    return []
  }
  const ports = new Set<number>()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try { text = fs.readFileSync(table, 'utf8') } catch { continue }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/)
      // local_address is cols[1] (address:PORT in hex), st is cols[3]
      // (0A = listening), inode is cols[9].
      if (cols.length < 10 || cols[3] !== '0A' || !inodes.has(cols[9])) continue
      ports.add(parseInt(cols[1].split(':')[1], 16))
    }
  }
  return [...ports].sort((a, b) => a - b)
}

/** The container's own networks, from its network interfaces. */
function containerSubnets(): string[] {
  const out: string[] = []
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (!a.internal && a.cidr && !a.address.startsWith('fe80')) out.push(a.cidr)
    }
  }
  return out
}

/** The machine the container runs on, as its default route names it. */
function defaultGateway(): string[] {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/)
      if (cols[1] === '00000000' && cols[2] && cols[2] !== '00000000') {
        const hex = cols[2]
        return [[6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16)).join('.')]
      }
    }
  } catch { /* no route table */ }
  return []
}

/** The name servers the container uses. */
function nameServers(): string[] {
  try {
    return fs.readFileSync('/etc/resolv.conf', 'utf8').split('\n')
      .map((l) => /^\s*nameserver\s+(\S+)/.exec(l)?.[1])
      .filter((a): a is string => a !== undefined && net.isIP(a) !== 0)
  } catch {
    return []
  }
}

/** Every address a name (or an address) reaches. Throws when a name can't
 * be looked up. */
async function addressesOf(host: string): Promise<string[]> {
  if (net.isIP(host)) return [host]
  return (await dns.lookup(host, { all: true })).map((a) => a.address)
}

/** Run a firewall tool, feeding `input` when given. */
function runTool(tool: string, args: string[], input?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(tool, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `${tool} exited with ${code}`))))
    proc.stdin.end(input ?? '')
  })
}

/** True when this container can't use IPv6 at all, so there is nothing to
 * fence on that side. */
function ipv6Off(): boolean {
  try {
    if (!fs.existsSync('/proc/net/if_inet6')) return true
    return fs.readFileSync('/proc/sys/net/ipv6/conf/all/disable_ipv6', 'utf8').trim() === '1'
  } catch {
    return true
  }
}

/** Every run's id, as the firewall's owner match writes a range. */
const RUN_USER_RANGE = `${RUN_USER_FIRST_ID}-${RUN_USER_LAST_ID}`

/** Put one family's rules in place: the chain's contents, then the jump
 * from the output chain for every run's id, added once. */
async function applyFamily(family: 4 | 6, rules: string): Promise<void> {
  const restore = family === 4 ? 'iptables-restore' : 'ip6tables-restore'
  const tables = family === 4 ? 'iptables' : 'ip6tables'
  await runTool(restore, ['-w', '--noflush'], rules)
  const jump = ['OUTPUT', '-m', 'owner', '--uid-owner', RUN_USER_RANGE, '-j', FENCE_CHAIN]
  try {
    await execFileAsync(tables, ['-w', '-C', ...jump])
  } catch {
    await execFileAsync(tables, ['-w', '-I', ...jump])
  }
}

/** Launches wait their turn to rebuild the rules, so two never interleave. */
let fenceQueue: Promise<unknown> = Promise.resolve()

/** The runs whose own limit chain is in place, by id, with the limit it
 * was made with. A run keeps its chain until its id is released. */
const limitedRuns = new Map<number, number>()

/** Make a run's own limit chain, once (`runLimitRules`). */
async function addRunLimit(uid: number, perSecond: number): Promise<void> {
  if (limitedRuns.has(uid)) return
  try {
    await runTool('iptables-restore', ['-w', '--noflush'], runLimitRules(uid, perSecond))
  } catch {
    throw new TestIsolationUnavailable("the firewall rule that limits a run's connections (TEST_CONNECTIONS_PER_SECOND) couldn't be put in place")
  }
  limitedRuns.set(uid, perSecond)
}

/** A run's refusal count, read from its chain. */
async function readRefusals(uid: number): Promise<number> {
  const { stdout } = await execFileAsync('iptables', ['-w', '-L', runLimitChain(uid), '-n', '-v', '-x'])
  return refusalsInListing(stdout)
}

/** Take a released run's limit chain away: the fence is rebuilt without
 * its jump first, then the chain is emptied and removed. Best effort: a
 * chain left behind holds an id that is never handed out again. */
async function dropRunLimit(uid: number, env: NodeJS.ProcessEnv): Promise<void> {
  if (!limitedRuns.has(uid)) return
  limitedRuns.delete(uid)
  const step = fenceQueue.then(async () => {
    await putFenceInPlace(env)
    // Its jump, in case the limit was turned off since and the rebuild
    // above left the jump chain as it was.
    await execFileAsync('iptables', ['-w', '-D', LIMIT_CHAIN, '-m', 'owner', '--uid-owner', String(uid), '-j', runLimitChain(uid)]).catch(() => undefined)
    await execFileAsync('iptables', ['-w', '-F', runLimitChain(uid)])
    await execFileAsync('iptables', ['-w', '-X', runLimitChain(uid)])
  })
  fenceQueue = step.catch(() => undefined)
  await step.catch((err) => console.error(`[testUser] Couldn't remove the connection limit of test user id ${uid}. ${err instanceof Error ? err.message : String(err)}`))
}

/** Rebuild the fence for every run's id. Throws a plain reason when it
 * can't. */
async function putFenceInPlace(env: NodeJS.ProcessEnv): Promise<void> {
  // Unset, the server falls back to a default address; the fence would
  // know nothing to refuse, so it refuses to go up instead.
  if (!env.MONGODB_URI?.trim() || !env.MONGODB_BI_URI?.trim()) {
    throw new TestIsolationUnavailable('the database addresses (MONGODB_URI and MONGODB_BI_URI) aren\'t set, so the fence can\'t name them')
  }
  const endpoints = [...mongoEndpoints(env.MONGODB_URI), ...mongoEndpoints(env.MONGODB_BI_URI)]
  let databases: { address: string; port: number }[]
  try {
    databases = (await Promise.all(endpoints.map(resolveEndpoint))).flat()
  } catch {
    throw new TestIsolationUnavailable("the database's address couldn't be looked up")
  }
  // An allowed host that can't be looked up (the demo app when it isn't
  // turned on) opens nothing: leaving it out only refuses more.
  const allow = (await Promise.all(testNetworkAllow(env).map(async (e) => {
    const found = await addressesOf(e.host).catch(() => [] as string[])
    return found.map((address) => ({ address, port: e.port }))
  }))).flat()
  const blockPrivate = privateNetworkBlocked(env)
  // The Docker host: its gateway address, and the name Docker gives it
  // when the Compose file asks. Missing is fine.
  const hostGateway = [...defaultGateway(), ...(await addressesOf('host.docker.internal').catch(() => []))]
  const runtimePort = testRuntimePort(env)
  const listening = serverListeningPorts()
  // The run-key port is left open only once this server listens on it:
  // otherwise whatever else holds that port would be reachable, and the
  // run's callbacks would fail anyway.
  if (runtimeListener === 'failed') {
    throw new TestIsolationUnavailable(`the listener for test runs' callbacks couldn't start on port ${runtimePort} (TEST_RUNTIME_PORT)`)
  }
  const serverPorts = listening.filter((p) => p !== runtimePort)
  // Not this server's: refused like any other port, so nothing else that
  // holds it is reachable.
  if (!listening.includes(runtimePort)) serverPorts.push(runtimePort)
  // Without its own port, nothing would stop test code calling any route.
  const mainPort = Number(env.PORT || 0)
  if (mainPort > 0 && !serverPorts.includes(mainPort)) serverPorts.push(mainPort)
  const v4 = <T extends string | { address: string }>(list: readonly T[]) => list.filter((a) => net.isIPv4((typeof a === 'string' ? a : a.address).split('/')[0]))
  const v6 = <T extends string | { address: string }>(list: readonly T[]) => list.filter((a) => net.isIPv6((typeof a === 'string' ? a : a.address).split('/')[0]))
  const metadata = CLOUD_METADATA_ADDRESS_LIST.map((a) => a.address)
  const subnets = containerSubnets()
  const dnsServers = nameServers()
  const limit = testConnectionsPerSecond(env) === undefined ? undefined : { runIds: [...limitedRuns.keys()], callbackPort: runtimePort }
  const plan = (pick: typeof v4): FencePlan => ({
    metadata: pick(metadata), databases: pick(databases), serverPorts,
    dns: pick(dnsServers), allow: pick(allow), hostGateway: pick(hostGateway), subnets: pick(subnets), blockPrivate,
    ...(limit ? { limit } : {}),
  })
  try {
    await applyFamily(4, fenceRules(4, plan(v4)))
  } catch {
    throw new TestIsolationUnavailable('the firewall rule for test code couldn\'t be put in place. The server needs the network admin capability (NET_ADMIN) and the iptables tool')
  }
  try {
    await applyFamily(6, fenceRules(6, plan(v6)))
  } catch {
    if (!ipv6Off()) throw new TestIsolationUnavailable('the IPv6 firewall rule for test code couldn\'t be put in place')
  }
}

// ── The run folder ─────────────────────────────────────────────────────

/** Give `target`, and everything the server made inside it, to the test
 * user. Only entries the server's user owns, that are really inside
 * `folderReal`, and that are plain folders or single-name files are
 * changed: a link, or a hard link to a server file, is never followed. */
function handOver(folderReal: string, target: string, user: TestUser, depth = 0): void {
  if (depth > 32) return
  const dir = openInsideFolder(folderReal, target, 'dir')
  if (dir === null) return
  try {
    if (dir.stats.uid !== user.uid) fs.fchownSync(dir.fd, user.uid, user.gid)
  } finally {
    fs.closeSync(dir.fd)
  }
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(target, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const child = path.join(target, entry.name)
    if (entry.isDirectory()) {
      handOver(folderReal, child, user, depth + 1)
    } else if (entry.isFile()) {
      const file = openInsideFolder(folderReal, child, 'file')
      if (file === null) continue
      try {
        if (file.stats.uid !== user.uid) fs.fchownSync(file.fd, user.uid, user.gid)
      } finally {
        fs.closeSync(file.fd)
      }
    }
  }
}

/**
 * Get a run folder ready for the test user.
 *
 * The run folder stays the server's and can't be written by the test user:
 * the specs, configs, reporters and git files in it are only the server's
 * to change. Test code writes in one place, the output folder
 * (`runOutputDir`), which the generated configs send every output to. It is
 * made if missing (or if something other than a plain folder is there) and,
 * with the fence on (`user` given), handed to the test user with
 * everything in it. The `.auth` link is made the server's, pointing into
 * it. The layout is the same with the fence off, so outputs are found in
 * one place either way.
 */
export function prepareRunFolder(runDir: string, user: TestUser | null): void {
  const real = fs.realpathSync(runDir)
  const out = runOutputDir(real)
  const ls = lstatOrNull(out)
  if (ls !== null && !ls.isDirectory()) fs.rmSync(out, { force: true, recursive: true })
  if (ls === null || !ls.isDirectory()) fs.mkdirSync(out, { mode: user === null ? 0o755 : 0o700 })
  // Test code may have swapped its sign-in folder for a link: made again
  // as a real folder, never followed.
  const authDir = path.join(out, SIGN_IN_STATE_LINK)
  const authStat = lstatOrNull(authDir)
  if (authStat !== null && !authStat.isDirectory()) fs.rmSync(authDir, { force: true, recursive: true })
  if (authStat === null || !authStat.isDirectory()) fs.mkdirSync(authDir, { mode: 0o755 })
  const link = path.join(real, SIGN_IN_STATE_LINK)
  const target = path.join(RUN_OUTPUT_FOLDER, SIGN_IN_STATE_LINK)
  const linkStat = lstatOrNull(link)
  const isOurLink = linkStat !== null && linkStat.isSymbolicLink() && fs.readlinkSync(link) === target
  if (!isOurLink) {
    if (linkStat !== null) fs.rmSync(link, { force: true, recursive: true })
    fs.symlinkSync(target, link)
  }
  if (user === null) return
  // Readable to the run's own id, through its group, and never writable by
  // it. Closed to every other id, another run's included.
  fs.chownSync(real, process.getuid?.() ?? 0, user.gid)
  fs.chmodSync(real, 0o750)
  handOver(real, out, user)
  const outDir = openInsideFolder(real, out, 'dir')
  if (outDir === null) throw new Error('the output folder is not a plain folder')
  try {
    fs.fchmodSync(outDir.fd, 0o700)
  } finally {
    fs.closeSync(outDir.fd)
  }
}

/**
 * Make the one file test code writes outside the output places: the spec
 * the agents' browser tool saves (`generator_write_test`), at `relPath`
 * under the run's `tests/` folder. The server makes it empty and hands it to
 * the test user. The folder it sits in stays the server's, so test code can
 * change what the file says but never swap it for a link, and the server
 * can read and rewrite it afterwards as any spec. It goes to the run's own
 * id (`lease`), the one its browser tool runs as. Nothing to do with the
 * fence off. Throws when `relPath` isn't a file under `tests/`.
 */
export function prepareSpecForTestCode(runDir: string, relPath: string, lease: RunUserLease): void {
  const user = lease.user
  if (user === null) return
  const real = fs.realpathSync(runDir)
  const testsDir = path.join(real, 'tests')
  const full = path.resolve(real, relPath.replace(/\\/g, '/'))
  if (!full.startsWith(testsDir + path.sep)) throw new Error(`"${relPath}" isn't a file in the run's tests folder`)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  // The folders on the way are the server's; check none was a link.
  if (fs.realpathSync(path.dirname(full)) !== path.dirname(full)) throw new Error(`"${relPath}" is reached through a link`)
  if (lstatOrNull(full) === null) fs.closeSync(fs.openSync(full, 'wx', 0o644))
  const file = openInsideFolder(testsDir, full, 'file')
  if (file === null) throw new Error(`"${relPath}" isn't a plain file`)
  try {
    if (file.stats.uid !== user.uid) fs.fchownSync(file.fd, user.uid, user.gid)
  } finally {
    fs.closeSync(file.fd)
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p)
  } catch {
    return null
  }
}

// ── Launching ──────────────────────────────────────────────────────────

/** How to start a team's code: wrap the command, and add these settings
 * to its environment. */
export interface TestLaunch {
  wrap(command: string, args: readonly string[]): { command: string; args: string[] }
  env: Record<string, string>
  /** Call once the started process has ended: the fence stops being
   * refreshed when no test code runs. Safe to call more than once. */
  release(): void
  /** True when the code runs as the test user behind the fence. */
  fenced: boolean
}

/** Settings every launch gets, fence or not: the run folder, so the
 * helpers a test imports find the run's files from wherever Playwright
 * runs them (the browser tool runs in the output folder). */
function runEnv(runDir: string): Record<string, string> {
  return { OTTOTESTER_RUN_DIR: fs.realpathSync(runDir) }
}

function unfenced(runDir: string): TestLaunch {
  return {
    wrap: (command, args) => ({ command, args: [...args] }),
    env: runEnv(runDir),
    release: () => undefined,
    fenced: false,
  }
}

/** How often the fence is rebuilt while test code runs, so a database
 * outside the container's networks that moves is still refused. */
const FENCE_REFRESH_MS = 30_000

let runningLaunches = 0
let refreshTimer: NodeJS.Timeout | null = null

/** Keep the fence fresh while at least one launch runs. Returns the
 * launch's `release`. A refresh that fails leaves the last rules in place
 * and says so in the log. */
function holdFence(env: NodeJS.ProcessEnv): () => void {
  runningLaunches++
  if (refreshTimer === null) {
    refreshTimer = setInterval(() => {
      const step = fenceQueue.then(() => putFenceInPlace(env))
      fenceQueue = step.catch(() => undefined)
      step.catch((err) => console.error(`[testUser] Refreshing the fence failed; the last rules stay in place. ${err instanceof Error ? err.message : String(err)}`))
    }, FENCE_REFRESH_MS)
    refreshTimer.unref()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    runningLaunches--
    if (runningLaunches === 0 && refreshTimer !== null) {
      clearInterval(refreshTimer)
      refreshTimer = null
    }
  }
}

/** Whether the saved state was closed to test ids at startup. A launch is
 * refused once that failed: test code could read every workspace's saved
 * files. Unchecked (a test, or a script with no startup) is not refused. */
let storageState: { closed: true } | { closed: false; reason: string } | null = null

/** Why the fence can't be used here, or null when it can. */
function missingPiece(): string | null {
  if (process.platform !== 'linux') return 'test code can only be kept apart on Linux'
  if (process.getuid?.() !== 0) return "the server isn't running as the system's administrator user (root), so it can't start test code as another user"
  if (storageState !== null && !storageState.closed) return storageState.reason
  return null
}

/**
 * Get ready to start a team's code in `runDir`, as the run's own id
 * (`lease`): the fence rebuilt and the run folder's output places handed
 * to that id. Throws `TestIsolationUnavailable` when any part can't be
 * done, and the caller starts nothing. With the fence turned off, logs a
 * warning and returns a launch that starts the code as the server's own
 * user.
 */
export async function prepareTestLaunch(runDir: string, lease: RunUserLease, env: NodeJS.ProcessEnv = process.env): Promise<TestLaunch> {
  // A bad limit or private network switch stops every launch, the fence's
  // off switch included.
  const perSecond = testConnectionsPerSecond(env)
  privateNetworkBlocked(env)
  if (!testIsolationEnabled(env)) {
    console.warn('[testUser] TEST_ISOLATION_ENABLED is false: test code runs as the server\'s own user and can read its settings and reach its databases.')
    prepareRunFolder(runDir, null)
    return unfenced(runDir)
  }
  const missing = missingPiece()
  if (missing !== null) throw new TestIsolationUnavailable(missing)
  // A lease taken with the fence off has no id: never run as the server.
  const user = lease.user
  if (user === null) throw new TestIsolationUnavailable('the run has no system user of its own')
  const step = fenceQueue.then(async () => {
    if (perSecond !== undefined) await addRunLimit(user.uid, perSecond)
    await putFenceInPlace(env)
  })
  fenceQueue = step.catch(() => undefined)
  await step
  try {
    prepareRunFolder(runDir, user)
  } catch (err) {
    throw new TestIsolationUnavailable(`the run folder couldn't be handed to the run's user (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`)
  }
  const tmp = path.join(user.home, 'tmp')
  return {
    release: holdFence(env),
    fenced: true,
    wrap: (command, args) => asTestUser(user, command, args),
    // Its own home and temp folder: the server's (`/root`) are closed to it.
    env: { ...runEnv(runDir), HOME: user.home, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
  }
}

/**
 * Close the server's saved state to every test id: each folder in
 * `folders` that exists becomes the server's, and only the server's to
 * open. These are the real storage paths, wherever they are mounted (the
 * install's `./data`, or the dev setup's separate folders), so an
 * update or a restored backup is closed too, not only a fresh image. One
 * that doesn't exist yet is made, closed. A
 * folder that holds the server's own program (`appDir`, where Playwright's
 * packages are found) is left alone; the folders inside it are closed.
 * Throws a plain reason when a folder can't be closed. Pure apart from the
 * file system.
 */
export function closeStorageFolders(folders: readonly string[], appDir: string = process.cwd(), liveRoot: string = getLiveRunsRoot()): void {
  const me = process.getuid?.() ?? 0
  const app = path.resolve(appDir)
  // Live runs are let into their own checkouts, so that folder must not sit
  // inside a closed one, nor hold one: either way one of the two promises
  // breaks. Checked against the folders actually in use, never a fixed path.
  const live = path.resolve(liveRoot)
  for (const folder of folders) {
    const dir = path.resolve(folder)
    if (live === dir || live.startsWith(dir + path.sep) || dir.startsWith(live + path.sep)) {
      throw new Error(`the folder for live runs (RUN_CHECKOUT_DIR, ${live}) overlaps the saved state folder ${dir}; it must be outside it`)
    }
  }
  for (const folder of folders) {
    const dir = path.resolve(folder)
    if (app === dir || app.startsWith(dir + path.sep)) continue
    // A folder not made yet is made now, closed: a store that makes it at
    // its first write would leave it open to test code.
    if (lstatOrNull(dir) === null) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      } catch (err) {
        throw new Error(`the saved state folder ${dir} couldn't be made (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`)
      }
    }
    const st = lstatOrNull(dir)
    if (st === null) throw new Error(`the saved state folder ${dir} couldn't be made`)
    if (!st.isDirectory()) throw new Error(`the saved state folder ${dir} isn't a plain folder`)
    try {
      if (st.uid >= RUN_USER_FIRST_ID && st.uid <= RUN_USER_LAST_ID) fs.chownSync(dir, me, st.gid)
      fs.chmodSync(dir, st.mode & 0o700)
    } catch (err) {
      throw new Error(`the saved state folder ${dir} couldn't be closed to test code (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`)
    }
  }
}

/**
 * Check the fence once at startup and say what was found, so an
 * administrator learns of a missing piece from the log rather than from
 * the first run that won't start. First the saved state (`storageFolders`)
 * is closed to test ids and what earlier runs left is cleared
 * (`prepareRunUsers`). Never throws: a server whose fence is missing still
 * starts, and refuses only to run test code.
 */
export async function checkTestIsolationAtStartup(env: NodeJS.ProcessEnv = process.env, storageFolders: readonly string[] = []): Promise<void> {
  // A bad connection limit stops every launch, the fence's off switch
  // included, so it is said here whichever way the fence is set.
  try {
    testConnectionsPerSecond(env)
    privateNetworkBlocked(env)
  } catch (err) {
    console.error(`[testUser] No tests or setup steps will run. ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  if (!testIsolationEnabled(env)) {
    console.warn('[testUser] TEST_ISOLATION_ENABLED is false: test code will run as the server\'s own user. Never turn this off on a server other people use.')
    return
  }
  try {
    const missing = missingPiece()
    if (missing !== null) throw new TestIsolationUnavailable(missing)
    try {
      closeStorageFolders(storageFolders)
      storageState = { closed: true }
    } catch (err) {
      storageState = { closed: false, reason: err instanceof Error ? err.message : String(err) }
      throw new TestIsolationUnavailable(storageState.reason)
    }
    await prepareRunUsers()
    const step = fenceQueue.then(() => putFenceInPlace(env))
    fenceQueue = step.catch(() => undefined)
    await step
    console.log(`[testUser] Each run's test code runs as its own user id (${RUN_USER_FIRST_ID} to ${RUN_USER_LAST_ID}), fenced off from the databases, the cloud metadata addresses and the saved state.`)
  } catch (err) {
    console.error(`[testUser] No tests or setup steps will run. ${err instanceof Error ? err.message : String(err)}`)
  }
}
