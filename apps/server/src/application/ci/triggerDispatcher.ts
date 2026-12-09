/**
 * triggerDispatcher — dispatch matched TriggerRules into OttoTester
 * runs.
 *
 * Layer: application/ci — orchestration, NOT infrastructure. Calls
 * domain repositories, the existing buildRunRequest builder, the
 * admission gate, and the orchestrator. Does NOT import from routes.
 *
 * Architecture seams (ADR 0018):
 *
 *   - Operates on `AnyTriggerRule[]` (matched rules) + `MatchableEvent`
 *     (normalized provider-agnostic event). NEVER on raw GitHub payloads.
 *     GitLab's future webhook handler normalizes its payload into a
 *     `MatchableEvent` and calls `dispatchMatchedRules` — no changes here.
 *
 *   - `MatchableEvent` contains ONLY universal fields that every
 *     provider's webhook can populate. NO `prNumber` on base (GitHub
 *     calls it "PR number", GitLab calls it "MR IID" — both land as
 *     `pullRequestNumber?` on the universal type).
 *
 * Dedupe (Q4 from design conversation, ADR 0018):
 *
 *   In-process cache keyed on `(templateId, sha)`. Entries expire after
 *   `DEDUPE_WINDOW_MS` (30 s). A burst of matching rules for the same
 *   sha + template fires the run at most once within the window. No UI
 *   surface — pure runtime behavior. The cache is per-process; it does
 *   not survive a restart, but that is acceptable for the short window.
 *
 * Error handling:
 *
 *   Each rule dispatch is best-effort: failures are logged and skipped
 *   so a bad rule doesn't block the others. This matches the pattern
 *   established in `onRunTerminal`.
 */

import { randomUUID } from 'crypto'
import {
  buildRunRequest,
  TriggerInputError,
} from '@server/application/runs/buildRunRequest.js'
import {
  admitRun,
  PlanError,
} from '@server/application/runs/admissionGate.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { outcomesForRun } from '@server/domain/testExecutions/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { isFailing } from '@server/application/testReporting/index.js'
import { isFixtureTestFile } from '@server/infrastructure/playwright/fixtureFilter.js'
import { startTestRun } from '@server/application/pipeline/orchestrator.js'
import { dedupeAndWarn, summarizeResults } from '@server/application/pipeline/resultDedup.js'
import {
  onRunStart,
  onRunTerminal,
  type FailingTestSummary,
  type RunSummary,
} from '@server/application/ci/triggerHook.js'
import type { AnyTriggerRule } from '@server/domain/triggerRules/triggerRuleRepository.js'
import { runPageUrl } from '@server/infrastructure/web/frontendUrl.js'

// ── MatchableEvent ─────────────────────────────────────────────

/**
 * Provider-agnostic event shape produced by each webhook receiver.
 *
 * These are the ONLY fields that survive the provider boundary into
 * the dispatcher. Every field here must be populatable by every
 * provider's webhook payload without invention of dummy values.
 *
 * Fields:
 *   `provider`           — discriminator; matches TriggerRule.provider
 *   `repoIdentifier`     — provider-canonical repo string
 *   `branch`             — branch the deployment was created from
 *                           (derived from `deployment.ref` for the
 *                           GitHub deployment_status event)
 *   `sha`                — commit SHA for Check Run attribution
 *   `environment?`       — deployment environment label
 *                           (`"Preview"` / `"Production"` / custom);
 *                           absent only for event types that don't carry
 *                           one (none today; reserved for future).
 *   `environmentUrl?`    — URL the deploy platform actually deployed to.
 *                           When present, the dispatcher OVERRIDES the
 *                           variant's static `targetUrl` with this for
 *                           the single run; the variant's persisted URL
 *                           is untouched. The whole point:
 *                           tests run against the PR's deployed code,
 *                           not the customer's stale dev environment.
 *
 * Why NOT on the base:
 *   - No `prSubEvent` / `action` — those went away with the push and
 *     pull_request branches. Future event types that need
 *     additional matching dimensions extend `FindMatchesInput` (which
 *     is the matcher boundary) rather than this shape (which is the
 *     dispatcher boundary).
 */
