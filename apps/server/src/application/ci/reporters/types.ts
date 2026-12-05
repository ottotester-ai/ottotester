/**
 * Reporter contract for terminal-run fan-out.
 *
 * A Reporter is a named handler that fires when a run reaches terminal
 * state and a template-level flag opts in. The pattern mirrors the
 * `application/notifications/transports/` registry (ADR 0012):
 *
 *   - Two reporters today: `issueTracker` and `checkRun`.
 *   - Future reporters (GitLab, Azure DevOps Check Run, etc.) add a new
 *     registry entry and nothing else changes in `onRunTerminal`.
 *   - Best-effort: `dispatch` never throws. Failures are logged.
 *
 * Reporters differ from webhook transports in that they fire on
 * TEMPLATE FLAGS rather than on workspace integration presence.
 * A template's `createIssueOnFailure: true` opts into the issue-tracker
 * reporter; `postCheckRunOnFailure: true` opts into the Check Run reporter.
 * The webhook fan-out (the existing `onRunTerminal` outbox path) is
 * unchanged and runs first.
 */

/** Payload passed to every reporter's `dispatch`. Carries the run's
 * terminal state, the resolved template kind + flags, and all context
 * the reporter needs to act. */
export interface ReporterPayload {
  /** The workspace the run belongs to. */
  workspaceId: string
  /** The application the run was executed against. */
  applicationId: string
  /** The run id. */
  runId: string
  /** The template id that triggered the run — used to guard reporter
   * dispatch on per-template flags. */
  templateId: string
  /** Terminal status from the orchestrator. */
  status: 'completed' | 'failed' | 'cancelled'
  /** Summary counts, if available. */
  summary?: { passed: number; failed: number; skipped: number; total: number }
  /** Run detail URL, always absolute (`runPageUrl()`). */
  runUrl: string
  /** Build metadata threaded through from the trigger body. A GitHub
   * Check Run reporter reads `buildMetadata.commitSha` + `buildMetadata.repo`
   * from this object. */
  buildMetadata?: Record<string, unknown>
}

/** Payload passed to `Reporter.onRunStart`. Carries the same identity
 * fields as `ReporterPayload` but omits the terminal-only `status` and
 * `summary` — neither exists at run-start, and modeling them as
 * absent would be type-dishonest. `runUrl` and `buildMetadata` are
 * carried because the Check Run reporter needs both at create
 * time: the run URL for the "Details" deep-link, the build metadata
 * for `commitSha` + `repo` to attach the Check Run to. */
export interface ReporterStartPayload {
  workspaceId: string
  applicationId: string
  runId: string
  templateId: string
  runUrl: string
  buildMetadata?: Record<string, unknown>
}

/** A terminal-run reporter. Mirrors the `Transport` contract from
 * `application/notifications/transports/` — `name` is the registry key;
 * `dispatch` does the work and never throws.
 *
 * Two lifecycle hooks today (`onRunStart` serves the two-step Check
 * Run flow):
 *
 *   - `dispatch(payload)` fires on terminal state.
 *   - `onRunStart?(payload)` fires at run-start, BEFORE the orchestrator
 *     boots the test runner. Optional — reporters that only need
 *     terminal state (the issue-tracker reporter today) leave it
 *     undefined, and the dispatch helper short-circuits without
 *     calling them. */
export interface Reporter {
  /** Stable identifier, used as the registry key. */
  readonly name: string
  /** Best-effort dispatch on terminal state. Must not throw —
   * failures are caught and logged by the caller. */
  dispatch(payload: ReporterPayload): Promise<void>
  /** Optional best-effort hook at run-start. Must not throw
   * — failures are caught and logged by the caller. Reporters that
   * have nothing to post at run-start leave this undefined. */
  onRunStart?(payload: ReporterStartPayload): Promise<void>
}
