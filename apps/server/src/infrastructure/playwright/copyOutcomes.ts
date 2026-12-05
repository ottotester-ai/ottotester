/**
 * How a test that ran in more than one copy of a prerequisite chain is
 * recorded (ADR 0041). A prerequisite test runs once in the shared chain
 * and again in each test's own copy; a test that asks for its own copy runs
 * only there. Each test still gets ONE result per run, so every report
 * counts it once, with each copy's outcome kept inside it.
 *
 * The one rule for that result, in plain terms:
 *
 *   - Its status is failed if any copy failed, timed out or was
 *     interrupted; otherwise skipped if any copy was skipped or never
 *     started; otherwise passed.
 *   - One copy speaks for it (the representative), and its error, steps and
 *     attachments are the result's: the first failing copy in project order,
 *     else the first skipped one, else the shared copy when it ran, else the
 *     first copy. Project order is the shared copy first, then own copies in
 *     the order their projects are written.
 *
 * Lives in `infrastructure/playwright/` because both of the run's result
 * writers use it: the results reporter, which runs here, and the run's own
 * results in `application/pipeline/resultDedup.ts`, which may import from
 * here but not the other way round. The reporter a run loads is bundled
 * from that same code, so there is one copy of each rule. The
 * report readers' own "failing" sets (flaky tests, failure summaries) are
 * not this: they read the one result per test this writes.
 */

import type { TestExecutionStatus } from '@server/db/models/TestExecution.js'
import type { CopyRef } from '@server/db/models/plannedDataField.js'

/** The least a copy's outcome carries for the rule: which copy (absent for
 * the shared one), its project's place in the run's project list, and its
 * status as Playwright reports it, a never-started copy counted as
 * skipped. The detail is kept: a run's simpler status folds the three
 * failing kinds into failed (`simpleStatus`). */
export interface CopyOutcomeLike {
  copy?: string
  order?: number
  status: TestExecutionStatus
}

/** Whether a copy's outcome is a failure: failed, timed out or interrupted,
 * as flaky-test reporting already counts them. */
export function isFailingCopyStatus(status: TestExecutionStatus): boolean {
  return status === 'failed' || status === 'timedOut' || status === 'interrupted'
}

/** A detailed status in the run's simpler terms. */
export function simpleStatus(status: TestExecutionStatus): 'passed' | 'failed' | 'skipped' {
  return isFailingCopyStatus(status) ? 'failed' : status === 'skipped' ? 'skipped' : 'passed'
}

/** Outcomes in project order: the shared copy first, then own copies by
 * their project's place. Stable, so equal places keep their order. */
export function inProjectOrder<T extends CopyOutcomeLike>(outcomes: readonly T[]): T[] {
  const place = (o: T) => (o.copy === undefined ? -1 : o.order ?? Number.MAX_SAFE_INTEGER)
  return [...outcomes].sort((a, b) => place(a) - place(b))
}

/** The copy that speaks for a test's result (see the header), or undefined
 * when it has none. */
export function representativeCopy<T extends CopyOutcomeLike>(outcomes: readonly T[]): T | undefined {
  const ordered = inProjectOrder(outcomes)
  return ordered.find(o => isFailingCopyStatus(o.status))
    ?? ordered.find(o => o.status === 'skipped')
    ?? ordered.find(o => o.copy === undefined)
    ?? ordered[0]
}

/** How a copy is named in a message about one of its tests: "the shared
 * copy", "its own copy" for the test the copy is for, or "the copy for
 * "Terminate an employee"". Names tests, never values. */
export function copyLabel(outcome: Partial<CopyRef>, testName: string): string {
  if (outcome.copy === undefined) return 'the shared copy'
  const forName = outcome.copyFor || outcome.copy
  return forName === testName ? 'its own copy' : `the copy for "${forName}"`
}

/** A copy's own error, naming the copy: "In the copy for "Terminate an
 * employee": <error>". The one wording, for the run's own result and the
 * stored execution. */
export function failedInCopyMessage(outcome: Partial<CopyRef>, testName: string, error: string): string {
  return `In ${copyLabel(outcome, testName)}: ${error}`
}

/** A test that failed up a waiting run's chain, with the own copy it
 * failed in (absent for the shared run). */
export interface FailedRun extends Partial<CopyRef> {
  title: string
}

/**
 * The reason a test's run never started (ADR 0041). With the tests that
 * failed up its chain (`blockedBy`, from `failuresBefore`), it names them;
 * with none, the pass ended before it started for another reason
 * (canceled, timed out, a failed sign-in), so it says only that it didn't
 * run. `where` is the copy the run was in, for a test that runs in copies
 * (the shared run as `{}`), and absent for one that doesn't, whose wording
 * is what it was before copies. A failure in another run than the waiting
 * one, such as the shared run for a test in its own copy, says where it
 * was. The one wording, for the stored result, the run's own result and
 * its skip records.
 */
export function notStartedMessage(where: Partial<CopyRef> | undefined, testName: string, blockedBy: readonly FailedRun[] = []): string {
  const place = where ? ` in ${copyLabel(where, testName)}` : ''
  if (blockedBy.length === 0) return `Didn't run${place}.`
  // A test with no copies has only the shared run, so nothing is elsewhere.
  const elsewhere = (b: FailedRun) => where !== undefined && b.copy !== where.copy
  const failed = blockedBy.some(elsewhere)
    ? blockedBy.map(b => `"${b.title}" failed${elsewhere(b) ? ` in ${copyLabel(b, testName)}` : ''}`).join(' and ')
    : `${blockedBy.map(b => `"${b.title}"`).join(' and ')} failed`
  return `Didn't run${place} because ${failed}, and this test needs ${blockedBy.length === 1 ? 'it' : 'them'} to pass first.`
}

/**
 * The tests a run in one project was waiting for: the ones that failed in
 * the projects it depends on, links of links included, each once, nearest
 * first. `dependsOn` gives a project's dependencies, as Playwright ran
 * them, and `failedIn` the tests that failed in a project, each with the
 * copy it ran in. The walk stops
 * at a sign-in step's project (`isSignIn`, from its metadata, whatever it is
 * named): a failed sign-in is reported its own way, so it is never named as
 * a test a run waited for. The one rule for both stores:
 * the reporter at the end of a pass, and the run's results and skip
 * records read from the report (`readRunOutcomes`).
 *
 * Not `walkChain`, which walks saved test links in domain/: this walks
 * Playwright's projects, the graph the reporter can see, and this layer
 * can't import domain/.
 */
export function failuresBefore(
  project: string,
  dependsOn: (project: string) => readonly string[] | undefined,
  failedIn: (project: string) => readonly FailedRun[] | undefined,
  isSignIn: (project: string) => boolean,
): FailedRun[] {
  const seen = new Set<string>()
  const found = new Map<string, FailedRun>()
  let frontier = [...(dependsOn(project) ?? [])]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const p of frontier) {
      if (seen.has(p) || isSignIn(p)) continue
      seen.add(p)
      for (const f of failedIn(p) ?? []) {
        const key = `${f.copy ?? ''}\u0000${f.title}`
        if (!found.has(key)) found.set(key, f)
      }
      next.push(...(dependsOn(p) ?? []))
    }
    frontier = next
  }
  return [...found.values()]
}
