/**
 * Run artifacts module — file ops on a run directory: setting a run folder
 * up for Playwright, linting generated scripts and post-processing results.
 * Worktree creation moved to infrastructure/git/appRepo.ts.
 *
 * Setting a run folder up means its helper files, its setup steps and its
 * tests' scripts (`writeScriptsToDisk`), the prerequisite tests those need
 * (ADR 0041): their saved scripts, a failing stand-in for each one with
 * none, and the config, whose projects keep chains in order and sign in
 * only for the tests that need it (`writeRunStepConfig`). The rules about a
 * single spec file stay in `domain/testScripts/scriptWriter.ts`, which this
 * calls.
 */
import { PARSED_FILE_LIMIT_BYTES, readFileUnder, removeUnder, writeFileInFolder } from '@server/infrastructure/pathSafety.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import * as fs from 'fs'
import * as path from 'path'
import ts from 'typescript'
import { parseCode } from '@server/infrastructure/playwright/importGraph.js'
import { lintRunScripts, type LintRunResult } from '@server/application/scriptProcessing/index.js'
import { postProcess, type PostProcessResult } from './postProcessor.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import type { ITestScript } from '@server/domain/testScripts/scriptRepository.js'
import { specFileFor, specPathIn, specTestCaseIds, writeSpecFiles, writeSpecIn, readSpecAt, bundleSkipRestWorkflow } from '@server/domain/testScripts/scriptWriter.js'
import { generatePlaywrightConfig, resolveSlowMotionMs, mapCaptureSettings, STREAMING_REPORTER_CODE, resultsReporterSource, RESULTS_REPORTER_FILE, CLEANUP_COPY_PREFIX } from '@server/infrastructure/playwright/index.js'
import { testCaseRepo, prerequisiteDeletedReason } from '@server/domain/testCases/index.js'
// The pure chain helpers and predicates come from their own modules, not
// the module index, so a test that stands in for the repository keeps them.
import { buildRunGroups, signInsBefore, walkChain, chainOf, readChainRows, deletedPrerequisitesIn, unreadLinksIn, type RunGroup, type RunGroupRow, type RunGroups, type SignInStepRow } from '@server/domain/testCases/stateFixtureGraph.js'
import { isPrerequisiteTest, providesState } from '@server/domain/testCases/caseRepository.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { requiredTestIds, testPlansCleanup } from '@server/db/models/testCleanup.js'
import { isReservedSpecFile, SEED_SPEC_PATH } from '@server/db/models/reservedSpecFile.js'
import type { IOwnCopy } from '@server/db/models/plannedDataField.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { normalizeRole } from '@server/db/normalizeRole.js'
import { callRanges, cleanupHookRange, nextPrev, skipNonCode, skipString, testBodyRanges } from '@server/application/scriptProcessing/specScanner.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { getFixturePlans, materializeFixtureSpecs, setupStepFile } from '@server/application/fixtures/service.js'
import { SHARED_SET_HELPER_SOURCE, FIXTURE_OUTPUT_HELPER_SOURCE, NUMBER_HELPER_SOURCE, SORT_HELPER_SOURCE, CLEANUP_HELPER_SOURCE, DOWNLOAD_HELPER_SOURCE, MAIL_HELPER_SOURCE, APP_URL_HELPER_SOURCE, getStorageStatePath } from '@server/application/fixtures/runtime.js'
import { runAppAddress } from '@server/domain/testCases/appAddress.js'
import { computeImportPath, ensureHelperImports } from '@server/application/scriptProcessing/ensureHelperImports.js'
import { generateDefaultSeed } from '@server/application/scriptProcessing/seedGenerator.js'
import type { TestRunRequest } from '@server/types/index.js'
import type { BrowserConfig } from '@server/infrastructure/playwright/index.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import { ACTION_TIMEOUT_FLOOR_MS, DEFAULT_PLAYWRIGHT_TIMEOUT_MS, FIXTURE_TIMEOUT_FLOOR_MS } from '@server/domain/runTemplates/timeoutDefaults.js'
import { cleanupNotRemovedParts, logRunLine, type RunLog } from './runLogLines.js'

/**
 * Lint the test scripts in a run directory. Returns fix counts and the
 * list of modified file paths so the caller can persist fixes back to
 * the DB (otherwise each replay re-patches the same bugs on disk).
 */
export function lintScripts(runDir: string): LintRunResult {
  return lintRunScripts(runDir)
}

/**
 * Post-process Playwright results.json into TestResults.
 */
export function processResults(runDir: string, runId: string): PostProcessResult {
  return postProcess(runDir, runId)
}

export interface SuiteModeResult {
  scriptCount: number
  scriptIdByName: Map<string, string>
  /** Each written script's id by its results' key (`resultKeyOf`): what
   * the run's manifest and the health write go by, so two tests with one
   * title never share a result. */
  scriptIdByKey: Map<string, string>
  /** The tests and setup steps written for their own sake: the scripts
   * given, without the prerequisites added for them or the tests left out. */
  testCaseIds: string[]
  /** Tests left out because a prerequisite they need can't be read. The
   * caller says so in the run log (`unreadPrerequisiteMessage`). */
  unreadPrerequisiteCutOffs?: number
}

/**
 * Each script's id by the key its results will carry: the spec file it is
 * written to (its test's declared file, else one made from its name, the
 * same `specFileFor` the writer uses) and its title. Works the files out
 * without writing them, so it pairs with any write of the same scripts.
 */
export function scriptIdByResultKey(
  scripts: readonly Pick<ITestScript, '_id' | 'name' | 'testCaseId'>[],
  fileByTestCaseId: ReadonlyMap<string, string>,
): Map<string, string> {
  const byKey = new Map<string, string>()
  for (const s of scripts) {
    const file = specFileFor(s.name, fileByTestCaseId.get(s.testCaseId)).replace(/\\/g, '/')
    byKey.set(resultKeyOf(file, s.name), String(s._id))
  }
  return byKey
}

/** The scripts this run just wrote, keyed as the results reporter looks a
 * result up (`resultKeyOf`). A Create Tests run adds these to the run's
 * results manifest: without them the manifest is empty, the reporter finds
 * no script for any result, and no per-test result is saved. A test that
 * couldn't be written has no saved script, so it gets no entry. */
export async function writtenScriptIdsByKey(
  runId: string,
  writtenTestCaseIds: readonly string[],
  /** Each written test's spec file, as generation saved it
   * (`GeneratorPhaseResult.writtenFileByTestCaseId`). */
  writtenFileByTestCaseId: Readonly<Record<string, string>>,
  findScripts: (runId: string, ids: string[]) => Promise<Pick<ITestScript, '_id' | 'name' | 'testCaseId'>[]> = testScriptRepo.findGeneratedScriptsByRunForCases,
): Promise<Map<string, string>> {
  if (writtenTestCaseIds.length === 0) return new Map()
  const scripts = await findScripts(runId, [...writtenTestCaseIds])
  return scriptIdByResultKey(scripts, new Map(Object.entries(writtenFileByTestCaseId)))
}

/** Write the run's results manifest, `{ [resultKey]: testScriptId }`, and
 * return its path. The results reporter reads it in the Playwright process
 * (`OTTOTESTER_MANIFEST_PATH`) to tie each result to its saved script. */
export function writeResultsManifest(runDir: string, scriptIdByKey: ReadonlyMap<string, string>): string {
  writeFileInFolder(runDir, RESULTS_MANIFEST_FILE, JSON.stringify(Object.fromEntries(scriptIdByKey), null, 2))
  return path.join(runDir, RESULTS_MANIFEST_FILE)
}

/** The results manifest's file name in the run folder. */
export const RESULTS_MANIFEST_FILE = '_ottotester-manifest.json'

/** A suite run that can't start as it is set up. Its message is plain and
 * says what to change, so the run page shows it. */
export class SuiteNotRunnableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SuiteNotRunnableError'
  }
}

/** Why a "skip the rest" suite can't run with prerequisite tests, in the
 * tester's words. One message for both places that check. */
function skipRestWithPrerequisitesMessage(suiteName: string): string {
  return `The suite "${suiteName}" skips the rest of its tests after a failure, and it includes tests that make or need data ` +
    'for other tests (prerequisite tests). The two cannot be combined yet. Change the suite to keep going after a failure, ' +
    'or run those tests outside this suite.'
}

/**
 * Why this suite's run can't start, or null when it can. The same check
 * `writeScriptsToDisk` makes before writing any test file, made early:
 * the run builder calls it, so every start path refuses the run before
 * it is saved or reported as started. A "skip the rest" suite runs as one
 * bundle, and prerequisite tests need files of their own, so the two
 * can't be combined. Reads the same scripts the writer will be given.
 */
