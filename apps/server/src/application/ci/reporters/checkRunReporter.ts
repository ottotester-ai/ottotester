/**
 * GitHub Check Run reporter.
 *
 * Two-step posting against the provider's Check Run API:
 *
 *   1. `onRunStart` — POST a Check Run with `status: 'in_progress'`
 *      at run-start, then stamp the returned numeric id on the
 *      `TestRun.externalCheckRunId` so terminal + webhook paths can
 *      find it later.
 *   2. `dispatch` — PATCH that Check Run at terminal with the final
 *      `conclusion`, refreshed `output`, and (on failure) the action
 *      buttons that surface re-run controls in the provider UI.
 *
 * Vendor isolation: the `@octokit/rest` import lives in
 * `infrastructure/github/githubApiClient.ts` only — this reporter
 * talks to `createCheckRun` / `updateCheckRun`, which return / accept
 * the neutral shapes (`CreateCheckRunInput`, `CheckRunAction`, …).
 * Customer-facing strings (Check Run title, summary, action labels)
 * stay vendor-neutral: no "Playwright", no "Octokit", no "GitHub
 * App". The wording is "run trace", not "Playwright trace", and this
 * file honors that throughout.
 *
 * Best-effort: every public method catches and logs; failing to post
 * a Check Run never fails the run itself. See the precondition
 * helper for the structured early-return ladder both hooks share.
 *
 * Action buttons:
 *   - "Re-run failed only" appears when `summary.failed > 0`.
 *   - "Re-run all" always appears on failure conclusions.
 *   - Both encode their re-run mode in the `identifier` field that
 *     GitHub echoes back on the `check_run.requested_action` webhook
 *     branch (in `routes/githubIntegration.ts`); the webhook
 *     routes on `RERUN_FAILED_IDENTIFIER` / `RERUN_ALL_IDENTIFIER`.
 */
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import type { GitHubProviderConfig } from '@server/domain/ci/integrations/index.js'
import { setExternalCheckRunId } from '@server/domain/testRuns/runRepository.js'
import {
  createCheckRun,
  updateCheckRun,
  type CheckRunAction,
} from '@server/infrastructure/github/index.js'
import type { Reporter, ReporterPayload, ReporterStartPayload } from './types.js'

/** Stable name shown under the PR's "Checks" tab. Vendor-neutral — no
 * "Playwright", no "OttoTester run by …". Kept as a constant so a
 * future rebrand is a single-line edit. */
const CHECK_RUN_NAME = 'OttoTester'

/** Action identifiers echoed back on the `check_run.requested_action`
 * webhook. The webhook router branches on these to pick the re-run
 * mode. Stable strings — changing them strands existing Check Runs
 * the customer might click days later. */
export const RERUN_FAILED_IDENTIFIER = 'rerun-failed'
export const RERUN_ALL_IDENTIFIER = 'rerun-all'

// ── Precondition resolver ────────────────────────────────────────────────

/** Shape we resolve out of preconditions when the reporter can act.
 * `installationId` + `repoFullName` + `headSha` are the three the API
 * call needs; `null` from `resolvePreconditions` means the reporter
 * should skip silently (caller logs a single line). */
interface ResolvedPreconditions {
  installationId: number
  repoFullName: string
  headSha: string
}

/** Resolve the workspace's GitHub integration + buildMetadata commit
 * anchor for a reporter call. Used by both `onRunStart` and `dispatch`
 * so the early-return ladder lives in one place — adding a new
 * precondition is a one-file change.
 *
 * Returns null when the reporter must skip:
 *   - No GitHub integration registered for the workspace.
 *   - The integration's `providerConfig.installationId` is missing.
 *   - `buildMetadata.repo` or `buildMetadata.commitSha` is absent —
 *     this run was not triggered by a CI event with anchor metadata,
 *     so there's no PR commit to attach a Check Run to.
 *
 * Logging discipline:
 *   - "No integration" / "no installationId" log at warn — these are
 *     genuine misconfigurations the operator flipped the
 *     postCheckRunOnFailure flag without setting up.
 *   - "buildMetadata absent" / "missing commitSha or repo" are
 *     silent — they're the EXPECTED case for in-app and non-CI v1
 *     runs that route through the registry fan-out without
 *     providing CI anchor metadata. Logging them at info level
 *     would create noise on routine traffic.
 *   - Lookup failures (Mongo down, etc.) log at warn. */
