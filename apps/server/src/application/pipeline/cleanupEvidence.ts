/**
 * The run's record of the cleanups its tests did, across every pass.
 *
 * A test that creates data removes it after itself, and leaves a small
 * evidence file saying how that went (`parseCleanupEvidence`). A run can
 * have several passes: the run step, each heal check, each data row. Each
 * runs the test again with new names, so each pass can leave its own
 * records behind. This keeps every pass's cleanup under its test, so a
 * later pass that cleans up never hides an earlier pass's leftover, and
 * puts the whole of it on the results the run shows and saves. A data row
 * is its own result on the page, so it keeps its own record.
 *
 * Whether a test was expected to clean up is fixed when the run starts,
 * from the tests it loaded, and saved with the results: an old run's
 * warning never changes when its tests are planned again. The same set is
 * the list the cleanup helper checks (`writeList`), so only those tests
 * clean up, and evidence from any other test is ignored.
 *
 * A test other tests need can't clean up right after itself: its data is
 * removed once the pass's tests are done (`testPlansCleanup` says
 * `'after-pass'`). When the pass ends, `finishPassCleanups` runs a short
 * cleanup step for those tests before it reads the pass's evidence, so
 * their outcomes are in it like any other test's.
 *
 * In `application/pipeline/` beside `resultDedup.ts`, which merges one
 * pass's results; nothing else keeps anything across passes.
 *
 * It is also the one place the two rules of a cleanup repair live: which
 * passed test needs one (`needsCleanupRepair`), and what the saved
 * script's `cleanupStatus` becomes after a run
 * (`RunCleanups.savedScriptCleanupStatus`).
 */
import type { RunUserLease } from '@server/infrastructure/playwright/testUser.js'
import { writeFileInFolder } from '@server/infrastructure/pathSafety.js'
import type { TestResult } from '@server/types/index.js'
import type { ScriptCleanupStatus } from '@server/db/models/TestScript.js'
import {
  testPlansCleanup,
  type ITestCleanup,
  type ITestCleanupUnconfirmed,
  type ITestCleanupWithoutResult,
  type TestCleanupOutcome,
} from '@server/db/models/testCleanup.js'
import { cleanupOfEvidence, readPassCleanupEvidence, writeCleanupList, type CleanupEvidence } from '@server/infrastructure/playwright/cleanupOutcome.js'
import {
  runPlaywright,
  cleanupConfigSource,
  BROWSER_TO_PROJECT_NAME,
  CLEANUP_CONFIG_FILE,
  type BrowserConfig,
} from '@server/infrastructure/playwright/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { testKeyOf } from './resultParser.js'
import type { TestRunRequest } from '@server/types/index.js'
import { removePrerequisiteCleanupSpecs, writePrerequisiteCleanupSpecs, type PrerequisiteCleanup } from './runArtifacts.js'
import { logRunLine, type RunLog } from './runLogLines.js'
import * as fs from 'fs'
import * as path from 'path'

/** One pass's cleanup of one test: how it ended, and every record it
 * couldn't confirm it removed. */
interface PassCleanup {
  outcome?: TestCleanupOutcome
  unconfirmed: ITestCleanupUnconfirmed[]
}

/** A test the run may ask the one rule about. */
type CleanupCandidate = Parameters<typeof testPlansCleanup>[0] & { _id: string; name: string }

/**
 * Whether a test's result calls for a cleanup repair: the test passed, the
 * run expected it to clean up, and its cleanup ended "not confirmed". A
 * failed test is healed as a failure, whatever its cleanup did, and a test
 * that confirmed its cleanup, or has none, needs nothing.
 */
export function needsCleanupRepair(result: Pick<TestResult, 'status' | 'cleanup'>): boolean {
  return result.status === 'passed' && !!result.cleanup?.expected && result.cleanup.outcome === 'not-confirmed'
}

/** A change to a saved script's `cleanupStatus`: set it to a value, or
 * `'unset'` to clear it. A caller with no change to make passes undefined,
 * which leaves the field as it is. */
export type CleanupStatusChange = ScriptCleanupStatus | 'unset'

/** The tests a run expects to clean up right after themselves, by name
 * (`testPlansCleanup` says `'after-test'`). `isRequired` says whether some
 * other test requires a test, from the run's chains. The tests whose data
 * is removed after the pass come from the chains themselves
 * (`RunChains.cleansUpAfterPass`). */