export async function skipRestSuiteProblem(
  suite: { name: string; isWorkflow?: boolean; onMemberFailure?: string },
  testCaseIds: string[],
): Promise<string | null> {
  if (suite.isWorkflow !== true || suite.onMemberFailure !== 'skip-rest' || testCaseIds.length === 0) return null
  const { hasChains } = await withPrerequisiteScripts(await testScriptRepo.findByTestCaseIds(testCaseIds))
  return hasChains ? skipRestWithPrerequisitesMessage(suite.name) : null
}

/**
 * The scripts to run, with the scripts of every prerequisite test they
 * need added, links of links included (ADR 0041). A replay or suite run
 * that selects only "Terminate an employee" still has to run "Create an
 * employee" and "Make the employee active" first, and the run's chain
 * groups can only order specs that are on disk. Setup steps are not added
 * here: every setup step of the variant is written with the sign-in steps.
 *
 * Leaves out a selected test that a deleted prerequisite test cuts off
 * (`deletedPrerequisitesIn`), with the prerequisites only it needed: that
 * test is blocked with the reason, and every path that writes saved
 * scripts for a run comes through here, so none of them starts it. A test
 * whose chain links to a prerequisite that can't be read (gone, or in
 * another workspace) is left out the same way, and counted in
 * `unreadPrerequisiteCutOffs` for the run log.
 *
 * Also says whether any selected test, or anything it links to, provides
 * or requires a label, for the skip-rest check below.
 */
export async function withPrerequisiteScripts(
  scripts: ITestScript[],
): Promise<{
  scripts: ITestScript[]
  missing: Array<{ name: string; file: string }>
  hasChains: boolean
  unreadPrerequisiteCutOffs: number
}> {
  const selected = scripts.map(s => s.testCaseId).filter((id): id is string => !!id)
  const { scripts: extra, missing, hasChains, cutOff, unreadPrerequisiteCutOffs } = await findPrerequisiteScripts(selected)
  const kept = cutOff.size > 0 ? scripts.filter(s => !s.testCaseId || !cutOff.has(s.testCaseId)) : scripts
  return { scripts: extra.length > 0 ? [...kept, ...extra] : kept, missing, hasChains, unreadPrerequisiteCutOffs }
}

/** The tests among `tests` whose chain links to a prerequisite that can't
 * be read: gone without a note, or another workspace's (`loadChainRows`).
 * Every path that picks tests before writing them leaves these out, as it
 * leaves out a test a deleted prerequisite cuts off: Resume's pick (its
 * retries included) and the test writer, beside `writeScriptsToDisk`'s own
 * cut. Each logs the count with `unreadPrerequisiteMessage`. */
export async function findUnreadPrerequisiteCutOffs<T extends { _id: string }>(
  tests: readonly T[],
): Promise<Array<{ testCaseId: string }>> {
  if (tests.length === 0) return []
  const byId = await loadChainRows(tests.map(t => t._id))
  return tests.filter(t => unreadLinksIn(t._id, byId).length > 0).map(t => ({ testCaseId: t._id }))
}

/** The run log's line for tests left out because a prerequisite they need
 * can't be read. It names no test: the prerequisite may be another
 * workspace's. */
export function unreadPrerequisiteMessage(count: number): string {
  return count === 1
    ? "1 test was left out: a prerequisite test it needs couldn't be found. Open the test and choose its prerequisites again."
    : `${count} tests were left out: a prerequisite test they need couldn't be found. Open each test and choose its prerequisites again.`
}

/** A row as the chain walk loads it. */
export type ChainRow = {
  _id: string
  name: string
  type?: string
  stateId?: string
  file?: string
  variantId?: string
  role?: string
  loginId?: string
  dependencies?: string[]
  ownCopies?: IOwnCopy[]
  deletedPrerequisites?: Array<{ stateId: string; name: string }>
}

/** `testCaseIds` and every row their links reach, links of links
 * included, by id. The one place the run folder's chain walk reads the
 * database; `findPrerequisiteScripts`, `loadChainLinks` and the healer's
 * prerequisite check all use it. */
export async function loadChainRows(testCaseIds: readonly string[]): Promise<Map<string, ChainRow>> {
  // The chain stays in the workspace of the tests it starts from. Links are
  // ids, read by id alone, and before the edit route checked them a test
  // could link to another workspace's; its script would then be copied in
  // and run here. Rows from elsewhere are left unread, which leaves out the
  // tests that need them (`unreadLinksIn`). The first read is the starting
  // tests themselves.
  let workspaces: Set<string> | null = null
  return readChainRows<ChainRow>(testCaseIds, async ids => {
    const rows = await testCaseRepo.findByIds(ids)
    if (workspaces === null) workspaces = new Set(rows.map(r => r.workspaceId))
    const own = workspaces
    return rows.filter(r => own.has(r.workspaceId))
  })
}

/**
 * The tests among `tests` that can't run because a prerequisite test they
 * need, directly or through another test, was deleted (ADR 0041): a test
 * whose chain, itself included, still holds a deleted-prerequisite note.
 * Each comes with the plain reason naming the deleted test. The generator
 * checks it before writing tests; a run's saved scripts get the same rule
 * in `withPrerequisiteScripts`. Reads notes, not block status: a test
 * already blocked for another reason is left out too.
 */
export async function findDeletedPrerequisiteBlocks(
  variantId: string,
  tests: ReadonlyArray<{ _id: string; name: string }>,
): Promise<Array<{ testCaseId: string; testCaseName: string; reason: string }>> {
  if (tests.length === 0) return []
  const notesById = await testCaseRepo.findDeletedPrerequisitesFor(variantId, tests.map(t => t._id))
  return tests.flatMap(test => {
    const notes = notesById.get(test._id)
    return notes ? [{ testCaseId: test._id, testCaseName: test.name, reason: prerequisiteDeletedReason(notes) }] : []
  })
}


/** The links of `testCaseIds` and of every row they reach, by id. For a
 * sort or a count over a list whose chains pass through rows outside it,
 * such as a saved "Make the employee active" between two tests being
 * written. */
export async function loadChainLinks(testCaseIds: readonly string[]): Promise<Map<string, string[]>> {
  const byId = await loadChainRows(testCaseIds)
  return new Map([...byId].map(([id, row]) => [id, row.dependencies ?? []]))
}

/**
 * The saved scripts of every prerequisite test that `testCaseIds` need,
 * links of links included, leaving out the tests in `testCaseIds`
 * themselves, with the file each one's test declares. Also the needed
 * prerequisite tests outside `testCaseIds` that have no saved script, such
 * as one blocked before it was ever written, and whether anything walked
 * provides or requires a label. The one walk behind
 * `withPrerequisiteScripts` and `writePrerequisiteScripts`.
 *
 * `missingUpstream` gives, for each test in `testCaseIds`, the prerequisite
 * tests anywhere up its chain with no saved script, those in `testCaseIds`
 * included. The generator checks it, since a test's own links can all be
 * ready while one further up is not: a saved "Make the employee active"
 * does not help "Terminate an employee" when "Create an employee" has no
 * script.
 */
async function findPrerequisiteScripts(testCaseIds: readonly string[]): Promise<{
  scripts: ITestScript[]
  missing: Array<{ name: string; file: string }>
  missingUpstream: Map<string, Array<{ _id: string; name: string }>>
  fileByTestCaseId: Map<string, string>
  hasChains: boolean
  cutOff: Set<string>
  /** How many of `cutOff` are there because a prerequisite up their chain
   * can't be read, rather than for a deleted one. */
  unreadPrerequisiteCutOffs: number
}> {
  const byId = await loadChainRows(testCaseIds)
  // A test a deleted prerequisite test cuts off is left out, and so are
  // the prerequisites only it needed.
  const cutOff = new Set(testCaseIds.filter(id => deletedPrerequisitesIn(id, byId).length > 0))
  // So is a test whose chain links to a prerequisite that can't be read:
  // gone without a note, or another workspace's. Running it anyway would
  // run it without its setup.
  let unreadPrerequisiteCutOffs = 0
  for (const id of testCaseIds) {
    if (cutOff.has(id) || unreadLinksIn(id, byId).length === 0) continue
    cutOff.add(id)
    unreadPrerequisiteCutOffs++
  }
  const selected = new Set(testCaseIds.filter(id => !cutOff.has(id)))
  const hasChains = [...byId.values()].some(row => providesState(row))
  // Each selected test's chain: the prerequisite tests reachable through
  // its links, not counting itself.
  const chains = new Map([...selected].map(id => [id, chainOf(id, byId, isPrerequisiteTest)]))
  const inChains = [...new Set([...chains.values()].flat())]
  const allScripts = inChains.length > 0 ? await testScriptRepo.findByTestCaseIds(inChains) : []
  const scripted = new Set(allScripts.map(s => s.testCaseId))

  const outside = inChains.filter(id => !selected.has(id))
  const fileByTestCaseId = new Map<string, string>()
  for (const id of outside) {
    const file = byId.get(id)?.file
    if (file) fileByTestCaseId.set(id, file)
  }
  const missing = outside
    .filter(id => !scripted.has(id))
    .map(id => ({ name: byId.get(id)!.name, file: specFileFor(byId.get(id)!.name, byId.get(id)!.file) }))
  const missingUpstream = new Map<string, Array<{ _id: string; name: string }>>()
  for (const [id, chain] of chains) {
    const notScripted = chain.filter(dep => !scripted.has(dep)).map(dep => ({ _id: dep, name: byId.get(dep)!.name }))
    if (notScripted.length > 0) missingUpstream.set(id, notScripted)
  }
  const outsideIds = new Set(outside)
  return {
    scripts: allScripts.filter(s => outsideIds.has(s.testCaseId)),
    missing,
    missingUpstream,
    fileByTestCaseId,
    hasChains,
    cutOff,
    unreadPrerequisiteCutOffs,
  }
}