export interface MatchableEvent {
  provider: 'github' | 'gitlab' | 'azureDevOps' | 'bitbucket'
  repoIdentifier: string
  branch: string
  sha: string
  environment?: string
  environmentUrl?: string
}

// ── Dedupe cache ───────────────────────────────────────────────

/** How long a (templateId, sha) key is held in the dedupe cache.
 * 30 s is enough to swallow burst deliveries within a single webhook
 * event (GitHub sometimes retries a delivery within seconds). ADR 0018
 * Q4: "in a short window" — 30 s is the locked choice. */
const DEDUPE_WINDOW_MS = 30_000

/** In-process dedupe map. Key: `${templateId}:${sha}`. Value:
 * the epoch ms when the entry expires. */
const dedupeCache = new Map<string, number>()

/** Returns true if this (templateId, sha) was already dispatched
 * within the last DEDUPE_WINDOW_MS. Records it if not. */
function checkAndRecordDedupe(templateId: string, sha: string): boolean {
  const key = `${templateId}:${sha}`
  const now = Date.now()
  const expiry = dedupeCache.get(key)
  if (expiry !== undefined && expiry > now) {
    return true // already dispatched within the window
  }
  dedupeCache.set(key, now + DEDUPE_WINDOW_MS)
  // Lazily evict expired entries to avoid unbounded growth.
  // Only scan on insert — amortized O(1) over normal usage.
  if (dedupeCache.size > 10_000) {
    for (const [k, exp] of dedupeCache.entries()) {
      if (exp <= now) dedupeCache.delete(k)
    }
  }
  return false
}

// ── Test-only export ───────────────────────────────────────────

/** Clear the dedupe cache. Production callers never use this —
 * it exists so tests can reset state between cases. */
export function _clearDedupeCacheForTests(): void {
  dedupeCache.clear()
}

// ── Dispatcher ─────────────────────────────────────────────────

/**
 * Dispatch a set of matched TriggerRules as OttoTester runs.
 *
 * For each matched rule (after dedupe):
 *   1. buildRunRequest — loads the template + resolves test-case selection
 *   2. admitRun — plan-capacity + concurrency gate
 *   3. runRepo.create — pre-create the TestRun row
 *   4. startTestRun (fire-and-forget) — kicks off the orchestrator
 *
 * The `buildMetadata` passed to buildRunRequest and then onRunTerminal
 * is populated from the `MatchableEvent` fields. This is the automatic
 * mapping locked in Q6 of the design conversation — no operator config.
 *
 * @param rules   — matched TriggerRule rows from `findMatches`
 * @param event   — normalized event from the webhook receiver
 * @param workspaceId — workspace resolved from the integration record
 */
export async function dispatchMatchedRules(
  rules: AnyTriggerRule[],
  event: MatchableEvent,
  workspaceId: string,
): Promise<void> {
  for (const rule of rules) {
    try {
      await dispatchSingleRule(rule, event, workspaceId)
    } catch (err) {
      // Best-effort: log and continue so a bad rule doesn't block others.
      console.error(
        `[triggerDispatcher] failed to dispatch rule ${rule._id} (template ${rule.templateId}):`,
        err,
      )
    }
  }
}

/** Dispatch one matched rule as a run. Throws on unrecoverable errors
 * (template not found, admission refused, etc.); caller decides whether
 * to log-and-continue or propagate. */
