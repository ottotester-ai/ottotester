/**
 * The ONE reader of a test's cleanup evidence: the small file a test
 * writes in the run folder just before it submits a save that creates a
 * record, holding every name it typed, and adds each cleanup's outcome to
 * when the cleanup ends.
 *
 * The file is the one source, because it survives a stop: a test killed
 * mid-cleanup never reports, but its file still says what it created.
 * Two places read it, and they must not drift: the streaming reporter
 * forwards a test's file as the test ends, for the live run card, and the
 * run reads every file a pass left once the pass is over. Both go through
 * `parseCleanupEvidence`.
 *
 * Where the file lives is worked out in one place too: `cleanupEvidenceFile`
 * for the run, and the same rule as source text (`cleanupEvidenceFileSource`)
 * pasted into the cleanup helper and the streaming reporter, which run
 * inside Playwright and can't import it. Its test checks the two agree.
 * So is the run's list of the tests that may clean up (`cleanupListFile`),
 * which the helper checks before it notes a create.
 *
 * Lives in `infrastructure/` so the executor and the run (`application/`)
 * can both import it, as `signInRouteDisposition.ts` does.
 */
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '../pathSafety.js'
import * as fs from 'fs'
import * as path from 'path'
import {
  type ITestCleanup,
  type ITestCleanupUnconfirmed,
  TEST_CLEANUP_OUTCOMES,
  TEST_CLEANUP_REASONS,
  TEST_CLEANUP_RECORD_KEEP_MAX,
  type TestCleanupOutcome,
  type TestCleanupReason,
} from '@server/db/models/testCleanup.js'
import { FIRST_PASS_NAME, RUN_OR_COPY_ID, RUN_OUTPUT_FOLDER, RUN_PASS_NAME, runOutputDir } from './runFolderNames.js'

/** How long a test's cleanup may spend on each record it removes, on top
 * of the test's own time limit, before that record is "not confirmed"
 * (timed out). Also what the run adds to its Playwright process's time
 * limit: once for each test that cleans up in a pass, since its records
 * aren't known until it runs, and once for each waiting record in the
 * cleanup step after the pass. */
export const CLEANUP_TIME_LIMIT_MS = 30_000

/** A data row's index, as the run pins one, and a Playwright test id. */
const DATA_ROW = /^\d{1,6}$/
const TEST_ID = /^[A-Za-z0-9-]{1,128}$/

/**
 * One pass's folder name, from the environment its Playwright run gets:
 * the pass (`OTTOTESTER_RUN_PASS`, `FIRST_PASS_NAME` when unset) and the
 * data row (`OTTOTESTER_DATA_ROW_INDEX`), as `<pass>` or
 * `<pass>-row-<n>`. An all-rows run pins row 0 on its run step and heal
 * checks too, and a data row's passes share one pass name, so the row
 * keeps them apart. Null for a pass or row no file could be named by.
 */
export function cleanupPassKeyFromEnv(env: Readonly<Record<string, string | undefined>>): string | null {
  const pass = env.OTTOTESTER_RUN_PASS || FIRST_PASS_NAME
  const row = env.OTTOTESTER_DATA_ROW_INDEX
  if (!RUN_PASS_NAME.test(pass) || (row !== undefined && row !== '' && !DATA_ROW.test(row))) return null
  return row !== undefined && row !== '' ? `${pass}-row-${row}` : pass
}

/** The folder one pass's evidence is in, under the run folder:
 *   .artifacts/cleanup/<runId>/<pass key>
 * or null when the run id or pass key couldn't be. */
export function cleanupPassDir(runDir: string, runId: string, passKey: string | null): string | null {
  if (!passKey || !RUN_OR_COPY_ID.test(runId)) return null
  const m = /^(.+?)(?:-row-(\d{1,6}))?$/.exec(passKey)
  if (!m || !RUN_PASS_NAME.test(m[1]!)) return null
  return path.join(runOutputDir(runDir), '.artifacts', 'cleanup', runId, passKey)
}

/** The rule as the run uses it: one test's evidence file, for the run
 * folder `root`, the test's Playwright id and its pass's environment, or
 * null when any part couldn't name a file. */
export function cleanupEvidenceFile(root: string, testId: string, env: Readonly<Record<string, string | undefined>>): string | null {
  const dir = cleanupPassDir(root, env.OTTOTESTER_RUN_ID || '', cleanupPassKeyFromEnv(env))
  return dir && TEST_ID.test(testId) ? path.join(dir, `${testId}.json`) : null
}