/** The first line of every stand-in spec, so the heal step can tell a
 * stand-in from a real script and leave it alone: a passing "fix" of one
 * would be saved as the prerequisite's script without ever being seen
 * working. */
export const STAND_IN_MARKER = '// OttoTester stand-in: this prerequisite test has no saved script.'

/** Whether the spec at `specPath` starts with `marker`: how the run folder
 * tells a spec OttoTester wrote for itself (a stand-in, a setup seed) from
 * a real script. False when the file can't be read. */
function specStartsWith(specPath: string, marker: string): boolean {
  try {
    return fs.readFileSync(specPath, 'utf-8').startsWith(marker)
  } catch {
    return false
  }
}

/** Whether a spec on disk is a stand-in (`STAND_IN_MARKER`). */
export function isPrerequisiteStandIn(specPath: string): boolean {
  return specStartsWith(specPath, STAND_IN_MARKER)
}

/** What a stand-in for a prerequisite test with no saved script says when
 * it fails, which is also the reason the run shows for it. */
export const MISSING_PREREQUISITE_MESSAGE =
  'This prerequisite test has no saved script yet, so the tests that require it can\'t run. Resume Tests writes it.'

/**
 * Put a stand-in spec, at each missing prerequisite test's own file, that
 * fails with `MISSING_PREREQUISITE_MESSAGE`. Without it, the test's run
 * group would be an empty project, which Playwright passes, and the tests
 * that need it would run without their data. With it, the prerequisite
 * fails with a plain reason and Playwright skips only the tests that need
 * it, the same way as when a written prerequisite test fails.
 */
export function writeMissingPrerequisiteStandIns(missing: ReadonlyArray<{ name: string; file: string }>, runDir: string): void {
  for (const m of missing) {
    writeSpecIn(runDir, m.file, m.name, [
      STAND_IN_MARKER,
      "import { test } from '@playwright/test'",
      '',
      `test(${JSON.stringify(m.name)}, () => {`,
      `  throw new Error(${JSON.stringify(MISSING_PREREQUISITE_MESSAGE)})`,
      '})',
      '',
    ].join('\n'))
  }
}

/**
 * Write into a run folder the saved scripts of the prerequisite tests that
 * `testCaseIds` need and that are not among them, each at its test's
 * declared file, so the run's chain groups find them (ADR 0041). For a run
 * that writes or retries tests: a passing prerequisite test is not written
 * again, so without this its script is not in the folder, the tests that
 * need it are blocked before they are written, and a retried test runs
 * without it. Returns each written script's id by its test name.
 *
 * `standIns` (on unless turned off) also puts a failing stand-in for each
 * needed prerequisite test with no saved script, for a run that executes
 * tests. The generator turns it off: its setup check blocks a test whose
 * prerequisite has no script, which a stand-in on disk would hide. It
 * reads `missingUpstream` for that, the prerequisites anywhere up each
 * test's chain with no saved script.
 */
export async function writePrerequisiteScripts(
  testCaseIds: readonly string[],
  runDir: string,
  opts: { standIns?: boolean } = {},
): Promise<{ written: Map<string, string>; writtenByKey: Map<string, string>; missingUpstream: Map<string, Array<{ _id: string; name: string }>> }> {
  const { scripts, missing, missingUpstream, fileByTestCaseId } = await findPrerequisiteScripts(testCaseIds)
  if (opts.standIns !== false) writeMissingPrerequisiteStandIns(missing, runDir)
  const written = scripts.length > 0 ? await writeSpecFiles(scripts, runDir, fileByTestCaseId) : new Map<string, string>()
  return { written, writtenByKey: scriptIdByResultKey(scripts, fileByTestCaseId), missingUpstream }
}

/** A variant's chains as a run's config writes them for exploring, with
 * each chain test's name by its spec file, from one read
 * (`readRunChains`). */
export interface RunChains extends RunGroups {
  namesByFile: Map<string, string>
  /** The tests some other test on the variant requires, by id, which keep
   * their data until the pass's tests are done (`testPlansCleanup`). */
  required: ReadonlySet<string>
  /** The tests whose data is removed once the pass's tests are done
   * (`testPlansCleanup` says `'after-pass'`), by name and spec file, in
   * chain order. From the chains, so a prerequisite the run pulls in for a
   * test it runs is among them, though the run never loaded it. */
  cleansUpAfterPass: ReadonlyArray<PrerequisiteCleanup>
}

/** A test whose data is removed after the pass, as the cleanup step needs
 * it: its name, which its evidence is filed under, and its spec file. */
export interface PrerequisiteCleanup {
  name: string
  file: string
}

/** Where a row's spec goes in a run folder: a setup step's own place
 * (`setupStepFile`), else the test's (`specFileFor`). */
function rowSpecFile(row: { type?: string; name: string; role?: string; file?: string }): string {
  return row.type === 'fixture' ? setupStepFile(row) : specFileFor(row.name, row.file)
}

/**
 * The run groups that keep a variant's chains in order (ADR 0041): every
 * test or setup step with a Provides label, and every test that links to
 * one, grouped by `buildRunGroups`, with the sign-in steps those need. What
 * the config holds while tests are planned and written: a test with no
 * Requires is explored signed out, so nothing else signs in. The run step's
 * config comes from the run folder instead (`readRunStepProjects`).
 *
 * A row's spec file is the one it is written to (`rowSpecFile`). Each chain
 * test's name by its spec file comes from the same read, for a caller that
 * names the test behind a failed file.
 *
 * A row needs the sign-in step for its role and those it links to. A row
 * that provides a label also needs the ones whose saved session its script
 * opens: its script runs in the setup of every test that requires it. The
 * script in `runDir` counts when it is there, else the saved one. Without
 * `runDir` no sign-in is worked out, for a caller that wants the chains
 * alone.
 *
 * A loop among the labels, which the plan check refuses, logs the reason
 * and gives groups with no chain order, rather than a config Playwright
 * rejects.
 *
 * Own copies (ADR 0041) are expanded only for the tests in this run
 * (`runTestCaseIds`): a saved test that asks for its own copy but isn't
 * run makes no extra runs of its chain. Left out, no test gets a copy.
 */
export async function readRunChains(
  variantId: string,
  log?: RunLog,
  runTestCaseIds: readonly string[] = [],
  runDir?: string,
): Promise<RunChains> {
  const { providers, dependents } = await testCaseRepo.findProvidersWithDependents(variantId)
  if (providers.length === 0) return { groups: [], signIns: [], namesByFile: new Map(), required: new Set(), cleansUpAfterPass: [] }
  const inRun = new Set(runTestCaseIds)
  const steps = runDir === undefined ? [] : (await getFixturePlans(variantId)).filter(isSignInSetup)
  const files = new Map([...providers, ...dependents].map(r => [r._id, rowSpecFile(r)]))
  const sources = runDir === undefined
    ? new Map<string, string>()
    : await readScripts(runDir, [...providers.map(p => ({ _id: p._id, file: files.get(p._id)! })), ...steps.map(s => ({ _id: s._id, file: setupStepFile(s) }))])
  const signInSteps = signInStepRows(steps, sources)
  // A sign-in step that links to a provider is a step here, never a test.
  const rows = [...providers, ...dependents.filter(r => !isSignInSetup(r))].map(r => ({
    ...r,
    file: files.get(r._id)!,
    ownCopies: 'ownCopies' in r && inRun.has(r._id) ? r.ownCopies : undefined,
    ...signInsOf(r, sessionsOf(sources, r._id), signInSteps),
  }))
  const { groups, signIns, problem } = buildRunGroups(rows, signInSteps)
  if (problem && log) logRunLine(log, 'warn', { stage: 'setup', result: 'failed', said: [problem.trim().replace(/\.$/, '')] })
  const required = requiredTestIds(rows)
  // The shared Provides groups come in chain order, one test each.
  const byId = new Map(providers.map(p => [p._id, p]))
  const cleansUpAfterPass = groups
    .filter(g => g.stateId && !g.copy)
    .flatMap(g => g.testCaseIds.map(id => byId.get(id)).filter((p): p is (typeof providers)[number] => !!p))
    .filter(p => testPlansCleanup(p, required.has(p._id)) === 'after-pass')
    .map(p => ({ name: p.name, file: files.get(p._id)! }))
  return { groups, signIns, namesByFile: new Map(rows.map(r => [r.file, r.name])), required, cleansUpAfterPass }
}