async function resolvePreconditions(
  workspaceId: string,
  runId: string,
  buildMetadata: Record<string, unknown> | undefined,
): Promise<ResolvedPreconditions | null> {
  let integration
  try {
    integration = await ciIntegrationsRepo.findOneByWorkspaceAndProvider(workspaceId, 'github')
  } catch (err) {
    console.warn(
      `[checkRunReporter] failed to look up GitHub integration for workspace ${workspaceId} (run ${runId}):`,
      err,
    )
    return null
  }
  if (!integration) {
    console.warn(
      `[checkRunReporter] postCheckRunOnFailure is enabled on the template but workspace ${workspaceId} has no GitHub integration — skipping (run ${runId})`,
    )
    return null
  }
  const providerConfig = integration.providerConfig as GitHubProviderConfig | undefined
  if (!providerConfig?.installationId) {
    console.warn(
      `[checkRunReporter] GitHub integration ${integration._id} has no installationId in providerConfig — skipping (run ${runId})`,
    )
    return null
  }
  // Anchor-missing is silent — this is the expected case for the
  // in-app + non-CI v1 paths that fan out to this reporter without
  // carrying commitSha/repo in buildMetadata.
  if (!buildMetadata) return null
  const repoFullName = typeof buildMetadata.repo === 'string' ? buildMetadata.repo : null
  const headSha = typeof buildMetadata.commitSha === 'string' ? buildMetadata.commitSha : null
  if (!repoFullName || !headSha) return null
  return { installationId: providerConfig.installationId, repoFullName, headSha }
}

// ── Payload builders ─────────────────────────────────────────────────────

/** Conclusions the reporter writes at terminal. Mirrors the GitHub
 * Check Run schema's accepted values for `conclusion` (the subset
 * OttoTester produces — `'neutral'` / `'action_required'` / `'skipped'`
 * / `'stale'` are never emitted). Exported so the test suite can pin
 * the mapping from run status to conclusion. */
export type CheckRunConclusion = 'success' | 'failure' | 'cancelled' | 'timed_out'

/** Map an OttoTester terminal status to the provider's `conclusion`
 * vocabulary. `'canceled'` round-trips, `'failed'` → `'failure'`,
 * `'completed'` → `'success'`. The provider's `'timed_out'` is not
 * currently emitted by the orchestrator (it has no terminal
 * `'timed_out'` status); kept in the union so a future
 * orchestrator state can land without re-shaping this surface. */
export function statusToConclusion(status: 'completed' | 'failed' | 'cancelled'): CheckRunConclusion {
  switch (status) {
    case 'completed': return 'success'
    case 'failed':    return 'failure'
    case 'cancelled': return 'cancelled'
  }
}

/** Compose the title shown on the Check Run page for an in-progress
 * run. The summary names the run id and links back to the run detail
 * page. Strings are vendor-neutral — no "Playwright trace",
 * no "OttoTester run". */
function buildInProgressTitleAndSummary(runUrl: string): { title: string; summary: string } {
  return {
    title: 'Tests running',
    summary: `OttoTester is running tests for this commit. [View live report](${runUrl})`,
  }
}

/** Compose the title + summary for a terminal Check Run, branching on
 * conclusion. */
function buildTerminalTitleAndSummary(
  conclusion: CheckRunConclusion,
  runUrl: string,
  summary: { failed: number; total: number } | undefined,
): { title: string; summary: string } {
  if (conclusion === 'success') {
    const total = summary?.total ?? 0
    const title =
      total > 0
        ? `${total} test${total === 1 ? '' : 's'} passed`
        : 'All tests passed'
    return {
      title,
      summary: `OttoTester finished without failures. [View full report](${runUrl})`,
    }
  }
  if (conclusion === 'cancelled') {
    return {
      title: 'Run canceled',
      summary: `OttoTester run was canceled before it could finish. [View run](${runUrl})`,
    }
  }
  if (conclusion === 'timed_out') {
    return {
      title: 'Run timed out',
      summary: `OttoTester run exceeded its time budget. [View run](${runUrl})`,
    }
  }
  // conclusion === 'failure'
  const failed = summary?.failed ?? 0
  const total = summary?.total ?? 0
  const title =
    total > 0
      ? `${failed} of ${total} test${total === 1 ? '' : 's'} failed`
      : 'Run terminated with failure'
  const summaryText =
    total > 0
      ? `OttoTester detected ${failed} failing test${failed === 1 ? '' : 's'}. [View full report](${runUrl})`
      : `OttoTester run terminated in failure. [View full report](${runUrl})`
  return { title, summary: summaryText }
}

