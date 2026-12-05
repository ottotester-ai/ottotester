/**
 * Health status updater — write pass/fail status to TestScript records
 * from Playwright execution results.
 */
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import type { TestResult } from '@server/types/index.js'
import type { CleanupStatusChange } from './cleanupEvidence.js'
import { readProvenanceTestCaseId } from './resultParser.js'
import { runRelativeFile, scriptIdForResult } from '@server/infrastructure/playwright/resultKey.js'

/** Where a result's health is written: a script by its id, or the script
 * of a test case. */
export type HealthDestination = { by: 'script' | 'testCase'; id: string }

/** The run's ways to find a result's saved script, as
 * `updateScriptHealthStatus` takes them. */
export interface ResultScriptMaps {
  replayScriptIdByName: ReadonlyMap<string, string>
  testNameToId: ReadonlyMap<string, string>
  runDir?: string
  scriptIdByKey?: ReadonlyMap<string, string>
}

/**
 * The script a result's health goes to, or undefined when the result is
 * none of the run's own tests'. By the result's file and name first
 * (`scriptIdForResult`), then by name; the test id in the spec's header wins over both. The one
 * rule for every write of a result to its script: the health update below
 * and the run's per-test execution record (`testCaseIdForResult`).
 */
export function healthDestinationOf(
  result: Pick<TestResult, 'name' | 'file'>,
  maps: ResultScriptMaps,
): HealthDestination | undefined {
  const { replayScriptIdByName, testNameToId, runDir, scriptIdByKey } = maps
  const file = result.file ? (runDir ? runRelativeFile(runDir, result.file) : result.file.replace(/\\/g, '/')) : undefined
  const keyed = scriptIdByKey && file ? scriptIdForResult(scriptIdByKey, file, result.name) : undefined
  const scriptId = keyed ?? replayScriptIdByName.get(result.name)
  const testCaseId = scriptId ? undefined : testNameToId.get(result.name)
  if (!scriptId && !testCaseId) return undefined
  const ownTestCaseId = runDir && result.file ? readProvenanceTestCaseId(runDir, result.file) : null
  if (ownTestCaseId) return { by: 'testCase', id: ownTestCaseId }
  return scriptId ? { by: 'script', id: scriptId } : { by: 'testCase', id: testCaseId! }
}

/**
 * The test a result belongs to, by the script `healthDestinationOf` picks,
 * so a result is credited to the same test whose health it writes. A
 * test titled like a test in another file is then credited to its own
 * file's test, not to the test with that name. `testCaseIdOfScript`
 * reads a script's test, passed in so this stays testable.
 */
export async function testCaseIdForResult(
  result: Pick<TestResult, 'name' | 'file'>,
  maps: ResultScriptMaps,
  testCaseIdOfScript: (scriptId: string) => Promise<string | undefined> = testScriptRepo.findTestCaseIdByScriptId,
): Promise<string | undefined> {
  const to = healthDestinationOf(result, maps)
  if (!to) return undefined
  return to.by === 'testCase' ? to.id : testCaseIdOfScript(to.id)
}

/**
 * Write each result's health to its saved script. `cleanupStatusOf` says,
 * per result, what the script's `cleanupStatus` becomes in the same
 * write (`RunCleanups.savedScriptCleanupStatus`): a value to set, `'unset'`
 * to clear it, or undefined to leave it as it is. Without it, no script's
 * `cleanupStatus` changes.
 *
 * The run's name maps say which results are its tests' own (a data row's
 * tagged result is not). Where the write goes comes from the result's spec
 * file, by the test id in its header (`readProvenanceTestCaseId`, read
 * against `runDir`), so two tests that share a title each update their
 * own script. A spec with no header falls back to the name maps.
 *
 * Several results can write to one script, as a workflow bundle's tests
 * do, so each script's health and `cleanupStatus` are worked out from all
 * of them together (`combinedHealth`, `combinedCleanupStatus`), not left
 * to whichever is written last. One failing result makes its script
 * failing.
 *
 * `scriptIdByKey` (the run's scripts by `resultKeyOf`) is tried first, from each result's file and name, so
 * two tests with one title in two files each reach their own script.
 */
export async function updateScriptHealthStatus(
  results: TestResult[],
  replayScriptIdByName: Map<string, string>,
  testNameToId: Map<string, string>,
  cleanupStatusOf?: (result: TestResult) => CleanupStatusChange | undefined,
  runDir?: string,
  scriptIdByKey?: ReadonlyMap<string, string>,
): Promise<{ updated: number; passed: number; failed: number }> {
  const maps: ResultScriptMaps = { replayScriptIdByName, testNameToId, runDir, scriptIdByKey }
  const writes = new Map<string, { to: HealthDestination; results: TestResult[] }>()
  for (const result of results) {
    const to = healthDestinationOf(result, maps)
    if (!to) continue
    const key = `${to.by}:${to.id}`
    const entry = writes.get(key) ?? { to, results: [] }
    entry.results.push(result)
    writes.set(key, entry)
  }

  let updated = 0
  for (const { to, results: own } of writes.values()) {
    const now = new Date()
    const passing = combinedHealth(own.map(r => r.status)) === 'passing'
    const cleanupStatus = cleanupStatusOf ? combinedCleanupStatus(own.map(r => cleanupStatusOf(r))) : undefined
    // Spelled out as `$set` and `$unset` rather than left to Mongoose's
    // `$set` sugar, so clearing the field sits beside the fields it sets.
    const healthUpdate = {
      $set: {
        healthStatus: passing ? 'passing' as const : 'failing' as const,
        lastExecutedAt: now,
        ...(passing
          ? { lastPassedAt: now }
          : { lastFailedAt: now }),
        ...(cleanupStatus && cleanupStatus !== 'unset' ? { cleanupStatus } : {}),
      },
      ...(cleanupStatus === 'unset' ? { $unset: { cleanupStatus: 1 } } : {}),
    }
    if (to.by === 'script') await testScriptRepo.applyHealthUpdateById(to.id, healthUpdate)
    else await testScriptRepo.applyHealthUpdateByTestCaseId(to.id, healthUpdate)
    updated++
  }
  const passed = results.filter(r => r.status === 'passed').length
  const failed = results.filter(r => r.status === 'failed').length
  return { updated, passed, failed }
}

/**
 * One script's health from the status of every result written to it:
 * passing only when every one passed, so one failing block of an imported
 * file, or one failing copy, makes the script failing. Pure.
 */
export function combinedHealth(statuses: ReadonlyArray<TestResult['status']>): 'passing' | 'failing' {
  return statuses.length > 0 && statuses.every(s => s === 'passed') ? 'passing' : 'failing'
}

/**
 * One script's `cleanupStatus` from the changes of every result written
 * to it: not confirmed if any test's cleanup didn't confirm, confirmed if
 * any did, left as it is if any test could say nothing, and cleared only
 * when none of its tests has a cleanup.
 */
export function combinedCleanupStatus(changes: ReadonlyArray<CleanupStatusChange | undefined>): CleanupStatusChange | undefined {
  if (changes.includes('not-confirmed')) return 'not-confirmed'
  if (changes.includes('confirmed')) return 'confirmed'
  if (changes.length === 0 || changes.includes(undefined)) return undefined
  return 'unset'
}