/** Whether a setup step signs in for the tests that need it, rather than
 * making data other tests require. An older one may have no role: it runs
 * for the tests that link to it or open the session it saves. */
export function isSignInSetup(step: { type?: string; stateId?: string }): boolean {
  return step.type === 'fixture' && !providesState(step)
}

/** A sign-in step as the run folder reads it: where its spec goes, its
 * saved login, and the session files its script names. */
interface SignInSetup extends SignInStepRow {
  loginId?: string
  sessions: string[]
}

/** The sign-in steps whose saved session a script opens, by id: `byRole`
 * from the session's name (`.auth/<role>.json`, the contract every step
 * follows), `byName` for any other file a step's script also names, such as
 * an older step's with no role. `unknown` when some session it opens can't
 * be matched to a step either way, or isn't plain text. */
function stepsForSessions(
  sessions: { files: readonly string[]; unreadable: boolean },
  steps: ReadonlyArray<{ _id: string; role?: string; sessions: readonly string[] }>,
): { byRole: string[]; byName: string[]; unknown: boolean } {
  const byRole = new Set<string>()
  const byName = new Set<string>()
  let unknown = sessions.unreadable
  for (const file of sessions.files) {
    const ofRole = steps.filter(s => savesSession(s, file))
    const naming = ofRole.length > 0 ? [] : steps.filter(s => s.sessions.includes(file))
    for (const s of ofRole) byRole.add(s._id)
    for (const s of naming) byName.add(s._id)
    if (ofRole.length === 0 && naming.length === 0) unknown = true
  }
  return { byRole: [...byRole], byName: [...byName], unknown }
}

/**
 * The variant's sign-in steps with the other sign-in steps each needs
 * first: one it links to, or one whose session its script opens. By the
 * same match as a test's, with two differences. A file it saves itself
 * needs no step, and neither does one no other step saves or names: its own
 * session, opened again to keep one that is still good. And a step found
 * only by a file's name, or not at all, is one it may need: two steps can
 * each name the other's file, and neither can wait for both.
 */
function signInStepRows(steps: readonly TestCaseRow[], sources: ReadonlyMap<string, string>): SignInSetup[] {
  const read = steps.map(s => ({ step: s, sessions: sessionsOf(sources, s._id) ?? { files: [], saved: [], unreadable: false } }))
  const all = read.map(({ step, sessions }) => ({
    _id: step._id,
    name: step.name,
    ...(step.role ? { role: step.role } : {}),
    ...(step.loginId ? { loginId: step.loginId } : {}),
    file: setupStepFile(step),
    dependencies: step.dependencies ?? [],
    sessions: sessions.files,
  }))
  return all.map((s, i) => {
    const others = all.filter(o => o._id !== s._id)
    const { files, saved, unreadable } = read[i]!.sessions
    const opened = stepsForSessions({ files: files.filter(f => !saved.includes(f)), unreadable: false }, others)
    const linked = others.filter(o => s.dependencies.includes(o._id)).map(o => o._id)
    return {
      ...s,
      signIns: [...new Set([...linked, ...opened.byRole])],
      maySignIn: unreadable ? others.map(o => o._id) : opened.byName,
    }
  })
}

/** Whether a sign-in step saves `file`, by the contract every one follows:
 * `.auth/<its role>.json`. */
function savesSession(step: { role?: string }, file: string): boolean {
  const name = /(?:^|\/)\.auth\/([^/]+)\.json$/.exec(file)?.[1]
  return name !== undefined && Boolean(step.role) && normalizeRole(name) === normalizeRole(step.role)
}

/**
 * The sign-in steps a test needs itself, by id: the one for its role (by
 * name, or by the saved login both are linked to), each one it links to,
 * and each one whose saved session its script opens. What its prerequisites
 * need is theirs; the run's projects put both first.
 *
 * It may need every sign-in step when the script opens a session in a form
 * that isn't plain text, or a file no step can be matched to: running one
 * too many costs a sign-in, one too few fails the test.
 */
function signInsOf(
  test: { role?: string; loginId?: string; dependencies?: readonly string[] },
  sessions: SessionsRead | undefined,
  steps: readonly SignInSetup[],
): { signIns: string[]; maySignIn: string[] } {
  const opened = sessions ? stepsForSessions(sessions, steps) : { byRole: [], byName: [], unknown: false }
  const needed = new Set([...opened.byRole, ...opened.byName, ...steps
    .filter(s =>
      test.dependencies?.includes(s._id)
      || (normalizeRole(test.role) !== '' && normalizeRole(test.role) === normalizeRole(s.role))
      || (test.loginId !== undefined && test.loginId === s.loginId))
    .map(s => s._id)])
  const all = steps.map(s => s._id)
  return { signIns: all.filter(id => needed.has(id)), maySignIn: opened.unknown ? all.filter(id => !needed.has(id)) : [] }
}

/** The saved sessions a script opens: the files it names, the ones among
 * them it saves (`storageState({ path: … })`), and whether it opens one in
 * a form that isn't plain text. */
export interface SessionsRead {
  files: string[]
  saved: string[]
  unreadable: boolean
}

/** A saved session's path, as every sign-in step writes it. */
const SESSION_FILE = /(?:^|\/)\.auth\/[^/]+\.json$/

/** A session that holds nothing: signed out, whatever the run signed in. */
const NO_SESSION = /^(?:undefined|null)\b|^\{\s*(?:cookies\s*:\s*\[\s*\]\s*,\s*origins\s*:\s*\[\s*\]|origins\s*:\s*\[\s*\]\s*,\s*cookies\s*:\s*\[\s*\])\s*,?\s*\}/

/**
 * The saved sessions a script opens (`storageState: '.auth/<role>.json'`,
 * the contract every signed-in spec follows), and any other session file it
 * names as plain text. `unreadable` when it sets `storageState` to anything
 * but plain text or nothing, such as a variable: no one can say from the
 * text which session that is. Reads code only, so a comment never counts.
 */