export function testsExpectingCleanup(
  testCases: ReadonlyArray<CleanupCandidate>,
  isRequired: (id: string) => boolean,
): Set<string> {
  return new Set(testCases.filter(tc => testPlansCleanup(tc, isRequired(tc._id)) === 'after-test').map(tc => tc.name))
}

/** The tests a run expects to clean up right after themselves, read when
 * its run step starts: the tests it loaded (a run that plans or resumes),
 * and the tests of the saved scripts it runs (a replay or a suite).
 * Whether another test requires one comes from the run's chains as they
 * stand now, so a test that gained a requirer since its script was written
 * keeps its data until the pass's tests are done. With no chains to go by,
 * `isRequired` says every test is required, and no test with a Provides
 * label cleans up. Best effort: a read that fails expects none of the
 * scripts' tests, says so, and returns `complete: false`, so no saved
 * script's cleanup status is cleared on its account (`RunCleanups`). */
export async function loadTestsExpectingCleanup(
  loaded: ReadonlyArray<CleanupCandidate>,
  scriptIds: Iterable<string>,
  isRequired: (id: string) => boolean,
  log: RunLog,
): Promise<{ titles: Set<string>; complete: boolean }> {
  const titles = testsExpectingCleanup(loaded, isRequired)
  const ids = [...scriptIds]
  if (ids.length === 0) return { titles, complete: true }
  try {
    const scripts = await testScriptRepo.findByIds(ids)
    const caseIds = [...new Set(scripts.map(s => s.testCaseId).filter((id): id is string => typeof id === 'string' && id.length > 0))]
    if (caseIds.length > 0) for (const name of testsExpectingCleanup(await testCaseRepo.findByIds(caseIds), isRequired)) titles.add(name)
  } catch (err) {
    log('debug', `Couldn't read which tests in this run clean up after themselves, so each test keeps the cleanup status it had`, String(err instanceof Error ? err.message : String(err)))
    return { titles, complete: false }
  }
  return { titles, complete: true }
}

export class RunCleanups {
  /** Each test's cleanup by pass, in the order the passes ran. */
  private readonly byTest = new Map<string, Map<string, PassCleanup>>()
  /** A data row's tagged result name, back to the test's own title. */
  private readonly titleOf = new Map<string, string>()
  /** How each pass's cleanup of each test ended, by pass, then by test
   * (`testKeyOf`: its spec file and title). A workflow bundle holds several
   * tests in one file, and two files can hold tests that share a title, so
   * a heal check and the saved script's status read the outcome here. */
  private readonly outcomeByTest = new Map<string, Map<string, TestCleanupOutcome>>()
  /** The pass whose outcome a test's row shows, when it isn't the latest:
   * a cleanup repair's row shows its run step's until the repair is saved
   * (`showOutcomeFrom`). */
  private readonly shownPass = new Map<string, string>()

  /** Every test the run expects to clean up, by name, whenever it does. */
  private readonly expected: ReadonlySet<string>

  /** `afterTest`: the tests that clean up right after themselves, by name
   * (`testsExpectingCleanup`). `afterPass`: the tests whose data is removed
   * once the pass's tests are done, in chain order
   * (`RunChains.cleansUpAfterPass`). `complete` is false when the list
   * couldn't be read in full: a test missing from it may still clean up,
   * so its saved status is left as it is rather than cleared. */
  constructor(
    private readonly afterTest: ReadonlySet<string>,
    readonly afterPass: ReadonlyArray<PrerequisiteCleanup> = [],
    private readonly complete = true,
  ) {
    this.expected = new Set([...afterTest, ...afterPass.map(t => t.name)])
  }

  /** How many of the run's tests clean up right after themselves, each of
   * which may add up to its cleanup time limit to a pass. The tests that
   * clean up after the pass add theirs to the cleanup step instead. */
  get expectedCount(): number {
    return this.afterTest.size
  }

  /** Hand the cleanup helper the run's list of the tests that may clean
   * up, right after themselves or after the pass: the sets this record
   * expects cleanups from, so the two can't disagree. When it can't be
   * written, no test removes anything, and a test that noted a create
   * reads as "not confirmed". */
  writeList(runDir: string, runId: string, log: RunLog): void {
    try {
      writeCleanupList(runDir, runId, { afterTest: this.afterTest, afterPass: this.afterPass.map(t => t.name) })
    } catch (err) {
      log('debug', `Couldn't write the cleanup list`, String(err instanceof Error ? err.message : String(err)))
      logRunLine(log, 'warn', { stage: 'run', result: 'error', said: ["couldn't tell this run's tests which of them clean up after themselves, so none will", 'data they make stays in the app'] })
    }
  }

