/**
 * The healer's check for a prerequisite test that didn't hand on a value
 * (ADR 0041).
 *
 * "Terminate an employee" reads `employeeId` from "Create an employee".
 * When Create passed but never handed the id on, Terminate fails with the
 * missing-value error the run's data resolver raises. Nothing in
 * Terminate's script is wrong, so the healer must not edit it, and the
 * failure is neither a script pattern nor an app pattern worth a hint.
 *
 * The check is true only when both hold: the error is that missing-value
 * error, read with the resolver's own parser rather than a second text
 * match, and the test it names is in the failing test's chain, found with
 * the one chain walk (`chainOf`) over every row the chain reaches, not
 * only the failing test's direct links. The same error naming a test
 * outside the chain is left to the healer as usual.
 *
 * Lives beside `preconditionConsumedFastPath.ts` rather than in it. That
 * file diagnoses data a test used up, marks the test so the next plan
 * changes, and runs on a different signal. This diagnosis marks nothing:
 * fixing it means writing the prerequisite test again.
 *
 * Callers: the healer, before any model call; and the three places a
 * failure is queued for hints (a heal decline, the check of a claimed fix,
 * and execution failures), which all skip a failure this recognizes.
 */
import * as path from 'path'
import type { TestResult } from '@server/types/index.js'
import { chainOf } from '@server/domain/testCases/index.js'
import { loadChainRows, type ChainRow } from '@server/application/pipeline/runArtifacts.js'
import { resolveTestCaseId } from '@server/application/pipeline/resultParser.js'
import { parseHandedOnValueMissing } from '@server/application/runs/runtimeDataResolver.js'

/** What the missing-value error names: the prerequisite test that didn't
 * hand the value on (`providerName`) and the value's key, never the value
 * itself. The resolver's own shape, so there is one. */
export type PrerequisiteValueMissing = NonNullable<ReturnType<typeof parseHandedOnValueMissing>>

/**
 * The pure check: the missing-value error in `error`, when the test it
 * names is in the chain of `testCaseId`. `rowsById` must hold every row
 * the chain reaches (`loadChainRows`); a row it lacks ends the walk there,
 * which would miss a prerequisite further up.
 */
export function matchPrerequisiteValueMissing(
  error: string | undefined,
  testCaseId: string,
  rowsById: ReadonlyMap<string, Pick<ChainRow, 'name' | 'dependencies'>>,
): PrerequisiteValueMissing | null {
  const named = error ? parseHandedOnValueMissing(error) : null
  if (!named) return null
  const inChain = chainOf(testCaseId, rowsById, row => row.name === named.providerName).length > 0
  return inChain ? named : null
}

/**
 * The check with its rows loaded. Reads the error first and touches the
 * database only when it is the missing-value error, so the common case,
 * any other failure, costs nothing.
 *
 * A lookup error counts as no match, so the failure is handled as before
 * (healed, or kept for hints) rather than stopping the heal loop or the
 * hint pass. It is passed to `warn` so it is not silent.
 */
export async function findPrerequisiteValueMissing(
  error: string | undefined,
  testCaseId: string | null | undefined,
  warn: (message: string) => void = () => {},
): Promise<PrerequisiteValueMissing | null> {
  if (!error || !testCaseId || !parseHandedOnValueMissing(error)) return null
  try {
    return matchPrerequisiteValueMissing(error, testCaseId, await loadChainRows([testCaseId]))
  } catch (err) {
    warn(`Could not check the prerequisite tests of test case ${testCaseId}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/**
 * The failed results of a finished run that the hint pass over execution
 * failures draws hints from, in order: every failed result but one this
 * check recognizes. Each failing test is found from its spec's header
 * first, as the heal loop finds it: a generated test's title can differ
 * from its saved name, and two tests can share a name, so a lookup by name
 * alone would let the failure through to the hints.
 */
export async function executionFailuresForHints<R extends Pick<TestResult, 'name' | 'status' | 'error' | 'file'>>(
  results: readonly R[],
  runDir: string,
  replayScriptIdByName: Map<string, string>,
  testNameToId: Map<string, string>,
  warn: (message: string) => void = () => {},
): Promise<R[]> {
  const kept: R[] = []
  for (const r of results) {
    if (r.status !== 'failed') continue
    if (r.error && parseHandedOnValueMissing(r.error)) {
      const fromSpec = r.file ? { runDir, file: path.relative(runDir, r.file) } : undefined
      const testCaseId = await resolveTestCaseId(r.name, replayScriptIdByName, testNameToId, fromSpec)
      if (await findPrerequisiteValueMissing(r.error, testCaseId, warn)) continue
    }
    kept.push(r)
  }
  return kept
}

/** The plain reason a heal attempt records when it left the script alone.
 * Names the two tests and the key, never the value. */
export function prerequisiteValueMissingReason(missing: PrerequisiteValueMissing, testName: string): string {
  return (
    `The prerequisite test "${missing.providerName}" didn't hand on ${missing.key} in this run, ` +
    `so "${testName}"'s script was left as it is.`
  )
}
