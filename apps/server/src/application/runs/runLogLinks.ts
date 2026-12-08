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

/** What a name finds among some tests: none, one (its id), or more than
 * one, which is "ambiguous" and links to none. */
type Found = { kind: 'absent' } | { kind: 'one'; id: string } | { kind: 'ambiguous' }

/** Each name among `rows`, to what it finds there. */
function byName(rows: ReadonlyArray<{ _id: unknown; name: string }>): (name: string) => Found {
  const ids = new Map<string, string[]>()
  for (const row of rows) ids.set(row.name, [...(ids.get(row.name) ?? []), String(row._id)])
  return name => {
    const found = ids.get(name) ?? []
    return found.length === 0 ? { kind: 'absent' } : found.length === 1 ? { kind: 'one', id: found[0]! } : { kind: 'ambiguous' }
  }
}

/**
 * `rows`, with a link on each older line that names a test by a name the
 * run's tests or proposed tests have once. A write line, whose steps were
 * the proposed test's, looks among proposed tests first; any other line
 * among the written tests first. Only a name the first place doesn't have
 * at all is looked for in the other: one it has more than once is
 * ambiguous, and its line gets no link rather than the other kind's test.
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
  const testFound = byName(tests.map(t => ({ _id: t._id, name: t.name })))
  // An archived proposed test still has the steps a line numbered, so it
  // counts. Where an active one has the name, the active ones decide.
  const activeFound = byName(proposed.filter(p => p.active))
  const anyFound = byName(proposed)
  const proposedFound = (name: string): Found => {
    const active = activeFound(name)
    return active.kind === 'absent' ? anyFound(name) : active
  }
  const refFor = (name: string, writeStage: boolean): RunLogTestRef | undefined => {
    const places: Array<[RunLogTestRef['kind'], (name: string) => Found]> = writeStage
      ? [['proposed', proposedFound], ['test', testFound]]
      : [['test', testFound], ['proposed', proposedFound]]
    for (const [kind, find] of places) {
      const found = find(name)
      if (found.kind === 'one') return { kind, id: found.id }
      if (found.kind === 'ambiguous') return undefined
    }
    return undefined
  }
  return rows.map(row => {
    if (!row.words?.test || row.words.testRef) return row
    const testRef = refFor(row.words.test, row.words.stage === 'write')
    return testRef ? { ...row, words: { ...row.words, testRef } } : row
  })
}