async function dispatchSingleRule(
  rule: AnyTriggerRule,
  event: MatchableEvent,
  workspaceId: string,
): Promise<void> {
  // Dedupe: skip if this (template, sha) was already dispatched recently.
  if (checkAndRecordDedupe(rule.templateId, event.sha)) {
    console.log(
      `[triggerDispatcher] deduped (templateId=${rule.templateId}, sha=${event.sha.slice(0, 8)}) — skipping`,
    )
    return
  }

  // Populate buildMetadata from the MatchableEvent. Automatic mapping
  // (Q6 from the design conversation, ADR 0018 "self-contained payload").
  // Includes the rule attribution; the operator-rerun path
  // skips this `triggeredByRuleId` since there is no rule.
  //
  // `environment` and `environmentUrl`: the deployment_status
  // event surfaces the environment label and the deploy URL. Both flow
  // through buildMetadata so reporters and notifiers downstream can
  // read the environment name + the actual deploy URL without re-
  // examining the source webhook payload.
  const buildMetadata: Record<string, unknown> = {
    provider: event.provider,
    repoIdentifier: event.repoIdentifier,
    branch: event.branch,
    sha: event.sha,
    // For the Check Run reporter: the GitHub repo identifier
    // it expects on `buildMetadata.repo` is the SAME `repoIdentifier`
    // the dispatcher already populates. We also stamp `commitSha`
    // alongside `sha` since the Check Run reporter looks for
    // `buildMetadata.commitSha` — keeping both keys avoids a
    // breaking change on existing webhook payload consumers that
    // already read `sha`.
    repo: event.repoIdentifier,
    commitSha: event.sha,
    triggeredByRuleId: rule._id,
  }
  if (event.environment !== undefined) {
    buildMetadata.environment = event.environment
  }
  if (event.environmentUrl !== undefined) {
    buildMetadata.environmentUrl = event.environmentUrl
  }

  await dispatchTemplateRun({
    templateId: rule.templateId,
    workspaceId,
    buildMetadata,
    // Per-run targetUrl override. When the event carries an
    // `environmentUrl`, the dispatched run targets THAT URL rather than
    // the variant's static `targetUrl`. The variant's persisted URL is
    // untouched — only this single run's request is overridden.
    targetUrlOverride: event.environmentUrl,
    logTag: `rule=${rule._id}, template=${rule.templateId}, sha=${event.sha.slice(0, 8)}`,
    skipReason: (reason) => `[triggerDispatcher] rule ${rule._id} skipped — ${reason}`,
    admissionBlockedReason: (reason) =>
      `[triggerDispatcher] rule ${rule._id} admission blocked: ${reason}`,
    crossTenantReason: (resolvedWs) =>
      `[triggerDispatcher] rule ${rule._id} cross-tenant mismatch: ` +
      `expected workspaceId=${workspaceId} but template resolves to ${resolvedWs} — skipping`,
  })
}

// ── Shared run-launch helper ────────────────────────────────────────────
//
// Extracted from `dispatchSingleRule` so the operator-initiated re-run
// path (`dispatchRerunFromCheckRun`) can reuse the buildRunRequest →
// admit → pre-create → onRunStart → startTestRun → onRunTerminal glue
// without duplicating it. The variation between the two call sites
// (rule attribution vs operator attribution, log labels, optional
// test-case narrowing) is parameterized through `DispatchTemplateRunOptions`.
//
// Per CLAUDE.md's "Refactor for reuse" rule: two call sites with
// 70-90% shared shape → extract into one place, parameterize the
// variation. Same-PR refactor since net change is well under ~75 lines.

interface DispatchTemplateRunOptions {
  templateId: string
  /** Workspace the caller expects the template to resolve to. The
   * helper double-checks template.workspaceId == this and rejects
   * cross-tenant dispatches. */
  workspaceId: string
  /** Threaded through to `buildRunRequest` and `onRunTerminal`. The
   * Check Run reporter reads `commitSha` + `repo` off this
   * object for the in-progress / terminal Check Run posts. */
  buildMetadata: Record<string, unknown>
  /** Per-run override for the dispatched TestRunRequest's `targetUrl`.
   * When set, `buildRunRequest` returns a request pointing at
   * this URL instead of `variant.baseUrl`. The variant's persisted URL
   * is NEVER mutated — the override is scoped to the single run. Used
   * by the deployment_status trigger path so tests hit the URL the
   * deploy platform actually deployed to. `undefined` falls back to
   * the variant's baseUrl (existing behavior). */
  targetUrlOverride?: string
  /** The tests to run in place of the template's selection: the
   * "Re-run failed only" mode's original failures. Passed to
   * `buildRunRequest` as `pinnedTestCaseIds`, so a template edit since
   * the first run cannot veto them, and only tests that still exist in
   * the template's application are run. `undefined` means "run
   * everything the template selects". */
  testCaseIdsOverride?: string[]
  /** Short attribution tag included in the "dispatching run" log
   * line. Carries the caller's identifiers (rule id, originating
   * run id, etc.) for easy grep. */
  logTag: string
  /** Log line for the TriggerInputError skip branch — caller injects
   * its attribution so log output stays self-describing. */
  skipReason: (reason: string) => string
  /** Log line for the admission-block branch. */
  admissionBlockedReason: (reason: string) => string
  /** Log line for the cross-tenant defense-in-depth branch. */
  crossTenantReason: (resolvedWorkspaceId: string) => string
}