  /** The tests whose data is removed after the pass that left a record
   * still waiting in `evidence`, in chain order: the ones the cleanup step
   * has to run. A record that already has an outcome isn't waiting. */
  waitingAfterPass(evidence: readonly CleanupEvidence[]): PrerequisiteCleanup[] {
    const waiting = new Set(evidence.filter(e => e.waiting).map(e => e.title))
    return this.afterPass.filter(t => waiting.has(t.name))
  }

  /** A result as it arrives in a pass. Keeps the cleanup it carries, from
   * the evidence the reporter forwarded, then puts the run's whole record
   * for the test on it. `title` is the test's own title when a data row's
   * pass tagged the result's name, so the row is still expected to clean
   * up when it left no evidence. */
  arrived<T extends TestResult>(passKey: string | null, result: T, title: string = result.name): T {
    if (title !== result.name) this.titleOf.set(result.name, title)
    const live = result.cleanup
    if (live?.outcome) {
      this.keep(result.name, passKey, { outcome: live.outcome, unconfirmed: live.unconfirmed ?? [] })
      if (result.file && this.expected.has(title)) this.keepTestOutcome(passKey, { file: result.file, testName: title }, live.outcome)
    }
    return this.stamp(result)
  }

  /**
   * Every record a pass left evidence of, read once it is over: the one
   * source, since a test killed mid-cleanup never reported. It replaces
   * what arrived for that pass, then the record goes on every result.
   * `nameOf` turns a test's title into its result's name, for a data
   * row's pass, which tags its results.
   *
   * Returns the evidence with no result to show it on: a test the pass
   * stopped before it reported.
   */
  passEnded(
    passKey: string | null,
    evidence: readonly CleanupEvidence[],
    results: TestResult[],
    nameOf: (title: string) => string = title => title,
  ): CleanupEvidence[] {
    const byName = new Map<string, CleanupEvidence[]>()
    for (const e of evidence) {
      const name = nameOf(e.title)
      if (name !== e.title) this.titleOf.set(name, e.title)
      byName.set(name, [...(byName.get(name) ?? []), e])
    }
    for (const [name, records] of byName) this.keep(name, passKey, cleanupOfEvidence(records))
    const byTestKey = new Map<string, CleanupEvidence[]>()
    for (const e of evidence) {
      if (!e.file || !this.expected.has(e.title)) continue
      const key = testKeyOf('', { file: e.file, testName: e.title })
      byTestKey.set(key, [...(byTestKey.get(key) ?? []), e])
    }
    for (const records of byTestKey.values()) {
      const outcome = cleanupOfEvidence(records).outcome
      if (outcome) this.keepTestOutcome(passKey, { file: records[0]!.file, testName: records[0]!.title }, outcome)
    }
    const named = new Set(results.map(r => r.name))
    for (let i = 0; i < results.length; i++) results[i] = this.stamp(results[i]!)
    return evidence.filter(e => this.expected.has(e.title) && !named.has(nameOf(e.title)))
  }

  /** The run's record of one test's cleanup, or undefined for a test it
   * didn't expect to clean up and that reported none. Records are told
   * apart by their full name. */
  cleanupOf(name: string): ITestCleanup | undefined {
    const expected = this.expected.has(this.titleOf.get(name) ?? name)
    const byPass = this.byTest.get(name)
    const passes = [...(byPass?.values() ?? [])]
    if (!expected && passes.length === 0) return undefined
    const shown = this.shownPass.get(name)
    const last = shown !== undefined && byPass?.has(shown) ? byPass.get(shown) : passes[passes.length - 1]
    const unconfirmed: ITestCleanupUnconfirmed[] = []
    for (const u of passes.flatMap(p => p.unconfirmed)) {
      if (!unconfirmed.some(k => k.record === u.record && k.reason === u.reason)) unconfirmed.push(u)
    }
    return {
      expected,
      ...(last?.outcome ? { outcome: last.outcome } : {}),
      ...(unconfirmed.length > 0 ? { unconfirmed } : {}),
    }
  }

