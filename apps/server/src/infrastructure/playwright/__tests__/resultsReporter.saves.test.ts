/**
 * How the results reporter saves results, checked with the same cases two
 * ways: the TS class, and the bundle a run actually loads
 * (`resultsReporterSource()`). The bundle is the class, so the second way
 * checks that bundling keeps it whole. Both save through the server with
 * the global `fetch`, stood in for here by one stand-in for the results
 * route. `ownCopies.realRun.test.ts` runs the bundle under real
 * Playwright, and `resultsReporter.integration.test.ts` saves through both
 * to the real route and real Mongo.
 *
 * The cases: a test that ran in more than one copy of a chain (ADR 0041),
 * where "Create an employee" runs in the shared chain and in the copy for
 * "Terminate an employee", which runs only in that copy; a test saved more
 * than once, as a heal check does; and saves still in progress, or failing,
 * when the run ends.
 *
 * The stand-in merges each save into the stored document as Mongo does
 * (`$set`, `$unset`, `$setOnInsert`), so a field an earlier save left
 * behind shows up here as it would in a real document, and answers as the
 * route does: 204, 409 for a second result with one file and name, 422
 * for a save it refused, 503 once the database has gone away. A save can
 * be held or refused, and the order of saves and totals is recorded.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { TestCase, TestResult, FullResult } from '@playwright/test/reporter'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'

type MongoUpdate = { $set: Record<string, any>; $unset?: Record<string, 1>; $setOnInsert?: Record<string, any> }
/** How a server that went away mid-run shows up in a failed save: no
 * answer at all (the connection refused, or no answer in time), the
 * server saying it can't reach its database, or a gateway in front of it
 * saying the server is gone. */
type DropWay = 'connection-refused' | 'timeout' | 'database' | 'gateway'
const tsWrites = vi.hoisted(() => ({
  /** The stored results of the reporter a case is driving. */
  docs: new Map<string, Record<string, any>>(),
  summary: null as null | Record<string, any>,
  /** The run's totals as Mongo would hold them across passes, with each
   * pass's `$set` and `$inc` applied. Reset per case, kept across drivers. */
  totals: {} as Record<string, any>,
  /** How long each next result save takes, in milliseconds. */
  delays: [] as number[],
  /** Saves held until a case releases them, by test name. */
  holds: new Map<string, Promise<void>>(),
  /** Tests whose saves fail. */
  refused: new Set<string>(),
  /** True when the server can't be reached at all. */
  unreachable: false,
  /** Set once the server has gone away mid-run, to the way it shows up:
   * every save then fails that way (`dropAnswer`). */
  dropped: null as null | DropWay,
  /** Each save tried, by test name, whether or not it was stored. */
  attempts: [] as string[],
  /** Each save and the totals, in the order they happen. */
  events: [] as string[],
}))
/** A fresh stand-in server for a case. */
function resetStandIns(): void {
  tsWrites.docs = new Map()
  tsWrites.summary = null
  tsWrites.delays = []
  tsWrites.holds = new Map()
  tsWrites.refused = new Set()
  tsWrites.unreachable = false
  tsWrites.dropped = null
  tsWrites.attempts = []
  tsWrites.events = []
}
/** A result save taking as long as the next queued delay. */
async function saveDelay(): Promise<void> {
  const ms = tsWrites.delays.shift() ?? 0
  if (ms > 0) await new Promise(r => setTimeout(r, ms))
}
/** One totals save merged into the run's totals, as Mongo applies it. */
function applyTotals(update: { $set: Record<string, any>; $inc?: Record<string, number> }): void {
  Object.assign(tsWrites.totals, update.$set)
  for (const [k, n] of Object.entries(update.$inc ?? {})) tsWrites.totals[k] = (tsWrites.totals[k] ?? 0) + n
}
/** A result save's filter: the run, the file, the name and the row. */
type ResultFilter = { testFile?: string | null; testName: string; dataRowIndex?: number | { $exists: false } }
/** A stored result's place in the stand-in store: its file and name, as the
 * unique index on run, file and name holds one document for each. */
function storeKey(doc: { testFile?: unknown; testName: string }): string {
  return `${String(doc.testFile ?? '')}|${doc.testName}`
}
/** One save merged into a stored document, as Mongo applies an upsert: an
 * insert takes the filter's file, name and row too. */
function applyUpdate(store: Map<string, Record<string, any>>, filter: ResultFilter, update: MongoUpdate): void {
  const key = storeKey(filter)
  const doc = store.get(key) ?? {
    testFile: filter.testFile, testName: filter.testName,
    ...(typeof filter.dataRowIndex === 'number' ? { dataRowIndex: filter.dataRowIndex } : {}),
    ...update.$setOnInsert,
  }
  Object.assign(doc, update.$set)
  for (const k of Object.keys(update.$unset ?? {})) delete doc[k]
  store.set(key, doc)
}
/** The stand-in store's results by name, as most cases read them. Two
 * results with one name, from two files, are read with `all()` instead. */