export function sessionsReadBy(source: string): SessionsRead {
  const files = new Set<string>()
  const saved = new Set<string>()
  let unreadable = false
  const plain = (text: string) => text.replace(/\\\\/g, '/').replace(/^\.\//, '')
  /** What a `storageState` setting is given, from the character after its
   * colon. */
  const readValue = (at: number) => {
    const start = at + /^\s*/.exec(source.slice(at))![0].length
    const ch = source[start] ?? ''
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipString(source, start)
      const text = source.slice(start + 1, end - 1)
      const after = /^\s*(.)?/.exec(source.slice(end))![1] ?? ''
      if ((ch === '`' && text.includes('${')) || !/^[,})\];]?$/.test(after)) unreadable = true
      else files.add(plain(text))
      return
    }
    if (!NO_SESSION.test(source.slice(start))) unreadable = true
  }
  let i = 0
  let prev = ''
  while (i < source.length) {
    const skipped = skipNonCode(source, i, prev)
    if (skipped) {
      const ch = source[i]!
      if (ch === "'" || ch === '"' || ch === '`') {
        const text = source.slice(i + 1, skipped.next - 1)
        if (ch === '`' && text.includes('${') && text.includes('.auth/')) unreadable = true
        else if (SESSION_FILE.test(plain(text))) files.add(plain(text))
        const colon = /^\s*:/.exec(source.slice(skipped.next))
        if (text === 'storageState' && colon) readValue(skipped.next + colon[0].length)
      }
      i = skipped.next
      prev = skipped.prev ?? prev
      continue
    }
    const save = source.startsWith('.storageState', i) ? /^\.storageState\s*\(\s*\{\s*path\s*:\s*(['"`])((?:(?!\1)[^$\n])+)\1/.exec(source.slice(i, i + 400)) : null
    if (save) saved.add(plain(save[2]!))
    if (source.startsWith('storageState', i) && !/[\w$.]/.test(source[i - 1] ?? '') && !/[\w$]/.test(source[i + 'storageState'.length] ?? '')) {
      const end = i + 'storageState'.length
      const next = /^\s*(.)?/.exec(source.slice(end))!
      if (next[1] === ':') readValue(end + next[0].length)
      // Named on its own, as in `{ storageState }`: a variable's value.
      else if (next[1] === ',' || next[1] === '}') unreadable = true
    }
    prev = nextPrev(prev, source, i)
    i++
  }
  return { files: [...files], saved: [...saved], unreadable }
}

/** Whether a script runs signed in: it opens a saved session, or reads a
 * login's own values (`process.env.AUTH_...`). Reads code only, a value put
 * into a text included, so a comment or a title that names one never
 * counts. */
export function runsSignedIn(source: string): boolean {
  const read = sessionsReadBy(source)
  if (read.files.length > 0 || read.unreadable) return true
  const isEnv = (n: ts.Node | undefined) => n?.getText() === 'process.env'
  const isLogin = (name: string) => name.startsWith('AUTH_')
  const readsLogin = (n: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(n) && isEnv(n.expression) && isLogin(n.name.text))
    || (ts.isElementAccessExpression(n) && isEnv(n.expression) && ts.isStringLiteralLike(n.argumentExpression) && isLogin(n.argumentExpression.text))
    || (ts.isBindingElement(n) && ts.isVariableDeclaration(n.parent.parent) && isEnv(n.parent.parent.initializer) && isLogin((n.propertyName ?? n.name).getText()))
    || (ts.forEachChild(n, readsLogin) ?? false)
  return readsLogin(parseCode('script.ts', source))
}

/** The sessions the script of `id` opens, or undefined when it has none in
 * hand. */
function sessionsOf(sources: ReadonlyMap<string, string>, id: string): SessionsRead | undefined {
  const source = sources.get(id)
  return source === undefined ? undefined : sessionsReadBy(source)
}

/** The scripts of `rows`, by id: the spec in the run folder when it holds
 * one, else the saved script. */
async function readScripts(runDir: string, rows: ReadonlyArray<{ _id: string; file: string }>): Promise<Map<string, string>> {
  const sources = new Map<string, string>()
  for (const r of rows) {
    const source = readSpec(runDir, r.file)
    if (source !== undefined) sources.set(r._id, source)
  }
  const missing = rows.map(r => r._id).filter(id => !sources.has(id))
  if (missing.length > 0) {
    for (const s of await testScriptRepo.findByTestCaseIds(missing)) sources.set(s.testCaseId, s.scriptCode)
  }
  return sources
}

/** A spec in the run folder, or undefined when it isn't there. */
function readSpec(runDir: string, file: string): string | undefined {
  try {
    return fs.readFileSync(path.join(runDir, file), 'utf-8')
  } catch {
    return undefined
  }
}

/** The folders under `tests/` that hold no spec the run collects as a
 * test: setup steps, which the config names one by one, and the
 * repository copy's mirrors, which it leaves out. */
const NOT_TEST_FOLDERS: ReadonlySet<string> = new Set(['_fixtures', '_cases', '_shared', '_docs', '_sets'])

/** Every test spec in a run folder, by its path from the folder, sorted.
 * Not the seed or a cleanup copy, which are never tests. */
function testSpecs(runDir: string): Array<{ file: string; source: string }> {
  const specs: Array<{ file: string; source: string }> = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(runDir, dir), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const file = `${dir}/${e.name}`
      if (e.isDirectory()) {
        if (!(dir === 'tests' && NOT_TEST_FOLDERS.has(e.name))) walk(file)
      } else if (/\.spec\.[jt]s$/.test(e.name) && !isReservedSpecFile(file) && !e.name.startsWith(CLEANUP_COPY_PREFIX)) {
        specs.push({ file, source: readSpec(runDir, file) ?? '' })
      }
    }
  }
  walk('tests')
  return specs.sort((a, b) => (a.file < b.file ? -1 : 1))
}

/** The sessions every spec in a run folder opens, setup steps included, as
 * one text to compare: the config is written again when it changes. */
export function sessionsInRunFolder(runDir: string): string {
  const fixtures = path.join(runDir, 'tests', '_fixtures')
  const steps = fs.existsSync(fixtures)
    ? fs.readdirSync(fixtures).filter(f => f.endsWith('.spec.ts')).sort().map(f => ({ file: `tests/_fixtures/${f}`, source: readSpec(runDir, `tests/_fixtures/${f}`) ?? '' }))
    : []
  return JSON.stringify([...testSpecs(runDir), ...steps].map(s => [s.file, sessionsReadBy(s.source)]))
}

/** What a run says about the pass its config is for: the tests and setup
 * steps it runs for their own sake, and where a warning goes. */
export interface RunStepOptions {
  runTestCaseIds?: readonly string[]
  log?: RunLog
}

/** How many of a run's tests each sign-in step signs in for, in the run's
 * order. */
export interface SignInUse {
  role: string
  tests: number
}

/**
 * What the run step's config holds: the groups and sign-in steps the specs
 * in the run folder need, and nothing else of the variant's. Read from the
 * folder right before it runs, so it says what the run runs, whatever put
 * the specs there.
 *
 * A spec's test is the one its header names; a skip-the-rest bundle's are
 * the members its header lists. Its bundle signs in as all of them need,
 * since it is one file in one serial block. Each test brings its chain, so
 * a prerequisite with no saved script keeps its group and its stand-in
 * there still fails and skips the tests that need it. A spec that names no
 * test needs only the sessions it opens.
 *
 * A setup step runs for its own sake only in a run with no test to run,
 * such as "Run and fix" on a sign-in helper: the ones among `runTestCaseIds`
 * then run. Never beside a test: "All tests" names every setup step of the
 * variant, and would sign in as everyone again.
 *
 * `signsInFor` says how many tests each sign-in step signs in for, chains
 * included, for the run log.
 */
export async function readRunStepProjects(
  variantId: string,
  runDir: string,
  opts: RunStepOptions = {},
): Promise<RunGroups & { signsInFor: SignInUse[] }> {
  const specs = testSpecs(runDir).map(s => ({ ...s, testCaseIds: specTestCaseIds(s.source) }))
  const plans = await getFixturePlans(variantId)
  const steps = plans.filter(isSignInSetup)
  const stepIds = new Set(steps.map(s => s._id))
  const stepsToRun = specs.length > 0 ? [] : (opts.runTestCaseIds ?? []).filter(id => plans.some(p => p._id === id))
  const setupToRun = stepsToRun.filter(id => !stepIds.has(id))
  const ids = [...new Set([...specs.flatMap(s => s.testCaseIds), ...setupToRun])]
  const linkedSteps = steps.filter(s => (s.dependencies ?? []).length > 0).map(s => s._id)
  // The variant's own rows: a link to another variant's test is not followed.
  const byId = new Map([...(await loadChainRows([...ids, ...linkedSteps]))].filter(([, r]) => r.variantId === variantId))

  const sources = new Map<string, string>()
  const addSource = (id: string, source: string | undefined) => {
    if (source !== undefined) sources.set(id, source)
  }
  for (const s of steps) addSource(s._id, readSpec(runDir, setupStepFile(s)))
  const fileById = new Map<string, string>()
  for (const s of specs) {
    for (const id of s.testCaseIds) {
      fileById.set(id, s.file)
      addSource(id, s.source)
    }
  }
  for (const [id, row] of byId) {
    if (!fileById.has(id)) fileById.set(id, rowSpecFile(row).replace(/\\/g, '/'))
    if (!sources.has(id)) addSource(id, readSpec(runDir, fileById.get(id)!))
  }

  const signInSteps = signInStepRows(steps, sources)
  const stepById = new Map(signInSteps.map(s => [s._id, s]))
  const needsOf = (row: ChainRow) => signInsOf(row, sessionsOf(sources, row._id), signInSteps)

  const rows: RunGroupRow[] = []
  const start: string[] = [...setupToRun]
  for (const s of specs) {
    const members = s.testCaseIds.flatMap(id => byId.get(id) ?? [])
    const [only] = members
    if (members.length === 1 && s.testCaseIds.length === 1) {
      start.push(only!._id)
      continue
    }
    // A bundle, or a spec that names no test still saved. A stand-in is one
    // too: it opens no session, so it is in no group here, and its
    // prerequisite's own row below has its file.
    const needs = [...members.map(needsOf), signInsOf({}, sessionsReadBy(s.source), signInSteps)]
    rows.push({
      _id: s.file,
      file: s.file,
      signIns: [...new Set(needs.flatMap(n => n.signIns))],
      maySignIn: [...new Set(needs.flatMap(n => n.maySignIn))],
      ...(s.testCaseIds.length > 0 ? { testCaseIds: s.testCaseIds } : {}),
    })
  }
  // What the tests reach: their chains, the sign-in steps on the way, and
  // what those need.
  const signInsToRun = stepsToRun.filter(id => stepIds.has(id))
  const both = (n: { signIns?: readonly string[]; maySignIn?: readonly string[] }) => [...(n.signIns ?? []), ...(n.maySignIn ?? [])]
  const reached = new Set([...start, ...walkChain([...start, ...signInsToRun, ...rows.flatMap(both)], id => {
    const row = byId.get(id)
    const step = stepById.get(id)
    if (step) return [...(step.dependencies ?? []), ...both(step)]
    return row ? [...(row.dependencies ?? []), ...both(needsOf(row))] : undefined
  })])
  const inFolder = new Set(start)
  for (const id of reached) {
    const row = byId.get(id)
    if (!row || stepIds.has(id) || (!inFolder.has(id) && !providesState(row))) continue
    rows.push({
      _id: id,
      name: row.name,
      type: row.type === 'fixture' ? 'fixture' : 'test',
      file: fileById.get(id)!,
      ...(row.stateId ? { stateId: row.stateId } : {}),
      dependencies: row.dependencies ?? [],
      ...(inFolder.has(id) && row.ownCopies ? { ownCopies: row.ownCopies } : {}),
      ...needsOf(row),
    })
  }
  const { groups, signIns, problem } = buildRunGroups(rows, signInSteps, signInsToRun)
  if (problem && opts.log) logRunLine(opts.log, 'warn', { stage: 'setup', result: 'failed', said: [problem.trim().replace(/\.$/, '')] })

  const testsFor = new Map<string, Set<string>>()
  for (const g of groups) {
    for (const s of signInsBefore({ groups, signIns }, g.name)) {
      const tests = testsFor.get(s.testCaseId) ?? new Set<string>()
      for (const id of g.testCaseIds) if (byId.get(id)?.type !== 'fixture') tests.add(id)
      testsFor.set(s.testCaseId, tests)
    }
  }
  return {
    groups,
    signIns,
    signsInFor: signIns
      .map(s => ({ role: s.role ?? s.stepName, tests: testsFor.get(s.testCaseId)?.size ?? 0 }))
      .filter(use => use.tests > 0),
  }
}

/**
 * Write a run's Playwright config: the run's own settings, with the
 * projects given. The one writer, for the scaffold, for exploring and for
 * every pass that runs tests, so none can drop a setting the others keep.
 */
export function writeRunConfig(
  runDir: string,
  request: TestRunRequest,
  browserConfig: BrowserConfig,
  projects: Pick<RunGroups, 'groups' | 'signIns'>,
): void {
  // Map operator-facing capture knobs → Playwright config values via
  // the shared helper. Inlining this mapping once gave replays a wrong
  // default (`'on-first-retry'` instead of `'retain-on-failure'`): a
  // ReplayTemplate with `captureTrace: 'on-failure'` (the default) then
  // never traced, since the generated configs default `retries: 0`.
  const capture = mapCaptureSettings({
    captureTrace: request.captureTrace,
    captureScreenshot: request.captureScreenshot,
    captureVideo: request.captureVideo,
    // Either report flag forces trace:'on' (capture per test).
    reportConsoleErrors: request.reportConsoleErrors,
    reportNetworkErrors: request.reportNetworkErrors,
  })
  const variantBrowser = request.variant.browser
  writeFileInFolder(runDir, 'playwright.config.ts', generatePlaywrightConfig({
    // The address this run opens, the same one `appUrl` reads, so a relative
    // goto agrees with it.
    baseUrl: runAppAddress(request), testDir: 'tests',
    browser: browserConfig.type,
    headless: browserConfig.headless, timeout: browserConfig.timeout || DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
    fixturesTimeout: FIXTURE_TIMEOUT_FLOOR_MS,
    actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
    viewportWidth: variantBrowser?.viewportWidth ?? browserConfig.viewportWidth,
    viewportHeight: variantBrowser?.viewportHeight ?? browserConfig.viewportHeight,
    timezone: variantBrowser?.timezone,
    locale: variantBrowser?.locale,
    // Slow-motion (a template setting) — the template's
    // value when > 0, else none. See resolveSlowMotionMs.
    slowMotionMs: resolveSlowMotionMs(request.slowMotionMs),
    trace: capture.trace,
    screenshot: capture.screenshot,
    video: capture.video,
    signIns: projects.signIns,
    // Chain order for tests that provide or require a label (ADR 0041),
    // and the sign-in each test needs.
    runGroups: projects.groups,
    // Per-assertion polling timeout from the active template's
    // `assertionTimeout`. Undefined => the generator omits the `expect`
    // block entirely and Playwright's built-in 5000ms default applies.
    expectTimeout: request.assertionTimeout,
  }))
}

/**
 * Write the config of a pass that runs the tests in the run folder: the run
 * step's, and again before a later data row, whose folder holds other
 * specs, or a heal check whose heal changed the session a script opens.
 * Returns what it wrote, for the run log.
 */
export async function writeRunStepConfig(
  runDir: string,
  request: TestRunRequest,
  browserConfig: BrowserConfig,
  opts: RunStepOptions = {},
): Promise<Awaited<ReturnType<typeof readRunStepProjects>>> {
  const projects = await readRunStepProjects(request.variant.id, runDir, opts)
  writeRunConfig(runDir, request, browserConfig, projects)
  return projects
}

/** The first line of every cleanup copy (`writePrerequisiteCleanupSpecs`),
 * so it can always be told from a real script. */
export const CLEANUP_COPY_MARKER = '// OttoTester cleanup: removes what a test other tests need made, once they have finished. Never a test.'

/**
 * A copy of a test's script that runs only its cleanup (ADR 0041): every
 * `test(...)` call is replaced by one test, "Clean up after <title>", that
 * takes over the records `title` noted as waiting in this pass
 * (`takeOverCleanup`). Every other hook is dropped too, so nothing but the
 * cleanup runs: a `beforeAll` that made a record would make another. The
 * `test.afterEach` hook that holds its `cleanUpAfterTest` stays, with
 * everything outside the calls, so the hook runs as the test wrote it, on
 * those records. `copyFile` is where the copy goes, relative to the run
 * folder: beside its script, so the script's own relative imports still
 * resolve, and the one import the copy adds is worked out from it, the
 * same way a script's helper imports are. Undefined when the script has no
 * test call.
 */
export function prerequisiteCleanupSpec(source: string, title: string, copyFile: string): string | undefined {
  const tests = testBodyRanges(source)
  if (tests.length === 0) return undefined
  const cleanupHook = cleanupHookRange(source)
  const otherHooks = ['test.beforeAll', 'test.beforeEach', 'test.afterEach', 'test.afterAll']
    .flatMap(callee => callRanges(source, callee))
    .filter(r => r.start !== cleanupHook?.start)
  const firstTest = tests[0]!.start
  const dropped = [...tests, ...otherHooks].sort((a, b) => a.start - b.start)
  const takeOver = `test(${JSON.stringify(`Clean up after ${title}`)}, async () => {\n  takeOverCleanup(${JSON.stringify(title)})\n})`
  let body = ''
  let at = 0
  for (const r of dropped) {
    if (r.start < at) continue
    body += source.slice(at, r.start) + (r.start === firstTest ? takeOver : '')
    at = r.end
  }
  body += source.slice(at)
  return `${CLEANUP_COPY_MARKER}\nimport { takeOverCleanup } from '${computeImportPath(copyFile, 'cleanup')}'\n${body}`
}

/**
 * Write the cleanup copies (`prerequisiteCleanupSpec`) of the tests whose
 * data is removed after the pass, each beside its script, named
 * `CLEANUP_COPY_PREFIX` and a number. `tests` comes in chain order; the
 * copies come back in reverse, the order the cleanup step runs them
 * (`cleanupConfigSource` chains them in that order, whatever folder each
 * sits in): a leave request goes before the employee it was made for.
 * Clears any copy left from before first. Returns the copies it wrote,
 * relative to the run folder.
 *
 * A copy runs with the sign-in sessions the pass saved, and the cleanup
 * step never signs in again. So a test whose script names a session file
 * that isn't there gets no copy: its records stay waiting, which reads as
 * "not confirmed" (didn't run). So does a test whose script can't be read.
 */
export function writePrerequisiteCleanupSpecs(runDir: string, tests: ReadonlyArray<PrerequisiteCleanup>, log: RunLog, stage: 'run' | 'repair' = 'run'): string[] {
  removePrerequisiteCleanupSpecs(runDir)
  const written: string[] = []
  const inOrder = [...tests].reverse()
  inOrder.forEach((t, i) => {
    let source: string
    try {
      // A file outside the run folder, or reached through a link, is read
      // as no script at all: the copy is written where test code runs.
      source = readFileUnder(runDir, specPathIn(runDir, t.file, t.name), PARSED_FILE_LIMIT_BYTES, 'utf-8')
    } catch {
      logRunLine(log, 'warn', cleanupNotRemovedParts(stage, t.name, "its script isn't in this run's folder"))
      return
    }
    const missing = sessionsReadBy(source).files.filter(f => !fs.existsSync(path.join(runDir, f)))
    if (missing.length > 0) {
      logRunLine(log, 'warn', cleanupNotRemovedParts(stage, t.name, "its sign-in from this run is missing, and OttoTester doesn't sign in again just to clean up"))
      return
    }
    const copyFile = path.posix.join(
      path.posix.dirname(t.file.replace(/\\/g, '/')),
      `${CLEANUP_COPY_PREFIX}${String(i + 1).padStart(3, '0')}-${path.basename(t.file)}`,
    )
    const copy = prerequisiteCleanupSpec(source, t.name, copyFile)
    if (!copy) {
      logRunLine(log, 'warn', cleanupNotRemovedParts(stage, t.name, 'its script has no test in it'))
      return
    }
    writeSpecIn(runDir, copyFile, t.name, copy)
    written.push(copyFile)
  })
  return written
}

/** Remove every cleanup copy under the run folder's `tests/`. */
export function removePrerequisiteCleanupSpecs(runDir: string): void {
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.name.startsWith(CLEANUP_COPY_PREFIX) && e.name.endsWith('.spec.ts')) fs.rmSync(full, { force: true })
    }
  }
  walk(path.join(runDir, 'tests'))
}

