/**
 * Links for a run's older log lines. A line saved before lines carried the
 * test they link to names its test only by name, so the run log screen can
 * still link it: by the name, to the one test of the run's variant, or the
 * one proposed test of its app, archived or not, that has it. A name two tests share links
 * to neither. A line that saved its link keeps it as saved.
 *
 * Only for those older rows: a new line saves its link as data.
 */
import type { RunLogTestRef } from '@ottotester/shared-types'
import type { TestRunLogRow } from '@server/domain/testRuns/runLogRepository.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { listNamesForApp } from '@server/domain/candidateTests/candidateTestRepository.js'

/** Each name that exactly one of `rows` has, to that row's id. */
function uniqueByName(rows: ReadonlyArray<{ _id: unknown; name: string }>): Map<string, string> {
  const seen = new Map<string, string | null>()
  for (const row of rows) seen.set(row.name, seen.has(row.name) ? null : String(row._id))
  return new Map([...seen].filter((e): e is [string, string] => e[1] !== null))
}

/**
 * `rows`, with a link on each older line that names a test by a name the
 * run's tests or proposed tests have once. A write line, whose steps were
 * the proposed test's, looks among proposed tests first; any other line
 * among the written tests first.
 */
export async function withTestRefsByName(rows: TestRunLogRow[], runId: string, workspaceId: string): Promise<TestRunLogRow[]> {
  const unlinked = rows.filter(row => row.words?.test && !row.words.testRef)
  if (unlinked.length === 0) return rows
  const run = await runRepo.findOneByIdInWorkspace(runId, workspaceId)
  if (!run) return rows
  const [tests, proposed] = await Promise.all([
    run.variantId ? testCaseRepo.findAllByVariant(run.variantId, workspaceId) : Promise.resolve([]),
    run.applicationId ? listNamesForApp(workspaceId, run.applicationId) : Promise.resolve([]),
  ])
  const testByName = uniqueByName(tests.map(t => ({ _id: t._id, name: t.name })))
  // An archived proposed test still has the steps a line numbered, so it
  // counts. Where an active one shares its name, the active one wins.
  const activeByName = uniqueByName(proposed.filter(p => p.active))
  const anyByName = uniqueByName(proposed)
  const proposedByName = { get: (name: string) => activeByName.get(name) ?? anyByName.get(name) }
  const refFor = (name: string, writeStage: boolean): RunLogTestRef | undefined => {
    const asTest = testByName.get(name)
    const asProposed = proposedByName.get(name)
    const test: RunLogTestRef | undefined = asTest ? { kind: 'test', id: asTest } : undefined
    const prop: RunLogTestRef | undefined = asProposed ? { kind: 'proposed', id: asProposed } : undefined
    return writeStage ? prop ?? test : test ?? prop
  }
  return rows.map(row => {
    if (!row.words?.test || row.words.testRef) return row
    const testRef = refFor(row.words.test, row.words.stage === 'write')
    return testRef ? { ...row, words: { ...row.words, testRef } } : row
  })
}