  /** How one pass's cleanup of one test ended, by `testKeyOf`, or
   * undefined when that pass left no outcome for it: it noted nothing,
   * didn't run, or isn't a test the run expected to clean up. A heal check
   * reads its own pass here, so an earlier pass that confirmed never
   * stands in for it. */
  outcomeIn(testKey: string, passKey: string | null): TestCleanupOutcome | undefined {
    return this.outcomeByTest.get(passKey ?? '')?.get(testKey)
  }

  /** From now on, show `name`'s cleanup outcome on its row from `passKey`,
   * whatever later passes find, or, with no pass given, from its latest
   * pass so far. Its records still come from every pass. A cleanup
   * repair's row shows its run step's outcome, the pass its result is
   * from, and its check's once the repair is saved. */
  showOutcomeFrom(name: string, passKey?: string | null): void {
    const pass = passKey !== undefined ? passKey ?? '' : [...(this.byTest.get(name)?.keys() ?? [])].pop()
    if (pass !== undefined) this.shownPass.set(name, pass)
  }

  /**
   * What the saved script's `cleanupStatus` becomes after this run. It
   * describes the script as saved, so it comes from the run step's pass,
   * which ran that script, and not from a heal check, which may have run
   * code that was never saved. The one exception is a cleanup repair that
   * was saved (`repairSaved`): its check confirmed the new cleanup.
   *
   * "Not confirmed" sets `not-confirmed`; "cleaned up" or "already gone"
   * sets `confirmed`; a pass with no outcome leaves the field as it is
   * (undefined). A test the run didn't expect to clean up has no cleanup to
   * describe, so its field is cleared, unless the list of the tests that
   * clean up couldn't be read in full, when it is left as it is. The
   * outcome and the saves (`repairSaved`, `otherFixSaved`) are the
   * result's own test's, by its spec file and title.
   */
  savedScriptCleanupStatus(result: Pick<TestResult, 'name' | 'file'>, runStepPassKey: string | null, repairSaved: boolean, otherFixSaved = false): CleanupStatusChange | undefined {
    if (!this.expected.has(this.titleOf.get(result.name) ?? result.name)) return this.complete ? 'unset' : undefined
    if (repairSaved) return 'confirmed'
    // Another fix saved this run replaced the code the run step ran, and
    // saving it cleared the status: the next run sets it.
    if (otherFixSaved) return undefined
    const title = this.titleOf.get(result.name) ?? result.name
    const outcome = result.file ? this.outcomeIn(testKeyOf('', { file: result.file, testName: title }), runStepPassKey) : undefined
    if (outcome === 'not-confirmed') return 'not-confirmed'
    if (outcome === 'cleaned-up' || outcome === 'already-gone') return 'confirmed'
    return undefined
  }

  /** `result` with the run's record of its test's cleanup. */
  stamp<T extends TestResult>(result: T): T {
    const cleanup = this.cleanupOf(result.name)
    if (!cleanup) {
      if (!result.cleanup) return result
      const { cleanup: _dropped, ...rest } = result
      return rest as T
    }
    return { ...result, cleanup }
  }

  /** The tests that may have left a record but have no result in
   * `results` to show it on: each stopped before it reported. Counted and
   * named in the line under the run's numbers. */
  withoutResult(results: ReadonlyArray<Pick<TestResult, 'name'>>): ITestCleanupWithoutResult[] {
    const named = new Set(results.map(r => r.name))
    const out: ITestCleanupWithoutResult[] = []
    for (const name of this.byTest.keys()) {
      if (named.has(name)) continue
      const records = [...new Set((this.cleanupOf(name)?.unconfirmed ?? []).map(u => u.record))]
      if (records.length > 0) out.push({ test: name, records })
    }
    return out
  }

  private keepTestOutcome(passKey: string | null, test: { file?: string; testName: string }, outcome: TestCleanupOutcome): void {
    const pass = this.outcomeByTest.get(passKey ?? '') ?? new Map<string, TestCleanupOutcome>()
    pass.set(testKeyOf('', test), outcome)
    this.outcomeByTest.set(passKey ?? '', pass)
  }

  private keep(name: string, passKey: string | null, cleanup: PassCleanup): void {
    // A test the run didn't list never cleans up, so whatever it left
    // says nothing about this run's cleanups.
    if (!this.expected.has(this.titleOf.get(name) ?? name)) return
    const passes = this.byTest.get(name) ?? new Map<string, PassCleanup>()
    passes.set(passKey ?? '', cleanup)
    this.byTest.set(name, passes)
  }
}