async function dispatchTemplateRun(opts: DispatchTemplateRunOptions): Promise<void> {
  const runId = randomUUID()

  let built
  try {
    built = await buildRunRequest(
      runId,
      {
        templateId: opts.templateId,
        buildMetadata: opts.buildMetadata,
        ...(opts.targetUrlOverride !== undefined
          ? { targetUrlOverride: opts.targetUrlOverride }
          : {}),
      },
      // Pinned through the builder, not written over its answer: the
      // builder then skips the template's own selection, which a suite
      // edit, an archived suite or an emptied list since the first run
      // would otherwise veto, and still keeps out tests that no longer
      // exist in the template's application.
      opts.testCaseIdsOverride ? { pinnedTestCaseIds: opts.testCaseIdsOverride } : {},
    )
  } catch (err) {
    if (err instanceof TriggerInputError) {
      console.warn(opts.skipReason(`${err.message} (${err.httpStatus})`))
      return
    }
    throw err
  }

  // Defense-in-depth workspace consistency check (cross-tenant guard).
  if (built.workspaceId !== opts.workspaceId) {
    console.error(opts.crossTenantReason(built.workspaceId))
    return
  }

  // Admission gate — plan-capacity + concurrency check.
  // Classify by template.kind directly (not testCaseIds.length) to
  // avoid misclassifying replay-all as authoring (see the comment in
  // v1/runs.ts on the same issue).
  const runKind = built.template.kind === 'replay' ? 'replay' : 'authoring'
  try {
    await admitRun(built.workspaceId, runKind)
  } catch (err) {
    if (err instanceof PlanError) {
      console.warn(opts.admissionBlockedReason(`${err.message} (${err.code})`))
      return
    }
    throw err
  }

  // Pre-create the TestRun row so the GET endpoint can find it
  // immediately — same pattern as v1/runs.ts.
  //
  // `buildMetadata` is persisted on the row
  // so the operator-initiated re-run path can recover the originating
  // commit SHA + repo and post a fresh Check Run on the same commit.
  // Without persistence the re-run dispatches but the Check Run
  // reporter has no anchor metadata and skips silently, leaving the
  // PR's Checks tab showing the stale failed Check Run.
  const variantId = built.template.variantId!
  const startTime = Date.now()
  await runRepo.create({
    _id: runId,
    workspaceId: built.workspaceId,
    applicationId: built.applicationId,
    variantId,
    templateId: built.template._id,
    testSuiteId: built.suiteId,
    status: 'running',
    results: [],
    startedAt: new Date(),
    buildMetadata: opts.buildMetadata,
    // Trigger-path attribution. The deployment_status webhook
    // path that drives `dispatchTemplateRun` today (rule fire +
    // operator-initiated re-run from a Check Run action) is the only
    // call site, so the value is hard-coded rather than threaded
    // through. A future provider (GitLab pipeline status etc.) would
    // arrive as a distinct value via a parameter on
    // DispatchTemplateRunOptions; refactor when that second call site
    // materializes, not preemptively.
    source: 'github_deployment_status',
  })

  const runUrl = runPageUrl(built.workspaceId, variantId, runId)

  console.log(`[triggerDispatcher] dispatching run ${runId} (${opts.logTag})`)

  // Run-start reporter fan-out. Fires AFTER the TestRun row
  // exists (so reporters can persist `externalCheckRunId` on it) and
  // BEFORE `startTestRun` boots the orchestrator (so the in-progress
  // Check Run appears on the PR before any test executes). Best-
  // effort — any reporter failure here logs but does not abort.
  await onRunStart({
    workspaceId: built.workspaceId,
    runId,
    runUrl,
    buildMetadata: opts.buildMetadata,
    templateId: built.template._id,
    applicationId: built.applicationId,
  }).catch((hookErr) => {
    console.warn(`[triggerDispatcher run ${runId}] onRunStart hook failed:`, hookErr)
  })

  // Fire-and-forget orchestrator call — same pattern as v1/runs.ts.
  void startTestRun(
    built.request,
    built.browserConfig,
    async (progress) => {
      if (progress.status !== 'running') {
        // Only a failed save is passed back: the run then ends on its stopped
        // line and is saved as failed. A reporter's failure isn't the save's.
        let saved = false
        try {
          const dedupedResults = dedupeAndWarn(progress.results, (dupNames) => {
            console.warn(
              `[triggerDispatcher run ${runId}] duplicate result entries collapsed: ${dupNames.join(', ')}`,
            )
          })
          const dedupedSummary = summarizeResults(dedupedResults, progress.summary)
          const persistedDuration = Date.now() - startTime
          await runRepo.updateRunStatus(runId, {
            status: progress.status,
            results: dedupedResults,
            summary: dedupedSummary,
            completedAt: new Date(),
            duration: persistedDuration,
          })
          saved = true

          const failingTests: FailingTestSummary[] = dedupedResults
            .filter(r => r.status === 'failed')
            .map(r => ({
              id: r.id,
              name: r.name,
              category: r.category,
              errorMessage: r.error,
              durationMs: typeof r.duration === 'number' ? r.duration : undefined,
            }))
          const summary: RunSummary | undefined = dedupedSummary
            ? {
                passed: dedupedSummary.passed ?? 0,
                failed: dedupedSummary.failed ?? 0,
                skipped: dedupedSummary.skipped ?? 0,
                total: dedupedSummary.total ?? 0,
              }
            : undefined

          await onRunTerminal({
            workspaceId: built.workspaceId,
            runId,
            runUrl,
            status: progress.status,
            summary,
            failingTests,
            durationMs: persistedDuration,
            buildMetadata: opts.buildMetadata,
            templateId: built.template._id,
            applicationId: built.applicationId,
          }).catch((hookErr) => {
            console.warn(`[triggerDispatcher run ${runId}] onRunTerminal hook failed:`, hookErr)
          })
        } catch (persistErr) {
          console.error(`[triggerDispatcher run ${runId}] persist failed:`, persistErr)
          if (!saved) throw persistErr
        }
      }
    },
    built.workspaceId,
    '', // userId — trigger-fired runs are unattributed (no user session)
  ).catch((err) => {
    console.error(`[triggerDispatcher run ${runId}] orchestrator failed:`, err)
    runRepo
      .updateRunStatus(runId, {
        status: 'failed',
        completedAt: new Date(),
        duration: Date.now() - startTime,
      })
      .catch(() => {})
  })
}