function byName(store: Map<string, Record<string, any>>): Map<string, Record<string, any>> {
  const view = new Map<string, Record<string, any>>()
  for (const doc of store.values()) {
    if (view.has(doc.testName)) throw new Error(`two results are named "${doc.testName}": read them with all()`)
    view.set(doc.testName, doc)
  }
  return view
}
/** Whether a stored document's row is the one a filter asks for, as Mongo
 * reads it: a filter that names no row matches any. */
function rowMatches(want: ResultFilter['dataRowIndex'], have: unknown): boolean {
  if (want === undefined) return true
  return typeof want === 'number' ? have === want : have === undefined
}
/** The route's answer for a save that failed. */
const answer = (status: number, error: string, message: string) => Response.json({ error, message }, { status })
/** How a save fails once the server has gone away: a request that never
 * gets an answer rejects, as Node's `fetch` does; the others are answers. */
function dropAnswer(way: DropWay): Response {
  if (way === 'connection-refused') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  if (way === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  if (way === 'database') return answer(503, 'unreachable', "The server can't reach its database: the server went away")
  return new Response('Bad Gateway', { status: 502 })
}
/** One result save into the store: delayed, held or refused as the case
 * asks, then merged and recorded. The store holds one document per file
 * and name, as the unique index on run, file and name does, so a save
 * whose filter doesn't match that document's row is an insert the index
 * refuses, which the route answers with 409. */
async function save(filter: ResultFilter, update: MongoUpdate): Promise<Response> {
  const store = tsWrites.docs
  const testName = filter.testName
  tsWrites.attempts.push(testName)
  const stored = store.get(storeKey(filter))
  if (stored && !rowMatches(filter.dataRowIndex, stored.dataRowIndex)) {
    return answer(409, 'duplicate', `Another result saved for this run has this test's file and name, so this one was refused (E11000 duplicate key error collection: testexecutions dup key: { testName: ${JSON.stringify(testName)} })`)
  }
  await saveDelay()
  const hold = tsWrites.holds.get(testName)
  if (hold) {
    tsWrites.holds.delete(testName)
    await hold
  }
  if (tsWrites.dropped) return dropAnswer(tsWrites.dropped)
  if (tsWrites.refused.has(testName)) return answer(422, 'invalid', "The result can't be saved as sent: write refused")
  applyUpdate(store, filter, update)
  tsWrites.events.push(`save ${testName}`)
  return new Response(null, { status: 204 })
}
/** The results route, as the reporter reaches it with `fetch`. */
async function standInServer(url: string | URL, init?: RequestInit): Promise<Response> {
  if (tsWrites.unreachable) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  const body = JSON.parse(String(init?.body))
  if (String(url).endsWith('/results/totals')) {
    if (tsWrites.dropped) return dropAnswer(tsWrites.dropped)
    tsWrites.summary = body.update.$set
    applyTotals(body.update)
    tsWrites.events.push('totals')
    return new Response(null, { status: 204 })
  }
  return save(body.filter, body.update)
}
vi.stubGlobal('fetch', vi.fn(standInServer))

const { ResultsReporter } = await import('@server/infrastructure/playwright/resultsReporter.js')
const { loadReporterBundle } = await import('./_reporterBundle.js')
const { failedInCopyMessage } = await import('@server/infrastructure/playwright/copyOutcomes.js')

// ── Playwright stand-ins ──────────────────────────────────────────

const SHARED = { name: 'Provides employee:exists', metadata: {}, dependencies: [] }
const COPY = { name: 'Provides employee:exists (copy for Terminate an employee)', metadata: { copy: 'tc-terminate', copyFor: 'Terminate an employee' }, dependencies: [] }
// Terminate's own project waits for its copy of Create, as the config writes it.
const OWN = { name: 'Requires employee:exists (copy for Terminate an employee)', metadata: { copy: 'tc-terminate', copyFor: 'Terminate an employee' }, dependencies: [COPY.name] }
const PROJECTS = [SHARED, { name: 'Requires employee:exists', metadata: {} }, COPY, OWN, { name: 'Chromium', metadata: {} }]

function testIn(title: string, project: { name: string; metadata: object }): TestCase {
  return {
    title, location: { file: `/runs/r1/tests/${title}.spec.ts`, line: 1, column: 1 },
    outcome: () => 'expected', parent: { project: () => project },
  } as unknown as TestCase
}
function resultOf(status: TestResult['status'], extra: Record<string, unknown> = {}): TestResult {
  return {
    status, duration: 5, retry: 0, startTime: new Date('2026-11-09T10:00:00Z'), steps: [], errors: [], attachments: [], ...extra,
  } as unknown as TestResult
}
const step = (title: string) => ({ title, category: 'pw:api', duration: 1, startTime: new Date('2026-11-09T10:00:00Z'), steps: [] })

const createShared = testIn('Create an employee', SHARED)
const createCopy = testIn('Create an employee', COPY)
const terminate = testIn('Terminate an employee', OWN)
const search = testIn('Search', { name: 'Chromium', metadata: {} })
const exportList = testIn('Export the list', { name: 'Chromium', metadata: {} })
const printList = testIn('Print the list', { name: 'Chromium', metadata: {} })
const suite = (tests: TestCase[]) => ({ allTests: () => tests })
const config = { projects: PROJECTS, configFile: '/runs/r1/playwright.config.ts' }

// ── The two forms, behind one driver ──────────────────────────────

interface Driver {
  onBegin(tests: TestCase[]): void
  onTestEnd(test: TestCase, result: TestResult): Promise<void>
  onEnd(): Promise<void>
  /** The last document saved for each test, by name, and the run summary. */
  docs(): Map<string, Record<string, any>>
  /** Every stored document, for two with one name. */
  all(): Record<string, any>[]
  /** Documents an earlier pass saved, as one database holds them. */
  seed(docs: Iterable<Record<string, any>>): void
  summary(): Record<string, any> | null
}

/** A driver for a reporter made by `make`, against a fresh stand-in server. */
function driverFor(make: () => InstanceType<typeof ResultsReporter>): Driver {
  resetStandIns()
  const r = make()
  return {
    onBegin: tests => r.onBegin(config as never, suite(tests) as never),
    onTestEnd: (t, res) => r.onTestEnd(t, res),
    onEnd: () => r.onEnd({ status: 'passed' } as FullResult),
    docs: () => byName(tsWrites.docs),
    all: () => [...tsWrites.docs.values()],
    seed: saved => { for (const doc of saved) tsWrites.docs.set(storeKey(doc as ResultFilter), doc) },
    summary: () => tsWrites.summary,
  }
}
const tsDriver = () => driverFor(() => new ResultsReporter())
const cjsDriver = () => driverFor(() => new (loadReporterBundle())())

/** Hold the next save of a test until the returned function is called. */
function hold(testName: string): () => void {
  let release!: () => void
  tsWrites.holds.set(testName, new Promise<void>(r => { release = r }))
  return release
}
/** Long enough for every save that isn't held to finish. */
const settle = () => new Promise(r => setTimeout(r, 20))

/** The run's manifest for tests at `testIn`'s place, `tests/<title>.spec.ts`:
 * each keyed by its file and title, as the run writes it. */
function manifestOf(byTitle: Record<string, string>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(byTitle).map(([title, id]) => [resultKeyOf(`tests/${title}.spec.ts`, title), id])))
}