/** What the cleanup step after a pass runs with: the run's settings, the
 * pass's own config file and environment, so it reads the pass's evidence
 * folder and the pass's values, and signs in with the pass's sessions. */
export interface PassSettings {
  /** The run's own system user, which the cleanup copies run as. */
  runUser: RunUserLease
  request: TestRunRequest
  browserConfig: BrowserConfig
  configFile: string
  env: Record<string, string>
  /** The stage the pass is in, for its lines: the run step by default. */
  stage?: 'run' | 'repair'
}

/**
 * The cleanup step after a pass, for the tests other tests need: when one
 * of them left a record still waiting, write a cleanup copy of its script
 * (`writePrerequisiteCleanupSpecs`) and run the copies with the pass's own
 * settings, in a config of their own (`cleanupConfigSource`) with none of
 * the run's reporters, so they never show as results. Each copy's cleanup
 * writes its outcomes into the test's evidence, which the pass is read
 * from next. Never throws: a step that fails leaves the records waiting,
 * which read as "not confirmed" (didn't run).
 */
export async function runAfterPassCleanups(
  cleanups: RunCleanups,
  runDir: string,
  runId: string,
  passKey: string | null,
  pass: PassSettings,
  log: RunLog,
): Promise<void> {
  const stage = pass.stage ?? 'run'
  const evidence = readPassCleanupEvidence(runDir, runId, passKey)
  const tests = cleanups.waitingAfterPass(evidence)
  if (tests.length === 0) return
  // Each record a copy removes gets its own cleanup time, so the step's
  // time limit counts the waiting records, not the copies.
  const names = new Set(tests.map(t => t.name))
  const records = evidence.filter(e => e.waiting && names.has(e.title)).length
  try {
    const copies = writePrerequisiteCleanupSpecs(runDir, tests, log, stage)
    if (copies.length === 0) return
    writeFileInFolder(runDir, CLEANUP_CONFIG_FILE, cleanupConfigSource(pass.configFile, BROWSER_TO_PROJECT_NAME[pass.browserConfig.type], copies))
    const ran = await runPlaywright({
      runDir,
      runUser: pass.runUser,
      // No pause between the copies: they are not the app's tests.
      request: { ...pass.request, interTestDelayMs: 0 },
      browserConfig: pass.browserConfig,
      totalTests: copies.length,
      runId,
      configFile: CLEANUP_CONFIG_FILE,
      extraEnv: pass.env,
      cleanupTests: records,
      onTestComplete: () => {},
    })
    if (ran.spawnError || (ran.exitCode !== 0 && ran.exitCode !== 1)) {
      logRunLine(log, 'warn', { stage, result: 'error', said: ["the step that removes what this run's prerequisite tests made didn't finish, so OttoTester can't confirm it removed it", "if it's still in the app, delete it by hand"] })
    }
  } catch (err) {
    log('debug', `Couldn't remove what this run's prerequisite tests made`, String(err instanceof Error ? err.message : String(err)))
    logRunLine(log, 'warn', { stage, result: 'error', said: ["couldn't remove what this run's prerequisite tests made", "if it's still in the app, delete it by hand"] })
  } finally {
    try {
      removePrerequisiteCleanupSpecs(runDir)
    } catch {
      // Left in place, a copy is still never run as a test.
    }
  }
}

/** Read one pass's evidence into the run's record, put the record on the
 * pass's results, and say which test left evidence but no result. First
 * runs the cleanup step for the tests other tests need
 * (`runAfterPassCleanups`), so their outcomes are in the evidence read. */
export async function finishPassCleanups(
  cleanups: RunCleanups | undefined,
  results: TestResult[],
  runDir: string,
  runId: string,
  passKey: string | null,
  pass: PassSettings,
  log: RunLog,
  nameOf?: (title: string) => string,
): Promise<void> {
  if (!cleanups) return
  await runAfterPassCleanups(cleanups, runDir, runId, passKey, pass, log)
  const orphans = cleanups.passEnded(passKey, readPassCleanupEvidence(runDir, runId, passKey), results, nameOf)
  for (const e of orphans) {
    if (e.outcome !== 'not-confirmed') continue
    logRunLine(log, 'warn', { stage: pass.stage ?? 'run', result: 'not-seen', test: e.title, said: [`it stopped before OttoTester could confirm it removed ${e.record}`, "if it's still in the app, delete it by hand"] })
  }
}