/** The first line of the temporary seed the generator's setup writes at a
 * test's own file (ADR 0041), so it can always be told from a real script
 * and swept before anything runs as a test. */
export const SETUP_SEED_MARKER = '// OttoTester setup seed: runs this test\'s prerequisites before it is explored. Never a test.'

/** A seed written at a test's file, with what the file held before, so
 * removing it puts the folder back as it was. */
export interface SetupSeed {
  filepath: string
  previous: string | null
  /** Where the seed was written, kept so it is put back the same safe way. */
  runDir: string
  file: string
  testName: string
}

/** Where a setup keeps the script a seed replaced, beside it, until the
 * seed is removed. On disk rather than only in memory, so the sweep before
 * the run step can put the script back after a setup that was cut short.
 * Not a `.spec.ts`, so Playwright never runs it. */
export function setupSeedBackupPath(specPath: string): string {
  return `${specPath}.before-setup`
}

/**
 * The run group a test is set up under before the generator explores it
 * (ADR 0041): the group holding its file, when that group requires a
 * label. Setting the test up runs that group's project with the seed as
 * the only test selected, so Playwright runs sign-in and every
 * prerequisite project first. Undefined for a test with no Requires,
 * which is explored as before.
 */
export function setupGroupFor(groups: readonly RunGroup[], file: string): RunGroup | undefined {
  return groups.find(g => g.requires.length > 0 && g.files.includes(file))
}