let manifestPath: string
/** What each reporter wrote to stderr in this case. */
let warnings: string[]
let stderr: { mockRestore(): void }
beforeEach(() => {
  manifestPath = path.join(os.tmpdir(), `own-copies-manifest-${Date.now()}-${Math.random()}.json`)
  fs.writeFileSync(manifestPath, manifestOf({ 'Create an employee': 's-create', 'Terminate an employee': 's-terminate', Search: 's-search', 'Export the list': 's-export', 'Print the list': 's-print', 'Download A Patent PDF': 's-patent' }))
  tsWrites.totals = {}
  Object.assign(process.env, {
    OTTOTESTER_WORKSPACE_ID: 'ws-1', OTTOTESTER_VARIANT_ID: 'v-1', OTTOTESTER_RUN_ID: 'r-1',
    OTTOTESTER_RUN_TYPE: 'replay', OTTOTESTER_MANIFEST_PATH: manifestPath,
    OTTOTESTER_BACKEND_URL: 'http://backend.test', OTTOTESTER_RUN_TOKEN: 'b'.repeat(64),
  })
  warnings = []
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    warnings.push(String(chunk))
    return true
  })
})
afterEach(() => {
  for (const k of ['OTTOTESTER_WORKSPACE_ID', 'OTTOTESTER_VARIANT_ID', 'OTTOTESTER_RUN_ID', 'OTTOTESTER_RUN_TYPE', 'OTTOTESTER_MANIFEST_PATH', 'OTTOTESTER_BACKEND_URL', 'OTTOTESTER_RUN_TOKEN', 'OTTOTESTER_DATA_ROW_INDEX']) delete process.env[k]
  fs.rmSync(manifestPath, { force: true })
  stderr.mockRestore()
})