// ── Operator-initiated re-run from a Check Run action ───────────────────

/** Re-run mode requested by the operator via a Check Run action button.
 * `'failed-only'` narrows execution to the test-case ids that failed
 * on the originating run; `'all'` re-runs the template's full
 * resolved selection. Identifier strings match those emitted by the
 * Check Run reporter (`RERUN_FAILED_IDENTIFIER`, `RERUN_ALL_IDENTIFIER`). */
export type RerunMode = 'failed-only' | 'all'

/** The tests that failed in a run, each once, in the order they ran, and
 * how many failing scripts were traced. A run's stored results carry a
 * fresh `id`, not their test's, so this reads the run's execution
 * records instead: each names the script it ran, and the script names
 * its test. Failing means what test reporting counts as failing
 * (`isFailing`); sign-in helpers are left out by their spec file, as the
 * reports do. A spec with several inner tests has one script, so its
 * test appears once however many inner tests failed. A script deleted
 * since (deleting a test deletes its script first) is counted in
 * `scriptsGone`, so the caller reports it with the deleted tests. */
async function failedTestsOfRun(
  workspaceId: string,
  runId: string,
): Promise<{ traced: number; scriptsGone: number; testIds: string[] }> {
  const scriptIds: string[] = []
  for (const o of await outcomesForRun(workspaceId, runId)) {
    if (!o.testScriptId || !isFailing(o.status) || isFixtureTestFile(o.testFile)) continue
    if (!scriptIds.includes(o.testScriptId)) scriptIds.push(o.testScriptId)
  }
  if (scriptIds.length === 0) return { traced: 0, scriptsGone: 0, testIds: [] }
  const testIdByScript = new Map(
    (await testScriptRepo.findByIds(scriptIds)).map((s) => [String(s._id), s.testCaseId] as const),
  )
  const testIds: string[] = []
  let scriptsGone = 0
  for (const id of scriptIds) {
    const testId = testIdByScript.get(id)
    if (!testId) scriptsGone++
    else if (!testIds.includes(testId)) testIds.push(testId)
  }
  return { traced: scriptIds.length, scriptsGone, testIds }
}