/** Build the action buttons shown on a failure Check Run.
 *
 * "Re-run failed only" appears only when `failed > 0` — re-running
 * an empty failed set is a no-op the customer would have to think
 * about. "Re-run all" always appears on failure. Vendor-neutral
 * labels. */
function buildFailureActions(summary: { failed: number } | undefined): CheckRunAction[] {
  const actions: CheckRunAction[] = []
  if ((summary?.failed ?? 0) > 0) {
    actions.push({
      identifier: RERUN_FAILED_IDENTIFIER,
      label: 'Re-run failed only',
      description: 'Re-run only the tests that failed',
    })
  }
  actions.push({
    identifier: RERUN_ALL_IDENTIFIER,
    label: 'Re-run all',
    description: 'Re-run every test in this run',
  })
  return actions
}

// ── Public helpers (exported for tests) ──────────────────────────────────

/** Shape returned by `buildCheckRunPayload` for terminal runs.
 * Exported so unit tests can pin the payload assembly without
 * exercising the API call. Kept in lock-step with the
 * `UpdateCheckRunInput` shape from the GitHub API client wrapper —
 * the reporter's `dispatch` does the actual `repoFullName` /
 * `headSha` threading. */
export interface CheckRunPayload {
  /** GitHub `{owner}/{repo}` slug from `buildMetadata.repo`. */
  repo: string
  /** The commit SHA the Check Run annotates. */
  headSha: string
  /** Name shown in the GitHub checks UI under the PR. */
  name: string
  /** Mapped from the OttoTester terminal status. */
  conclusion: CheckRunConclusion
  /** OttoTester run URL for the "Details" link in the checks UI. */
  detailsUrl: string
  /** Human-readable summary for the check body. */
  output: { title: string; summary: string }
  /** Action buttons — present on failure conclusions only. */
  actions?: CheckRunAction[]
}

/** Build the terminal Check Run payload. Exported for test assertions
 * (it covers every terminal conclusion + the action buttons).
 * Returns null when the buildMetadata anchor is incomplete
 * — the reporter's `dispatch` short-circuits on null and logs once. */
export function buildCheckRunPayload(payload: ReporterPayload): CheckRunPayload | null {
  const { buildMetadata, runUrl, summary, status } = payload
  if (!buildMetadata) return null

  const repo = typeof buildMetadata.repo === 'string' ? buildMetadata.repo : null
  const headSha = typeof buildMetadata.commitSha === 'string' ? buildMetadata.commitSha : null
  if (!repo || !headSha) return null

  const conclusion = statusToConclusion(status)
  const titleAndSummary = buildTerminalTitleAndSummary(
    conclusion,
    runUrl,
    summary ? { failed: summary.failed, total: summary.total } : undefined,
  )

  // Actions only on failure — neither canceled nor a clean success
  // benefits from a re-run button visible on the Check Run page.
  const actions =
    conclusion === 'failure'
      ? buildFailureActions(summary ? { failed: summary.failed } : undefined)
      : undefined

  return {
    repo,
    headSha,
    name: CHECK_RUN_NAME,
    conclusion,
    detailsUrl: runUrl,
    output: titleAndSummary,
    ...(actions ? { actions } : {}),
  }
}

/** Build the in-progress Check Run create payload. Exported for test
 * assertions. Returns null on the same precondition ladder as
 * `buildCheckRunPayload` — buildMetadata absent or missing
 * commitSha/repo. The reporter's `onRunStart` short-circuits on
 * null. */
export interface InProgressCheckRunPayload {
  repo: string
  headSha: string
  name: string
  detailsUrl: string
  externalId: string
  output: { title: string; summary: string }
}
export function buildInProgressCheckRunPayload(
  payload: ReporterStartPayload,
): InProgressCheckRunPayload | null {
  const { buildMetadata, runUrl, runId } = payload
  if (!buildMetadata) return null
  const repo = typeof buildMetadata.repo === 'string' ? buildMetadata.repo : null
  const headSha = typeof buildMetadata.commitSha === 'string' ? buildMetadata.commitSha : null
  if (!repo || !headSha) return null
  return {
    repo,
    headSha,
    name: CHECK_RUN_NAME,
    detailsUrl: runUrl,
    externalId: runId,
    output: buildInProgressTitleAndSummary(runUrl),
  }
}

// ── Reporter ─────────────────────────────────────────────────────────────