describe.each([['the TS class', tsDriver], ['the bundle a run loads', cjsDriver]])('%s', (_name, make) => {
  it('stores a passed and a failed copy as one failed result, from the failed copy, counted once', async () => {
    const d = make()
    d.onBegin([createShared, createCopy, terminate])
    await d.onTestEnd(createShared, resultOf('passed', { steps: [step('shared step')] }))
    await d.onTestEnd(createCopy, resultOf('failed', {
      error: { message: 'Timed out waiting for the Save button' },
      steps: [step('copy step')],
      attachments: [{ name: 'trace', path: '/runs/r1/test-results/copy/trace.zip', contentType: 'application/zip' }],
    }))
    await d.onEnd()

    const doc = d.docs().get('Create an employee')!
    expect(doc.status).toBe('failed')
    expect(doc.errorMessage).toBe('In the copy for "Terminate an employee": Timed out waiting for the Save button')
    // The failed copy's whole payload, so the evidence matches the error.
    expect(doc.steps.map((s: { name: string }) => s.name)).toEqual(['copy step'])
    expect(doc.attachments).toEqual([{ name: 'trace', path: '/runs/r1/test-results/copy/trace.zip', contentType: 'application/zip' }])
    expect(doc.copies).toEqual([
      { project: SHARED.name, status: 'passed' },
      expect.objectContaining({ copy: 'tc-terminate', copyFor: 'Terminate an employee', project: COPY.name, status: 'failed' }),
    ])
    expect(d.summary()).toMatchObject({ totalTests: 2, passed: 0, failed: 1, skipped: 1 })
  })

  it('keeps the failed copy when an earlier write for the same test saves last', async () => {
    // Playwright doesn't wait for one onTestEnd before the next, and the
    // shared copy's write is slow to save, so the failed copy's write
    // would land first and the passed-only one over it.
    const d = make()
    d.onBegin([createShared, createCopy, terminate])
    tsWrites.delays = [30, 0]
    const ends = [d.onTestEnd(createShared, resultOf('passed'))]
    await new Promise(r => setTimeout(r, 0))
    ends.push(d.onTestEnd(createCopy, resultOf('failed', { error: { message: 'boom' } })))
    await d.onEnd()
    await Promise.all(ends)
    await new Promise(r => setTimeout(r, 60))

    expect(d.docs().get('Create an employee')).toMatchObject({
      status: 'failed',
      copies: [{ status: 'passed' }, { copy: 'tc-terminate', status: 'failed' }],
    })
    expect(d.summary()).toMatchObject({ totalTests: 2, passed: 0, failed: 1, skipped: 1 })
  })

  it('writes a copy that never started as skipped at the end of the pass, naming the copy', async () => {
    const d = make()
    d.onBegin([createShared, createCopy, terminate])
    await d.onTestEnd(createShared, resultOf('passed'))
    await d.onTestEnd(createCopy, resultOf('failed', { error: { message: 'boom' } }))
    expect(d.docs().has('Terminate an employee')).toBe(false)
    await d.onEnd()

    expect(d.docs().get('Terminate an employee')).toMatchObject({
      status: 'skipped',
      errorMessage: 'Didn\'t run in its own copy because "Create an employee" failed, and this test needs it to pass first.',
      copies: [{ copy: 'tc-terminate', status: 'skipped', errorMessage: 'Didn\'t run in its own copy because "Create an employee" failed, and this test needs it to pass first.' }],
    })
  })

  // A heal check's issue recount reads the results stamped with its pass,
  // and a test with no copy started has only this one.
  it('stamps a copy that never started in a heal check with that check\'s pass', async () => {
    process.env.OTTOTESTER_RUN_PASS = 'heal-2'
    try {
      const d = make()
      d.onBegin([createShared, createCopy, terminate])
      await d.onTestEnd(createShared, resultOf('passed'))
      await d.onTestEnd(createCopy, resultOf('failed', { error: { message: 'boom' } }))
      await d.onEnd()

      expect(d.docs().get('Terminate an employee')).toMatchObject({ status: 'skipped', runPass: 'heal-2' })
    } finally {
      delete process.env.OTTOTESTER_RUN_PASS
    }
  })

  it('names no sign-in step as what a copy waited for, as the run\'s own records don\'t', async () => {
    const signIn = { name: 'fixtures', metadata: {}, dependencies: [] }
    const ownAfterSignIn = { ...OWN, dependencies: [COPY.name, 'fixtures'] }
    const d = make()
    const signInTest = { ...testIn('Sign in as admin', signIn), location: { file: '/runs/r1/tests/_fixtures/sign-in.spec.ts', line: 1, column: 1 } } as unknown as TestCase
    const terminateAfterSignIn = testIn('Terminate an employee', ownAfterSignIn)
    d.onBegin([createShared, createCopy, terminateAfterSignIn])
    await d.onTestEnd(signInTest, resultOf('failed', { error: { message: 'bad password' } }))
    await d.onEnd()

    expect(d.docs().get('Terminate an employee')).toMatchObject({ status: 'skipped', errorMessage: 'Didn\'t run in its own copy.' })
  })

  it('reads a passed copy beside a copy that never started as skipped, not passed', async () => {
    const d = make()
    d.onBegin([createShared, createCopy])
    await d.onTestEnd(createShared, resultOf('passed'))
    await d.onEnd()

    expect(d.docs().get('Create an employee')).toMatchObject({ status: 'skipped', errorMessage: 'Didn\'t run in the copy for "Terminate an employee".' })
    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 0, skipped: 1 })
  })

  it('keeps a timed-out or interrupted copy\'s detail on the result', async () => {
    for (const status of ['timedOut', 'interrupted'] as const) {
      const d = make()
      d.onBegin([createShared, createCopy])
      await d.onTestEnd(createShared, resultOf('passed'))
      await d.onTestEnd(createCopy, resultOf(status, { error: { message: 'stopped' } }))
      await d.onEnd()
      expect(d.docs().get('Create an employee')).toMatchObject({ status, copies: [{ status: 'passed' }, { status }] })
    }
  })

  it('stores a passing test that ran only in its own copy from that copy', async () => {
    const d = make()
    d.onBegin([terminate])
    await d.onTestEnd(terminate, resultOf('passed', { steps: [step('terminated')] }))
    await d.onEnd()

    const doc = d.docs().get('Terminate an employee')!
    expect(doc).toMatchObject({ status: 'passed', copies: [{ copy: 'tc-terminate', status: 'passed' }] })
    expect(doc.errorMessage).toBeUndefined()
    expect(doc.steps.map((s: { name: string }) => s.name)).toEqual(['terminated'])
    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 1 })
  })

  it("clears an earlier copy's evidence when a copy that never started becomes the one that speaks", async () => {
    const d = make()
    d.onBegin([createShared, createCopy])
    await d.onTestEnd(createShared, resultOf('passed', {
      attachments: [{ name: 'trace', path: '/runs/r1/test-results/shared/trace.zip', contentType: 'application/zip' }],
    }))
    expect(d.docs().get('Create an employee')!.attachments).toHaveLength(1)
    await d.onEnd()

    const doc = d.docs().get('Create an employee')!
    expect(doc.status).toBe('skipped')
    // The console and network report reads the first trace here: none.
    expect(doc).not.toHaveProperty('attachments')
  })

  it("keeps no stack or screenshot of an earlier failing copy beside a later representative's error", async () => {
    const d = make()
    d.onBegin([createShared, createCopy])
    await d.onTestEnd(createCopy, resultOf('failed', {
      error: { message: 'copy failed', stack: 'at copy.spec.ts:3' },
      attachments: [{ name: 'screenshot', path: '/runs/r1/test-results/copy/test-failed-1.png', contentType: 'image/png' }],
    }))
    await d.onTestEnd(createShared, resultOf('failed', { error: { message: 'Saved' } }))
    await d.onEnd()

    const doc = d.docs().get('Create an employee')!
    expect(doc.errorMessage).toBe(failedInCopyMessage({}, 'Create an employee', 'Saved'))
    expect(doc).not.toHaveProperty('errorStack')
    expect(doc).not.toHaveProperty('attachments')
    // Each copy still keeps its own evidence in its outcome.
    expect(doc.copies[1].attachments).toEqual([{ name: 'screenshot', path: '/runs/r1/test-results/copy/test-failed-1.png', contentType: 'image/png' }])
  })

  it("words a copy's error as the shared formatter does", async () => {
    const d = make()
    d.onBegin([createShared, createCopy])
    await d.onTestEnd(createCopy, resultOf('failed', { error: { message: 'boom' } }))
    await d.onEnd()
    expect(d.docs().get('Create an employee')!.errorMessage)
      .toBe(failedInCopyMessage({ copy: 'tc-terminate', copyFor: 'Terminate an employee' }, 'Create an employee', 'boom'))
  })

  it('keeps a copied setup step under _fixtures/ out of the results and the totals', async () => {
    // An older data setup step in the copied chain: its copy passes, its
    // shared run never starts (its sign-in failed), and Terminate's own
    // run never starts either.
    const setupIn = (project: { name: string; metadata: object }) => ({
      ...testIn('Make a pending leave request', project),
      location: { file: '/runs/r1/tests/_fixtures/leave-pending.spec.ts', line: 1, column: 1 },
    }) as unknown as TestCase
    const d = make()
    d.onBegin([setupIn(SHARED), setupIn(COPY), terminate])
    await d.onTestEnd(setupIn(COPY), resultOf('passed'))
    await d.onEnd()

    expect(d.docs().has('Make a pending leave request')).toBe(false)
    expect(d.docs().get('Terminate an employee')).toMatchObject({ status: 'skipped' })
    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 0, skipped: 1 })
  })

  it('writes a test with no copies as before, with no copies field', async () => {
    const d = make()
    d.onBegin([createShared, createCopy, search])
    await d.onTestEnd(search, resultOf('passed'))
    await d.onEnd()
    expect(d.docs().get('Search')).not.toHaveProperty('copies')
    expect(d.docs().get('Search')!.status).toBe('passed')
  })

  // ── A test saved more than once, as a heal check does ──────────────

  it("clears a failed first pass's error, stack, type and screenshot when the heal check passes", async () => {
    const d = make()
    d.onBegin([search])
    await d.onTestEnd(search, resultOf('failed', {
      error: { message: 'waiting for selector "#results"', stack: 'at search.spec.ts:7' },
      attachments: [{ name: 'screenshot', path: '/runs/r1/test-results/search/test-failed-1.png', contentType: 'image/png' }],
    }))
    expect(d.docs().get('Search')).toMatchObject({ errorType: 'selector-not-found', errorStack: 'at search.spec.ts:7' })
    await d.onTestEnd(search, resultOf('passed'))
    await d.onEnd()

    const doc = d.docs().get('Search')!
    expect(doc.status).toBe('passed')
    for (const field of ['errorMessage', 'errorStack', 'errorType', 'attachments']) expect(doc).not.toHaveProperty(field)
  })

  it("keeps the second failure's message and type, and no stack from the first", async () => {
    const d = make()
    d.onBegin([search])
    await d.onTestEnd(search, resultOf('failed', { error: { message: 'waiting for selector "#results"', stack: 'at search.spec.ts:7' } }))
    await d.onTestEnd(search, resultOf('failed', { error: { message: 'net::ERR_CONNECTION_REFUSED at /search' } }))
    await d.onEnd()

    const doc = d.docs().get('Search')!
    expect(doc).toMatchObject({ status: 'failed', errorMessage: 'net::ERR_CONNECTION_REFUSED at /search', errorType: 'network-error' })
    expect(doc).not.toHaveProperty('errorStack')
  })

  // ── Saves in progress, or failing, when the run ends ──────────────

  it('writes no totals until a save in progress finishes', async () => {
    const d = make()
    d.onBegin([search])
    const release = hold('Search')
    // Playwright calls onEnd without waiting for onTestEnd.
    const ended = d.onTestEnd(search, resultOf('passed'))
    const finished = d.onEnd()
    await settle()
    expect(tsWrites.events).toEqual([])

    release()
    await finished
    await ended
    expect(tsWrites.events).toEqual(['save Search', 'totals'])
    expect(d.docs().get('Search')!.status).toBe('passed')
    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 1 })
  })

  it('saves the other results and the totals when one save fails, counting that test and naming it', async () => {
    const d = make()
    d.onBegin([search, exportList, printList])
    const release = hold('Search')
    tsWrites.refused.add('Export the list')
    const ends = [
      d.onTestEnd(search, resultOf('passed')),
      d.onTestEnd(exportList, resultOf('failed', { error: { message: 'boom' } })),
    ]
    await settle()
    // A test that ends after the refusal is handled is still saved.
    ends.push(d.onTestEnd(printList, resultOf('passed')))
    const finished = d.onEnd()
    await settle()
    // The held save still keeps the end waiting.
    expect(tsWrites.events).toEqual(['save Print the list'])

    release()
    await finished
    await Promise.all(ends)
    expect(tsWrites.events).toEqual(['save Print the list', 'save Search', 'totals'])
    expect(d.docs().has('Export the list')).toBe(false)
    expect(d.summary()).toMatchObject({ totalTests: 3, passed: 2, failed: 1 })
    expect(warnings.some(w => w.includes('could not save') && w.includes('Export the list') && w.includes('write refused'))).toBe(true)
  })

  it("saves nothing more and writes no totals when the server can't be reached", async () => {
    const d = make()
    tsWrites.unreachable = true
    d.onBegin([search, exportList])
    await d.onTestEnd(search, resultOf('passed'))
    await d.onTestEnd(exportList, resultOf('passed'))
    await d.onEnd()

    expect(d.docs().size).toBe(0)
    expect(d.summary()).toBeNull()
    expect(warnings.some(w => w.includes('nothing more is saved for this run') && w.includes('ECONNREFUSED'))).toBe(true)
  })

  it.each<DropWay>(['connection-refused', 'timeout', 'database', 'gateway'])(
    'waits for a save in progress, starts no later one and writes no totals when the server goes away mid-run (%s)',
    async (way) => {
      const d = make()
      d.onBegin([search, exportList, printList])
      const release = hold('Search')
      const searchEnded = d.onTestEnd(search, resultOf('passed'))
      await settle()
      tsWrites.dropped = way
      await d.onTestEnd(exportList, resultOf('passed'))
      await d.onTestEnd(printList, resultOf('passed'))
      let finished = false
      const ended = d.onEnd().then(() => { finished = true })
      await settle()
      // Search's save is still in progress, so the end of the run waits.
      expect(finished).toBe(false)

      release()
      await ended
      await searchEnded
      // The write after the drop failed, and no later one was tried.
      expect(tsWrites.attempts).toEqual(['Search', 'Export the list'])
      expect(d.summary()).toBeNull()
      expect(warnings.some(w => w.includes('nothing more is saved for this run'))).toBe(true)
      expect(warnings.some(w => w.includes('could not save'))).toBe(false)
    },
  )

  // ── What a real run used to save differently ──────────────────────

  it.each([
    ['Test timeout of 30000ms exceeded.', 'timeout'],
    ['Error: expect(received).toBe(expected)', 'assertion-failure'],
    ['Error: expect(locator).toBeVisible() failed\nExpected: visible\nReceived: hidden', 'assertion-failure'],
    ['Expected: 3\nReceived: 4', 'assertion-failure'],
    ['Error: page.goto: Navigation to "x" is interrupted', 'navigation-error'],
    ['waiting for selector "#a"', 'selector-not-found'],
    ['page.goto: net::ERR_ABORTED', 'network-error'],
    ['something nobody planned for', 'unknown'],
  ])('saves the failure type the shared rules choose for %j', async (message, type) => {
    const d = make()
    d.onBegin([search])
    await d.onTestEnd(search, resultOf('failed', { error: { message } }))
    await d.onEnd()

    expect(d.docs().get('Search')!.errorType).toBe(type)
  })

  it('leaves a sign-in step out of the results and the totals, outside an own copy too', async () => {
    const signIn = {
      title: 'Login as Admin', location: { file: '/runs/r1/tests/_fixtures/login-as-admin.spec.ts', line: 1, column: 1 },
      outcome: () => 'expected', parent: { project: () => ({ name: 'Chromium', metadata: {} }) },
    } as unknown as TestCase
    const d = make()
    d.onBegin([signIn, search])
    await d.onTestEnd(signIn, resultOf('passed'))
    await d.onTestEnd(search, resultOf('passed'))
    await d.onEnd()

    expect([...d.docs().keys()]).toEqual(['Search'])
    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 1 })
  })

  it("leaves the run's own seed test out of the results, the totals and the duration", async () => {
    const seed = {
      title: 'seed', location: { file: '/runs/r1/tests/_ottotester-seed.spec.ts', line: 1, column: 1 },
      outcome: () => 'expected', parent: { project: () => ({ name: 'Chromium', metadata: {} }) },
    } as unknown as TestCase
    const d = make()
    d.onBegin([seed, search])
    await d.onTestEnd(seed, resultOf('passed', { duration: 7 }))
    await d.onTestEnd(search, resultOf('passed'))
    await d.onEnd()

    expect([...d.docs().keys()]).toEqual(['Search'])
    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 1, durationMs: 5 })
  })

  it("counts a person's own spec named seed.spec.ts", async () => {
    const nested = {
      title: 'Not in the list', location: { file: '/runs/r1/tests/seed.spec.ts', line: 1, column: 1 },
      outcome: () => 'expected', parent: { project: () => ({ name: 'Chromium', metadata: {} }) },
    } as unknown as TestCase
    const d = make()
    d.onBegin([nested])
    await d.onTestEnd(nested, resultOf('passed'))
    await d.onEnd()

    expect(d.summary()).toMatchObject({ totalTests: 1, passed: 1 })
  })

  // A heal check's issue recount reads only results its own pass saved.
  it('stamps every result with the pass that saved it', async () => {
    const first = make()
    first.onBegin([search])
    await first.onTestEnd(search, resultOf('failed', { error: { message: 'boom' } }))
    await first.onEnd()
    expect(first.docs().get('Search')!.runPass).toBe('first')

    process.env.OTTOTESTER_RUN_PASS = 'heal-2'
    try {
      const check = make()
      check.onBegin([search])
      await check.onTestEnd(search, resultOf('passed'))
      await check.onEnd()
      expect(check.docs().get('Search')!.runPass).toBe('heal-2')
    } finally {
      delete process.env.OTTOTESTER_RUN_PASS
    }
  })

  // All rows: each later row's pass saves its results apart, so every row
  // keeps its own error, steps and evidence, and adds its counts to the
  // run's totals. Each pass is a fresh reporter, as each is a fresh
  // Playwright process; the documents carry over as one database holds them.
  describe('a run that uses every row of its Set', () => {
    const patent = testIn('Download A Patent PDF', { name: 'Chromium', metadata: {} })
    /** One row's pass: `rowIndex` counted from 0, as the row runner sets
     * `OTTOTESTER_DATA_ROW_INDEX`. Returns the documents saved so far. */
    async function rowPass(rowIndex: number | undefined, result: TestResult, carry = new Map<string, Record<string, any>>()): Promise<Map<string, Record<string, any>>> {
      if (rowIndex === undefined) delete process.env.OTTOTESTER_DATA_ROW_INDEX
      else process.env.OTTOTESTER_DATA_ROW_INDEX = String(rowIndex)
      const d = make()
      d.seed(carry.values())
      d.onBegin([patent])
      await d.onTestEnd(patent, result)
      await d.onEnd()
      return new Map(d.docs())
    }
    const row1 = () => resultOf('passed', { duration: 20, steps: [step('Open patent US-0174465-B2')] })
    const row2 = () => resultOf('failed', {
      duration: 31, steps: [step('Open patent US-6285999-B1')],
      error: { message: "Error: expect(locator).toBeVisible() failed\nLocator: getByText('US-6285999-B1')" },
      attachments: [{ name: 'screenshot', path: '/runs/r1/rows/row-2/test-results/patent/test-failed-1.png', contentType: 'image/png' }],
    })
    const row3 = () => resultOf('failed', {
      duration: 41, steps: [step('Wait for the download')],
      error: { message: 'TimeoutError: page.waitForEvent: Timeout 30000ms exceeded while waiting for event "download"' },
    })
    const stepNames = (doc: Record<string, any>) => doc.steps.map((s: { name: string }) => s.name)

    it("saves each later row's result apart, under its row's name, with its own error, steps and evidence", async () => {
      let docs = await rowPass(0, row1())
      docs = await rowPass(1, row2(), docs)
      docs = await rowPass(2, row3(), docs)

      expect([...docs.keys()].sort()).toEqual(['Download A Patent PDF', 'Download A Patent PDF [row 2]', 'Download A Patent PDF [row 3]'])
      const first = docs.get('Download A Patent PDF')!
      expect(first.dataRowIndex).toBeUndefined()
      expect(first.status).toBe('passed')
      expect(first.errorMessage).toBeUndefined()
      expect(stepNames(first)).toEqual(['Open patent US-0174465-B2'])

      const second = docs.get('Download A Patent PDF [row 2]')!
      expect(second).toMatchObject({ dataRowIndex: 1, status: 'failed', testScriptId: 's-patent', durationMs: 31 })
      expect(second.errorMessage).toContain("getByText('US-6285999-B1')")
      expect(stepNames(second)).toEqual(['Open patent US-6285999-B1'])
      expect(second.attachments).toEqual([expect.objectContaining({ path: '/runs/r1/rows/row-2/test-results/patent/test-failed-1.png' })])

      const third = docs.get('Download A Patent PDF [row 3]')!
      expect(third).toMatchObject({ dataRowIndex: 2, status: 'failed', testScriptId: 's-patent', durationMs: 41 })
      expect(third.errorMessage).toContain('waiting for event "download"')
      expect(third.errorMessage).not.toContain('US-6285999-B1')
      expect(stepNames(third)).toEqual(['Wait for the download'])
      expect(third.attachments).toBeUndefined()
    })

    it("adds a later row's counts to the run's totals, so they count every row", async () => {
      let docs = await rowPass(0, row1())
      expect(tsWrites.totals).toMatchObject({ totalTests: 1, passed: 1, failed: 0, durationMs: 20 })
      docs = await rowPass(1, row2(), docs)
      await rowPass(2, row3(), docs)
      expect(tsWrites.totals).toMatchObject({ totalTests: 3, passed: 1, failed: 2, durationMs: 92 })
    })

    // A test whose own title reads `Download A Patent PDF [row 2]`, in the
    // patent test's own file, where its result would be row 2's.
    it("never lets a test titled like another test's row replace that row's result", async () => {
      const lookalike = { ...testIn('Download A Patent PDF [row 2]', { name: 'Chromium', metadata: {} }), location: patent.location } as unknown as TestCase
      fs.writeFileSync(manifestPath, JSON.stringify({
        [resultKeyOf('tests/Download A Patent PDF.spec.ts', 'Download A Patent PDF')]: 's-patent',
        [resultKeyOf('tests/Download A Patent PDF.spec.ts', 'Download A Patent PDF [row 2]')]: 's-lookalike',
      }))
      let docs = await rowPass(0, row1())
      docs = await rowPass(1, row2(), docs)

      delete process.env.OTTOTESTER_DATA_ROW_INDEX
      const d = make()
      d.seed(docs.values())
      d.onBegin([lookalike])
      await d.onTestEnd(lookalike, resultOf('passed'))
      await d.onEnd()

      // Row 2's result is still row 2's, and the clash is named in the log
      // with the database's own words, as when the reporter wrote to it.
      expect(d.docs().get('Download A Patent PDF [row 2]')).toMatchObject({ dataRowIndex: 1, status: 'failed', testScriptId: 's-patent' })
      expect(warnings.join('')).toContain('could not save "Download A Patent PDF [row 2]"')
      expect(warnings.join('')).toContain('E11000 duplicate key')
    })

    // The same title in another file is another test, with a result of its own.
    it("saves a test in another file titled like a row's result beside it, leaving the row's alone", async () => {
      const lookalike = testIn('Download A Patent PDF [row 2]', { name: 'Chromium', metadata: {} })
      fs.writeFileSync(manifestPath, manifestOf({ 'Download A Patent PDF': 's-patent', 'Download A Patent PDF [row 2]': 's-lookalike' }))
      let docs = await rowPass(0, row1())
      docs = await rowPass(1, row2(), docs)

      delete process.env.OTTOTESTER_DATA_ROW_INDEX
      const d = make()
      d.seed(docs.values())
      d.onBegin([lookalike])
      await d.onTestEnd(lookalike, resultOf('passed'))
      await d.onEnd()

      const both = d.all().filter(doc => doc.testName === 'Download A Patent PDF [row 2]')
      expect(both.map(doc => [doc.testScriptId, doc.dataRowIndex, doc.status]).sort()).toEqual([
        ['s-lookalike', undefined, 'passed'],
        ['s-patent', 1, 'failed'],
      ])
      expect(warnings.join('')).not.toContain('could not save')
    })

    it('saves a run without rows as before, under the plain name, setting the totals', async () => {
      const docs = await rowPass(undefined, row2())
      expect([...docs.keys()]).toEqual(['Download A Patent PDF'])
      expect(docs.get('Download A Patent PDF')!.dataRowIndex).toBeUndefined()
      expect(tsWrites.totals).toMatchObject({ totalTests: 1, failed: 1 })
    })
  })

  it("counts a test missing from the run's list of scripts in the run's duration", async () => {
    const unlisted = testIn('Not in the list', { name: 'Chromium', metadata: {} })
    const d = make()
    d.onBegin([unlisted])
    await d.onTestEnd(unlisted, resultOf('passed', { duration: 7 }))
    await d.onEnd()

    expect(d.docs().size).toBe(0)
    expect(d.summary()).toMatchObject({ totalTests: 1, durationMs: 7 })
  })
})