/** Dispatch an operator-initiated re-run from a Check Run action click.
 *
 * Resolves the originating TestRun by id (which the webhook handler
 * looked up from the Check Run's stored external id), then dispatches
 * a fresh run from the SAME template. For `'failed-only'`, narrows the
 * test-case set to the failed tests on the originating run. For
 * `'all'`, re-runs the template's full selection.
 *
 * Does NOT route through `findMatches` — the operator already chose the
 * template by clicking the button; matching is redundant and would
 * misclassify this as a rule-fired dispatch in logs and metrics.
 *
 * Best-effort: errors log and return. The webhook handler always 204s
 * regardless of dispatch outcome — failing the webhook would cause
 * GitHub to retry, multiplying re-runs the operator only clicked once. */
export async function dispatchRerunFromCheckRun(
  originatingRunId: string,
  mode: RerunMode,
): Promise<void> {
  let originatingRun
  try {
    originatingRun = await runRepo.findById(originatingRunId)
  } catch (err) {
    console.error(
      `[triggerDispatcher] failed to load originating run ${originatingRunId} for re-run:`,
      err,
    )
    return
  }
  if (!originatingRun) {
    console.warn(
      `[triggerDispatcher] re-run requested for unknown run ${originatingRunId} — skipping`,
    )
    return
  }
  if (!originatingRun.templateId) {
    console.warn(
      `[triggerDispatcher] re-run requested for run ${originatingRunId} with no templateId — skipping`,
    )
    return
  }

  // Narrow to failed-only ids when the operator clicked "Re-run failed only".
  let testCaseIdsOverride: string[] | undefined
  if (mode === 'failed-only') {
    const anyFailed = (originatingRun.results ?? []).some((r) => r.status === 'failed')
    if (!anyFailed) {
      // No failed tests to re-run — log and skip. The action button is
      // hidden by the reporter when failed=0, but a stale Check Run
      // could still surface a click for a run that subsequently
      // healed; the right answer is no-op, not "re-run everything".
      console.warn(
        `[triggerDispatcher] re-run (failed-only) requested for run ${originatingRunId} ` +
        `but no failed tests found — skipping`,
      )
      return
    }
    // Which tests failed, and which of them still exist. A stored
    // result's `id` is a fresh id, not its test's, so the tests are found
    // through the run's execution records (see `failedTestsOfRun`).
    // Existence is checked in the run's application with the same lookup
    // `buildRunRequest` uses for a template's own list. Existence only: a
    // surviving failure taken out of the suite is still re-run, since
    // re-runs are pinned to the original failures (see
    // `dispatchTemplateRun`).
    let failed: { traced: number; scriptsGone: number; testIds: string[] }
    let existing: Set<string>
    try {
      failed = await failedTestsOfRun(originatingRun.workspaceId, originatingRunId)
      existing = new Set(await testCaseRepo.findIdsByApplication(originatingRun.applicationId, failed.testIds))
    } catch (err) {
      console.error(
        `[triggerDispatcher] failed to find the failed tests of run ${originatingRunId} — skipping re-run:`,
        err,
      )
      return
    }
    if (failed.traced === 0) {
      console.warn(
        `[triggerDispatcher] re-run (failed-only) requested for run ${originatingRunId} ` +
        `but none of its failures could be traced to a test — skipping`,
      )
      return
    }
    const stillThere = failed.testIds.filter((id) => existing.has(id))
    if (stillThere.length === 0) {
      console.warn(
        `[triggerDispatcher] re-run (failed-only) requested for run ${originatingRunId} ` +
        `but every failed test has been deleted since — skipping`,
      )
      return
    }
    // Counted by what was actually left out, not by comparing with the
    // script count: two failed scripts of one test become one test, with
    // nothing left out.
    const testsGone = failed.testIds.length - stillThere.length
    if (failed.scriptsGone + testsGone > 0) {
      // Counts by reason only, never names: this line is all an operator
      // gets, and a count is enough to know the re-run was narrowed.
      console.warn(
        `[triggerDispatcher] re-run (failed-only) from run ${originatingRunId} leaves out ` +
        `${failed.scriptsGone + testsGone} failed test(s) deleted since ` +
        `(${failed.scriptsGone} with no script, ${testsGone} with no test)`,
      )
    }
    testCaseIdsOverride = stillThere
  }

  // Build the re-run's buildMetadata by copying the originating run's
  // persisted `buildMetadata` forward so the Check Run reporter can
  // post a fresh Check Run on the same commit; merges re-run
  // attribution (`rerunOf`, `rerunMode`) on top. The merge order
  // matters — `rerunOf` / `rerunMode` win on a key collision so a
  // pathological originating row with those keys can't shadow our
  // attribution.
  //
  // If the originating run has no persisted `buildMetadata` (legacy
  // row from before build metadata was saved, or an in-app / non-CI
  // run that fans out through this code path), fall back to the minimum
  // `{rerunOf, rerunMode}` and log a warning — the new run's Check
  // Run reporter will skip silently for lack of anchor metadata, and
  // the PR Checks tab will not update. Operators get a single log
  // line they can correlate with the silent UX.
  const originatingBuildMetadata =
    (originatingRun.buildMetadata as Record<string, unknown> | undefined) ?? undefined
  if (!originatingBuildMetadata) {
    console.warn(
      `[triggerDispatcher] re-run from ${originatingRunId} has no persisted buildMetadata ` +
      `— Check Run reporter on the new run will skip silently (no anchor commit/repo). ` +
      `Likely a legacy row from before build metadata was saved, or a non-CI originating run.`,
    )
  }
  const buildMetadata: Record<string, unknown> = {
    ...(originatingBuildMetadata ?? {}),
    rerunOf: originatingRunId,
    rerunMode: mode,
  }

  await dispatchTemplateRun({
    templateId: originatingRun.templateId,
    workspaceId: originatingRun.workspaceId,
    buildMetadata,
    testCaseIdsOverride,
    logTag: `rerun=${mode}, originating=${originatingRunId}, template=${originatingRun.templateId}`,
    skipReason: (reason) =>
      `[triggerDispatcher] re-run from ${originatingRunId} skipped — ${reason}`,
    admissionBlockedReason: (reason) =>
      `[triggerDispatcher] re-run from ${originatingRunId} admission blocked: ${reason}`,
    crossTenantReason: (resolvedWs) =>
      `[triggerDispatcher] re-run from ${originatingRunId} cross-tenant mismatch: ` +
      `expected workspaceId=${originatingRun!.workspaceId} but template resolves to ${resolvedWs} — skipping`,
  })
}