/**
 * Write the setup seed at a test's own file: a spec with one test that
 * loads the test's own role's saved session (`.auth/<role>.json`, the
 * contract every signed-in spec follows), or none when it runs signed
 * out, and opens its start page. The browser tool runs it under the
 * test's run group and pauses at its end, signed in as the test, with its
 * prerequisites already run.
 */
export function writeSetupSeed(runDir: string, file: string, opts: { testName: string; role?: string; startUrl?: string }): SetupSeed {
  // Checked before anything is read or written: the file is saved data.
  const filepath = specPathIn(runDir, file, opts.testName)
  let previous: string | null = null
  try {
    previous = readFileUnder(runDir, filepath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
  } catch { /* nothing there yet */ }
  if (previous !== null) writeSpecIn(runDir, setupSeedBackupPath(file), opts.testName, previous)
  writeSpecIn(runDir, file, opts.testName, generateDefaultSeed(opts.startUrl ?? '/', {
    marker: SETUP_SEED_MARKER,
    testName: `Set up "${opts.testName}"`,
    ...(opts.role ? { storageState: getStorageStatePath(opts.role) } : {}),
  }))
  return { filepath, previous, runDir, file, testName: opts.testName }
}

/** Whether a spec on disk is a setup seed (`SETUP_SEED_MARKER`). */
function isSetupSeed(specPath: string): boolean {
  return specStartsWith(specPath, SETUP_SEED_MARKER)
}

/** Take a setup seed away, putting back what the file held before, or
 * leaving no file. Leaves the file alone when it no longer holds the seed:
 * something else wrote it since. */
export function removeSetupSeed(seed: SetupSeed): void {
  // Read, written and removed without following a link on the way, as the
  // seed was written: test code has run in the folder since.
  let current = ''
  try {
    current = readFileUnder(seed.runDir, seed.filepath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
  } catch { /* gone, or not a plain file */ }
  if (current.startsWith(SETUP_SEED_MARKER)) {
    if (seed.previous !== null) writeSpecIn(seed.runDir, seed.file, seed.testName, seed.previous)
    else removeUnder(seed.runDir, seed.filepath)
  }
  removeUnder(seed.runDir, setupSeedBackupPath(seed.filepath))
}

/** The first line of the run's own seed (`writeSeed`), so it can always be
 * told from a real script. */
export const SEED_MARKER = '// OttoTester seed: the start page the planner and the test writer open. Never a test.'

/** Write the run's own seed: the test the browser tool opens the app's
 * start page with, signed out, while tests are planned and written. Its
 * path is one no test can have (`reservedSpecFile.ts`). */
export function writeSeed(runDir: string, startUrl: string): void {
  fs.writeFileSync(path.join(runDir, SEED_SPEC_PATH), generateDefaultSeed(startUrl, { marker: SEED_MARKER }))
}

/** Remove the run's own seed, so it never runs as a test. Only a file that
 * starts with its marker. */
export function removeSeed(runDir: string): void {
  const filepath = path.join(runDir, SEED_SPEC_PATH)
  if (specStartsWith(filepath, SEED_MARKER)) fs.rmSync(filepath, { force: true })
}

/** A run that can't start because one of its tests is saved with the file
 * OttoTester keeps for itself, from before such a save was refused. Its
 * message is plain and says what to do, so the run page shows it. */
export class ReservedSpecFileError extends Error {
  constructor(testName: string) {
    super(`The test "${testName}" is saved with the file ${SEED_SPEC_PATH}, which OttoTester keeps for itself, so this run didn't start. Delete the test and create it again to give it another file.`)
    this.name = 'ReservedSpecFileError'
  }
}

/** Remove every setup seed left in a run folder's `tests/`, so none ever
 * runs as a test, putting back the script a seed replaced from its backup.
 * Each is normally removed right after its setup; this is the sweep before
 * the run step, for a setup cut short. Returns the seed files found. */
export function removeLeftoverSetupSeeds(runDir: string): string[] {
  const removed: string[] = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.name.endsWith('.spec.ts') && isSetupSeed(full)) {
        try {
          const file = path.relative(runDir, full).split(path.sep).join('/')
          removeSetupSeed({ filepath: full, previous: readBackup(runDir, full), runDir, file, testName: file })
          removed.push(file)
        } catch { /* the next sweep tries again */ }
      }
    }
  }
  walk(path.join(runDir, 'tests'))
  return removed
}

/** The script a seed replaced, from its backup, or null when it replaced
 * nothing. */
function readBackup(runDir: string, specPath: string): string | null {
  // A backup that is a link, or reached through one, counts as missing.
  return readSpecAt(runDir, setupSeedBackupPath(specPath))
}

/**
 * The spec files the browser tool's setup run lists as failed, as
 * `tests/...` paths with forward slashes, read from the "N failed" summary
 * Playwright's list output ends with. Only that summary counts: a test
 * marked failed while it runs may pass on a retry. Empty when the run
 * failed without naming a test, such as a timeout or a lost connection.
 */
export function failedSpecFilesInSetup(output: string): string[] {
  const files = new Set<string>()
  let inFailed = false
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*\d+ failed\s*$/.test(line)) {
      inFailed = true
      continue
    }
    if (!inFailed) continue
    const m = /›\s+(\S+?\.spec\.ts):\d+:\d+\s+›/.exec(line)
    if (!m) {
      inFailed = false
      continue
    }
    files.add(m[1]!.replace(/\\/g, '/'))
  }
  return [...files]
}