/**
 * The same rule as source text, for the cleanup helper (TypeScript,
 * `typed`) and the streaming reporter (plain JavaScript). It defines
 * `cleanupEvidenceFile(join, root, testId, env)`, taking the path joiner
 * from the caller. Built from the same patterns as above, so the three
 * can't drift; the test runs this text against `cleanupEvidenceFile`.
 */
export function cleanupEvidenceFileSource(typed: boolean): string {
  const t = (annotation: string) => (typed ? annotation : '')
  return `function cleanupEvidenceFile(join${t(': (...parts: string[]) => string')}, root${t(': string')}, testId${t(': string')}, env${t(': Record<string, string | undefined>')})${t(': string | null')} {
  const runId = env.OTTOTESTER_RUN_ID || ''
  const pass = env.OTTOTESTER_RUN_PASS || ${JSON.stringify(FIRST_PASS_NAME)}
  const row = env.OTTOTESTER_DATA_ROW_INDEX
  const hasRow = row !== undefined && row !== ''
  if (!${RUN_OR_COPY_ID}.test(runId) || !${RUN_PASS_NAME}.test(pass) || (hasRow && !${DATA_ROW}.test(row${t(' as string')})) || !${TEST_ID}.test(testId)) return null
  return join(root, ${JSON.stringify(RUN_OUTPUT_FOLDER)}, '.artifacts', 'cleanup', runId, hasRow ? pass + '-row-' + row : pass, testId + '.json')
}`
}

/** The rule as the streaming reporter pastes it, in plain JavaScript. */
export const CLEANUP_EVIDENCE_FILE_JS = cleanupEvidenceFileSource(false)

/** The run's list of the tests that may clean up, by title:
 *   .run-lists/cleanup/<runId>/may-clean-up.json
 * or null for a run id no folder could be named by. The server writes it,
 * so it lives outside the folders test code can write (`OUTPUT_FOLDERS` in
 * `testUser.ts`): a test could otherwise leave a link where the server
 * writes it. It holds two lists
 * (`CleanupList`): the tests that clean up right after themselves, and the
 * tests other tests need, whose data is removed once the pass's tests are
 * done. */
export function cleanupListFile(runDir: string, runId: string): string | null {
  return RUN_OR_COPY_ID.test(runId) ? path.join(runDir, '.run-lists', 'cleanup', runId, 'may-clean-up.json') : null
}

/** The run's list as the cleanup helper reads it, by title: the tests
 * that clean up right after themselves, and the ones that clean up after
 * the pass (`testPlansCleanup`). */
export interface CleanupList {
  afterTest: Iterable<string>
  afterPass: Iterable<string>
}

/** Write the run's list (`cleanupListFile`). Throws when it can't, and a
 * test then removes nothing (`CLEANUP_HELPER_SOURCE`). */
export function writeCleanupList(runDir: string, runId: string, list: CleanupList): void {
  const file = cleanupListFile(runDir, runId)
  if (!file) throw new Error(`no cleanup folder for run id "${runId}"`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ afterTest: [...list.afterTest], afterPass: [...list.afterPass] }))
}

/** `cleanupListFile` as source text, for the cleanup helper, which runs
 * inside Playwright and can't import it. It defines
 * `cleanupListFile(join, root, env)`; the test runs this text against
 * `cleanupListFile`. */
export function cleanupListFileSource(typed: boolean): string {
  const t = (annotation: string) => (typed ? annotation : '')
  return `function cleanupListFile(join${t(': (...parts: string[]) => string')}, root${t(': string')}, env${t(': Record<string, string | undefined>')})${t(': string | null')} {
  const runId = env.OTTOTESTER_RUN_ID || ''
  return ${RUN_OR_COPY_ID}.test(runId) ? join(root, '.run-lists', 'cleanup', runId, 'may-clean-up.json') : null
}`
}

/** One record a test noted, as its evidence file says. */
export interface CleanupEvidence {
  testId: string
  /** The test's title, which the run's results are named by. */
  title: string
  /** The test's spec file, absolute, as its result names it. Two tests can
   * share a title, never a file. Absent from evidence written before it
   * was kept. */
  file?: string
  /** The record's name as the test typed it, in full. The screen cuts it
   * for display (`TEST_CLEANUP_RECORD_MAX`). */
  record: string
  outcome: TestCleanupOutcome
  /** Only on "not confirmed". */
  reason?: TestCleanupReason
  /** A record of a test other tests need, whose cleanup waits until the
   * pass's tests are done and hasn't ended yet. Read as "not confirmed"
   * (didn't run), which it is once the pass is over; while the pass goes
   * the live card leaves it out (`passCleanupFromEvidence`). */
  waiting?: true
}

const OUTCOMES: ReadonlySet<string> = new Set(TEST_CLEANUP_OUTCOMES)
const REASONS: ReadonlySet<string> = new Set(TEST_CLEANUP_REASONS)