export const checkRunReporter: Reporter = {
  name: 'checkRun',

  /** Run-start: POST an `in_progress` Check Run and stamp the
   * returned id on the TestRun row. Best-effort — any failure logs
   * and returns. */
  async onRunStart(payload: ReporterStartPayload): Promise<void> {
    const { workspaceId, runId, buildMetadata } = payload

    const preconditions = await resolvePreconditions(workspaceId, runId, buildMetadata)
    if (!preconditions) return

    const inProgress = buildInProgressCheckRunPayload(payload)
    // The same anchor checks resolvePreconditions just made hold here
    // — this null branch is dead with current callers but kept as
    // defense-in-depth in case a future caller bypasses
    // resolvePreconditions.
    if (!inProgress) return

    try {
      const checkRunId = await createCheckRun(preconditions.installationId, {
        repoFullName: preconditions.repoFullName,
        headSha: preconditions.headSha,
        name: inProgress.name,
        status: 'in_progress',
        detailsUrl: inProgress.detailsUrl,
        externalId: inProgress.externalId,
        output: inProgress.output,
      })
      try {
        await setExternalCheckRunId(runId, { provider: 'github', id: checkRunId })
      } catch (err) {
        // Persistence failed but the in-progress Check Run already
        // exists on the PR. The terminal `dispatch` will read back
        // `externalCheckRunId`, find it absent, and skip the PATCH
        // (see the "no externalCheckRunId on run" branch in
        // `dispatch`). Net result: the customer sees a Check Run
        // stuck at "in progress" until they navigate to the
        // OttoTester run detail page. Logging loudly so operators
        // can investigate; a future enhancement could repost the
        // anchor here, but v1 keeps the recovery surface narrow.
        console.warn(
          `[checkRunReporter] failed to persist externalCheckRunId=${checkRunId} on run ${runId} ` +
          `— terminal PATCH will skip and the Check Run will remain in_progress on the PR:`,
          err,
        )
      }
    } catch (err) {
      console.warn(
        `[checkRunReporter] createCheckRun failed for run ${runId} ` +
        `(repo=${preconditions.repoFullName}, sha=${preconditions.headSha.slice(0, 8)}):`,
        err,
      )
    }
  },

  /** Run-terminal: PATCH the Check Run posted at run-start with the
   * final conclusion, refreshed output, and action buttons (on
   * failure). Best-effort — any failure logs and returns.
   *
   * Reads `externalCheckRunId` off the TestRun row to know which
   * Check Run to PATCH. If onRunStart never ran (no integration at
   * the time, anchor metadata absent, transient API failure)
   * `externalCheckRunId` is absent and the reporter skips with a
   * single log. POSTing a NEW Check Run at terminal would be a
   * workable fallback but for v1 we keep behavior simple — the
   * in-progress lifecycle is the customer-visible flow, and partial failures of that flow log
   * loudly so operators can investigate. */
  async dispatch(payload: ReporterPayload): Promise<void> {
    const { workspaceId, runId, buildMetadata } = payload

    const preconditions = await resolvePreconditions(workspaceId, runId, buildMetadata)
    if (!preconditions) return

    const checkRunPayload = buildCheckRunPayload(payload)
    // Same defense-in-depth as `onRunStart` — resolvePreconditions
    // already guaranteed the anchor fields, so this null branch is
    // dead with current callers.
    if (!checkRunPayload) return

    // Look up the Check Run id stamped at run-start. Absent → onRunStart
    // never landed; log and skip.
    let externalCheckRunId: number | null = null
    try {
      const { TestRun } = await import('@server/db/models/TestRun.js')
      const doc = await TestRun.findById(runId)
        .select('externalCheckRunId')
        .lean<{ externalCheckRunId?: { provider: 'github'; id: number } }>()
      const ref = doc?.externalCheckRunId
      if (ref && ref.provider === 'github') {
        externalCheckRunId = ref.id
      }
    } catch (err) {
      console.warn(
        `[checkRunReporter] failed to read externalCheckRunId for run ${runId}:`,
        err,
      )
      return
    }

    if (externalCheckRunId === null) {
      console.log(
        `[checkRunReporter] no externalCheckRunId on run ${runId} — onRunStart never landed; skipping terminal PATCH`,
      )
      return
    }

    try {
      await updateCheckRun(preconditions.installationId, {
        repoFullName: preconditions.repoFullName,
        checkRunId: externalCheckRunId,
        status: 'completed',
        conclusion: checkRunPayload.conclusion,
        output: checkRunPayload.output,
        ...(checkRunPayload.actions ? { actions: checkRunPayload.actions } : {}),
      })
    } catch (err) {
      console.warn(
        `[checkRunReporter] updateCheckRun failed for run ${runId} ` +
        `(checkRunId=${externalCheckRunId}, repo=${preconditions.repoFullName}):`,
        err,
      )
    }
  },
}