export async function writeScriptsToDisk(
  selectedScripts: ITestScript[],
  runDir: string,
  request: TestRunRequest,
  browserConfig: BrowserConfig,
): Promise<SuiteModeResult> {
  if (selectedScripts.length === 0) {
    return { scriptCount: 0, scriptIdByName: new Map(), scriptIdByKey: new Map(), testCaseIds: [] }
  }
  const { scripts, missing, hasChains, unreadPrerequisiteCutOffs } = await withPrerequisiteScripts(selectedScripts)
  const selected = new Set(selectedScripts.map(s => s.testCaseId))

  const testCaseIds = scripts
    .map(s => s.testCaseId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  const selectedIds = testCaseIds.filter(id => selected.has(id))
  const testCases = testCaseIds.length > 0
    ? await testCaseRepo.findByIds(testCaseIds)
    : []
  const fileByTestCaseId = new Map<string, string>()
  for (const tc of testCases) {
    if (tc.file) fileByTestCaseId.set(tc._id, tc.file)
  }
  // Before anything is written: the run's own seed has this path.
  const reserved = [...testCases, ...missing].find(tc => isReservedSpecFile(tc.file))
  if (reserved) throw new ReservedSpecFileError(reserved.name)

  // Defense against stale auth state in suite/replay mode
  // (the AI-mode path in orchestrator.ts:545 already does this, but suite/replay
  // arrives via writeScriptsToDisk and was bypassing it). Worktrees
  // are runId-based today and `.auth/` is gitignored, so staleness
  // shouldn't normally arise — but the protection should be
  // symmetric across both run-paths.
  removeUnder(runOutputDir(runDir), path.join(runOutputDir(runDir), '.auth'))

  // The variant's setup steps. Their specs are put in the folder below; the
  // config, written once everything is here (`writeRunStepConfig`), runs the
  // ones this run's tests need.
  const variantId = request.variant.id
  const variantFixtures = variantId ? await getFixturePlans(variantId) : []

  writeFileInFolder(runDir, 'streaming-reporter.cjs', STREAMING_REPORTER_CODE)
  // AUT regression dashboard data plane. Symmetric with the
  // AI-mode scaffold in orchestrator.ts — replay/suite runs also feed
  // the dashboard so trends include all run types.
  writeFileInFolder(runDir, RESULTS_REPORTER_FILE, resultsReporterSource())

  // Runtime helper companion files the generated specs import from.
  // WITHOUT `tests/shared-set.ts` on disk, a replayed spec's
  // `import { readData } from './shared-set'` (every data-driven test)
  // throws at LOAD time, so Playwright discovers
  // ZERO tests and the run reports a silent "0 passed, 0 failed, 0
  // skipped". The AI-mode scaffold (orchestrator.ts) writes these for
  // generation; replay + heal materialize scripts HERE, so the helpers
  // must be emitted here too — this is the single materialization seam.
  // (`tests/totp.ts` is emitted by materializeFixtureSpecs below.)
  fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'tests', 'shared-set.ts'), SHARED_SET_HELPER_SOURCE)
  fs.writeFileSync(path.join(runDir, 'tests', 'fixture-output.ts'), FIXTURE_OUTPUT_HELPER_SOURCE)
  fs.writeFileSync(path.join(runDir, 'tests', 'cleanup.ts'), CLEANUP_HELPER_SOURCE)
  fs.writeFileSync(path.join(runDir, 'tests', 'numbers.ts'), NUMBER_HELPER_SOURCE)
  // Imports from numbers.ts, so it is written with it.
  fs.writeFileSync(path.join(runDir, 'tests', 'sorting.ts'), SORT_HELPER_SOURCE)
  fs.writeFileSync(path.join(runDir, 'tests', 'app.ts'), APP_URL_HELPER_SOURCE)
  // Every spec imports this one: the executor adds its download watcher.
  fs.writeFileSync(path.join(runDir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
  fs.writeFileSync(path.join(runDir, 'tests', 'mail.ts'), MAIL_HELPER_SOURCE)

  // Materialize fixture specs (and the TOTP helper) via the shared
  // helper. Same logic the AI-mode path uses — see fixtures/service.ts.
  await materializeFixtureSpecs(runDir, variantFixtures)
  // A needed prerequisite test with no saved script gets a failing
  // stand-in, so the tests that need it are skipped with a reason instead
  // of running without their data. It runs, so it counts.
  writeMissingPrerequisiteStandIns(missing, runDir)

  // Resolve the suite name (if this run was launched from a Test Suite)
  // so generated specs can be wrapped in `test.describe('<suite>', …)` at
  // write time. Source of truth is the persisted TestRun's `testSuiteId`
  // (stamped by the dispatcher when a replay template carries a suite).
  // Canonical Mongo TestScript code stays unwrapped — the same script
  // can belong to multiple suites; the describe wrapper is per-run.
  const persistedRun = await runRepo.findById(request.id)
  let suite: Awaited<ReturnType<typeof suiteRepo.findById>> | null = null
  let suiteName: string | undefined
  if (persistedRun?.testSuiteId) {
    suite = await suiteRepo.findById(persistedRun.testSuiteId)
    suiteName = suite?.name || undefined
  }

  // Skip-rest workflow bundling. When the suite is
  // workflow-mode AND opted into `skip-rest`, members must be
  // bundled into ONE spec file wrapped in `test.describe.serial(...)`
  // for Playwright's cascade-skip semantics to apply. Tests in
  // separate files run independently regardless of describe nesting,
  // so physical bundling is the only mechanism that delivers
  // "if step 3 fails, skip steps 4-N."
  const isSkipRestWorkflow =
    !!suite && suite.isWorkflow === true && suite.onMemberFailure === 'skip-rest'

  // A skip-rest bundle is one spec file, and chain order works by running
  // each test's own file in its own project (ADR 0041), so the two can't
  // order the same tests. Refused before anything runs, rather than run
  // with one of the two orders silently lost. Splitting the bundle was
  // rejected: it drops the suite's "skip the rest" behavior.
  // `skipRestSuiteProblem` makes the same check when the run is built,
  // so every start path refuses before the run is saved; this one stays
  // as the backstop for a suite or test edited in between.
  if (isSkipRestWorkflow && hasChains) {
    throw new SuiteNotRunnableError(skipRestWithPrerequisitesMessage(suite!.name))
  }

  const scriptIdByName = new Map<string, string>()
  const scriptIdByKey = new Map<string, string>()

  if (isSkipRestWorkflow && suite) {
    // Order the member scripts by the suite's testCaseIds. Tests
    // whose testCaseId isn't in the membership (rare — usually
    // fixture spillover) fall back to today's per-file emission.
    const orderIndex = new Map(suite.testCaseIds.map((id, idx) => [id, idx] as const))
    const memberScripts: ITestScript[] = []
    const nonMemberScripts: ITestScript[] = []
    for (const ts of scripts) {
      if (orderIndex.has(ts.testCaseId)) memberScripts.push(ts)
      else nonMemberScripts.push(ts)
    }
    memberScripts.sort((a, b) =>
      (orderIndex.get(a.testCaseId) ?? Infinity) - (orderIndex.get(b.testCaseId) ?? Infinity),
    )

    // Ensure each member's canonical Mongo record still carries the
    // provenance header (cheap idempotent fix-up; same discipline as
    // today's batch path).
    for (const ts of memberScripts) {
      const headered = ensureProvenanceHeader(ts.scriptCode, ts.testCaseId)
      if (headered !== ts.scriptCode) {
        await testScriptRepo.setScriptCode(ts._id.toString(), headered)
        ts.scriptCode = headered
      }
      scriptIdByName.set(ts.name, ts._id.toString())
    }

    // Bundle members into a single workflow spec file. The bundle
    // helper strips per-member imports + provenance, dedupes, and
    // wraps everything in `test.describe.serial(...)`.
    const bundle = bundleSkipRestWorkflow({
      suite: {
        _id: suite._id,
        name: suite.name,
        testCaseIds: suite.testCaseIds,
        workflowMetadata: suite.workflowMetadata,
      },
      scripts: memberScripts.map(ts => ({
        _id: ts._id.toString(),
        testCaseId: ts.testCaseId,
        name: ts.name,
        scriptCode: ts.scriptCode,
      })),
    })
    // Normalize the bundle's shared-set import to the bundle's own
    // location (flat under tests/) so a member's wrong-depth import doesn't
    // break collection of the whole workflow bundle.
    writeSpecIn(runDir, bundle.filename, suite.name, ensureHelperImports(bundle.code, bundle.filename))
    // Every member reports from the one bundle file, each under its own
    // title, so each keeps its own result.
    for (const ts of memberScripts) scriptIdByKey.set(resultKeyOf(bundle.filename, ts.name), ts._id.toString())

    // Any non-member scripts (defensive — shouldn't normally happen
    // for a workflow run) still get the per-file emission so we
    // never silently drop a script.
    for (const [name, id] of await writeSpecFiles(nonMemberScripts, runDir, fileByTestCaseId)) {
      scriptIdByName.set(name, id)
    }
    for (const [key, id] of scriptIdByResultKey(nonMemberScripts, fileByTestCaseId)) scriptIdByKey.set(key, id)

    return { scriptCount: scripts.length + missing.length, scriptIdByName, scriptIdByKey, testCaseIds: selectedIds, unreadPrerequisiteCutOffs }
  }

  // Batch / continue-mode workflow / non-workflow path — today's
  // per-script emission. Each script lands in its own spec file,
  // optionally wrapped in `test.describe('<suite>', ...)` for
  // grouping in reports.
  for (const [name, id] of await writeSpecFiles(scripts, runDir, fileByTestCaseId, suiteName)) {
    scriptIdByName.set(name, id)
  }
  for (const [key, id] of scriptIdByResultKey(scripts, fileByTestCaseId)) scriptIdByKey.set(key, id)

  return { scriptCount: scripts.length + missing.length, scriptIdByName, scriptIdByKey, testCaseIds: selectedIds, unreadPrerequisiteCutOffs }
}