/** One noted record, read the one way: a name with no outcome is "not
 * confirmed" (didn't run), and an outcome or reason outside the fixed
 * lists reads as "not confirmed" (error), never as anything gentler. One
 * whose cleanup waits for the pass's tests is marked `waiting` too. */
function readRecord(raw: unknown): Omit<CleanupEvidence, 'testId' | 'title' | 'file'> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.record !== 'string' || !r.record.trim()) return undefined
  const record = r.record.trim().slice(0, TEST_CLEANUP_RECORD_KEEP_MAX)
  if (r.outcome === undefined) {
    return { record, outcome: 'not-confirmed', reason: 'did-not-run', ...(r.later === true ? { waiting: true as const } : {}) }
  }
  if (typeof r.outcome !== 'string' || !OUTCOMES.has(r.outcome)) return { record, outcome: 'not-confirmed', reason: 'error' }
  const outcome = r.outcome as TestCleanupOutcome
  if (outcome !== 'not-confirmed') return { record, outcome }
  return { record, outcome, reason: typeof r.reason === 'string' && REASONS.has(r.reason) ? (r.reason as TestCleanupReason) : 'error' }
}

/**
 * One evidence file, read the one way: every record the test noted, each
 * with how its cleanup ended (`readRecord`). No text beyond the names is
 * kept. A file that isn't JSON, or names no test, is no evidence. Never
 * throws.
 */
export function parseCleanupEvidence(text: string | undefined): CleanupEvidence[] {
  if (!text) return []
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const r = raw as Record<string, unknown>
  if (typeof r.testId !== 'string' || typeof r.title !== 'string' || !Array.isArray(r.records)) return []
  const { testId, title } = r
  const file = typeof r.file === 'string' && r.file ? r.file : undefined
  return r.records.flatMap(rec => {
    const read = readRecord(rec)
    return read ? [{ testId, title, ...(file ? { file } : {}), ...read }] : []
  })
}

/** How a test's cleanups ended taken together: "not confirmed" if any
 * was, else "cleaned up" if any was, else "already gone". */
export function combinedOutcome(outcomes: readonly TestCleanupOutcome[]): TestCleanupOutcome | undefined {
  if (outcomes.includes('not-confirmed')) return 'not-confirmed'
  if (outcomes.includes('cleaned-up')) return 'cleaned-up'
  return outcomes.includes('already-gone') ? 'already-gone' : undefined
}

/** One pass's cleanup of one test, from its evidence: how it ended, and
 * every record it couldn't confirm it removed. */
export function cleanupOfEvidence(
  evidence: readonly Pick<CleanupEvidence, 'record' | 'outcome' | 'reason'>[],
): { outcome?: TestCleanupOutcome; unconfirmed: ITestCleanupUnconfirmed[] } {
  const outcome = combinedOutcome(evidence.map(e => e.outcome))
  const unconfirmed = evidence.filter(e => e.outcome === 'not-confirmed').map(e => ({ record: e.record, reason: e.reason ?? 'error' }))
  return { ...(outcome ? { outcome } : {}), unconfirmed }
}

/** The cleanup one test's evidence says, as its result carries it while
 * it arrives: the streaming reporter forwards the test's evidence file as
 * the test ends. Undefined when the test wrote none. Whether the run
 * expected a cleanup isn't known here; the run's record adds it. A record
 * still waiting for the pass's tests is left out: its cleanup hasn't had
 * its turn yet. */
export function passCleanupFromEvidence(text: string | undefined): ITestCleanup | undefined {
  const evidence = parseCleanupEvidence(text).filter(e => !e.waiting)
  if (evidence.length === 0) return undefined
  const { outcome, unconfirmed } = cleanupOfEvidence(evidence)
  return { expected: false, ...(outcome ? { outcome } : {}), ...(unconfirmed.length > 0 ? { unconfirmed } : {}) }
}

/** Every record one pass left evidence of, each file read with
 * `parseCleanupEvidence`. Empty when the pass left none. Never throws. */
export function readPassCleanupEvidence(runDir: string, runId: string, passKey: string | null): CleanupEvidence[] {
  const dir = cleanupPassDir(runDir, runId, passKey)
  if (!dir) return []
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: CleanupEvidence[] = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || !TEST_ID.test(name.slice(0, -'.json'.length))) continue
    let text: string
    try {
      text = readFileUnder(runOutputDir(runDir), path.join(dir, name), PARSED_FILE_LIMIT_BYTES, 'utf8')
    } catch {
      continue
    }
    out.push(...parseCleanupEvidence(text))
  }
  return out
}
