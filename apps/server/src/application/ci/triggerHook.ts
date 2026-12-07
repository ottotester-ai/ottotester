/**
 * CI trigger hook — `onRunTerminal()` is called by both trigger routes
 * (the versioned external `POST /api/v1/runs` and the in-app `POST /api/runs`)
 * when a run reaches terminal state. It does two things:
 *
 *   1. **Webhook fan-out.** Enqueues one outbox row per registered `webhook`
 *      CI integration in the run's workspace, building the ADR-0015-canonical
 *      payload shape from the run result.
 *
 *   2. **Reporter dispatch.** When the
 *      triggering run was a REPLAY template with reporter flags set, fires
 *      the corresponding reporters from the registry in `reporters/`:
 *        - `createIssueOnFailure: true` → issues the `issueTracker` reporter
 *          on any terminal failure.
 *        - `postCheckRunOnFailure: true` → calls the `checkRun` reporter.
 *
 * **Best-effort.** Enqueue failures and reporter failures are logged but
 * do not throw — the routes' status persistence runs separately and is
 * unaffected.
 *
 * **Snapshot semantics.** The integration's `callbackUrl` + `secret`
 * are copied onto the outbox row at enqueue time, so a later
 * integration delete/edit doesn't strand an in-flight retry. The
 * per-trigger `callbackUrl` override (set on `POST /api/v1/runs`
 * body) replaces the integration's URL on the row but uses the
 * SAME secret from the workspace's webhook integration — the
 * receiver verifies one canonical signature regardless of which URL
 * delivers.
 *
 * **No integration → no webhook.** If a workspace has no `webhook`
 * provider integration registered, per-trigger overrides are
 * silently ignored (no row enqueued, single log line). Customers
 * register once, then can override URLs per-trigger from then on.
 */
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import * as ciWebhookOutbox from '@server/domain/ci/webhookOutbox/index.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import {
  decryptCiIntegrationSecret,
  type ICiIntegration,
} from '@server/db/models/CiIntegration.js'
import type { WebhookEvent } from '@server/db/models/WebhookOutbox.js'
import { getReporter } from '@server/application/ci/reporters/index.js'
import type {
  ReporterPayload,
  ReporterStartPayload,
} from '@server/application/ci/reporters/index.js'

/** Cap for the `failingTests[]` array in the webhook payload — per
 * the smaller-decisions confirmation in the design dialogue. Larger
 * runs surface only the first N; the receiver pulls full detail via
 * the GET endpoint at `runUrl`. */
const FAILING_TESTS_PAYLOAD_CAP = 50

/** Shape matches `application/runs/ciSummary.ts::CiFailingTest` so
 * webhook payloads and the GET `/api/v1/runs/:id` response carry the
 * same `failingTests[]` entries — receivers can index either source
 * by `id` for cross-reference. */
export interface FailingTestSummary {
  id: string
  name: string
  category?: string
  errorMessage?: string
  durationMs?: number
}

export interface RunSummary {
  passed: number
  failed: number
  skipped: number
  total: number
}

/** Terminal status the orchestrator emits to the v1 progress
 * callback. Mirrors the `TestRunProgress.status` enum exactly so the
 * route's closure can pass through without remapping. */
export type RunTerminalStatus = 'completed' | 'failed' | 'cancelled'

/** Input to `onRunTerminal`. Built by the trigger routes' terminal-state
 * callbacks from the run progress + the per-trigger fields captured
 * in the route closure.
 *
 * `templateId` and `applicationId` are optional for backwards compatibility
 * with callers that do not yet supply them, but both are required for
 * reporter dispatch to fire. When absent, reporter dispatch is silently
 * skipped (webhook fan-out still proceeds normally). */
export interface OnRunTerminalInput {
  workspaceId: string
  runId: string
  /** Canonical run URL for deep-link rendering by the receiver. Always
   * absolute: the caller builds it with `runPageUrl()`, from the install's
   * address in `frontendBaseUrl()`. */
  runUrl: string
  status: RunTerminalStatus
  summary?: RunSummary
  /** Failed-test details; capped at FAILING_TESTS_PAYLOAD_CAP entries
   * in the payload. The full list is always available via the run's
   * GET endpoint. */
  failingTests?: FailingTestSummary[]
  durationMs?: number
  /** Build tag + free-form metadata the CI passed on the trigger
   * POST. Threaded through verbatim. */
  buildTag?: string
  buildMetadata?: Record<string, unknown>
  /** Per-trigger callbackUrl override (from `POST /api/v1/runs`
   * body). When set, REPLACES the integration's stored URL on the
   * outbox row; the secret still comes from the workspace's
   * registered webhook integration. */
  perTriggerCallbackUrl?: string
  /** The RunTemplate id that launched this run. When present,
   * reporter dispatch reads the template's flags to decide which
   * reporters to invoke. Absent → reporter dispatch skipped. */
  templateId?: string
  /** The application id the run executed against. Required by
   * the issue-tracker reporter to look up the application's issue-tracking
   * configuration. */
  applicationId?: string
}

/** Map orchestrator terminal status → ADR-0015 event name.
 * `'completed'` is the orchestrator's success state (per
 * `TestRunProgress.status`); it maps to the customer-facing
 * `run.completed` event. */
function statusToEvent(status: RunTerminalStatus): WebhookEvent {
  switch (status) {
    case 'completed': return 'run.completed'
    case 'failed':    return 'run.failed'
    case 'cancelled': return 'run.cancelled'
  }
}

/** Build the ADR-0015 canonical payload. Channel-payload only — the
 * outbox wrapper carries dispatch state. */
function buildPayload(input: OnRunTerminalInput): Record<string, unknown> {
  const failing = input.failingTests ?? []
  const capped = failing.slice(0, FAILING_TESTS_PAYLOAD_CAP)
  const truncated = failing.length > FAILING_TESTS_PAYLOAD_CAP
  return {
    event: statusToEvent(input.status),
    runId: input.runId,
    runUrl: input.runUrl,
    status: input.status,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(failing.length > 0 ? { failingTests: capped } : {}),
    ...(truncated ? { failingTestsTruncated: true, failingTestsTotal: failing.length } : {}),
    // Per-run cost is no longer emitted to customer webhook receivers;
    // OttoTester measures usage in AI credits and does not expose cent cost.
    ...(typeof input.durationMs === 'number' ? { durationMs: input.durationMs } : {}),
    ...(input.buildTag ? { buildTag: input.buildTag } : {}),
    ...(input.buildMetadata ? { buildMetadata: input.buildMetadata } : {}),
  }
}

/** Dispatch to the reporter registry based on template flags.
 *
 * Only fires for REPLAY templates (kind === 'replay') — generation and
 * resume runs don't carry `createIssueOnFailure` / `postCheckRunOnFailure`
 * fields and don't produce PR-meaningful pass/fail signal.
 *
 * Guards are layered:
 *   - `templateId` missing → skip entirely (backwards-compat callers).
 *   - template not found or not a replay kind → skip silently.
 *   - Flag false → skip that reporter.
 *   - Status !== 'failed' → skip issue-tracker and check-run (they only
 *     fire on failure, not on completion or cancellation).
 *
 * Best-effort: every reporter catch is logged, not thrown. */
async function dispatchReporters(input: OnRunTerminalInput): Promise<void> {
  if (!input.templateId || !input.applicationId) return

  // Only terminal failures trigger the reporters.
  if (input.status !== 'failed') return

  let template
  try {
    template = await runTemplateRepo.findById(input.templateId)
  } catch (err) {
    console.warn(
      '[ci reporters] failed to load template %s for reporter dispatch:', input.templateId,
      err,
    )
    return
  }

  if (!template || template.kind !== 'replay') return

  const reporterPayload: ReporterPayload = {
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    runId: input.runId,
    templateId: input.templateId,
    status: input.status,
    summary: input.summary,
    runUrl: input.runUrl,
    buildMetadata: input.buildMetadata,
  }

  // Issue-tracker reporter.
  if (template.createIssueOnFailure) {
    const reporter = getReporter('issueTracker')
    if (reporter) {
      try {
        await reporter.dispatch(reporterPayload)
      } catch (err) {
        console.warn(
          `[ci reporters] issueTracker reporter threw for run ${input.runId}:`,
          err,
        )
      }
    }
  }

  // GitHub Check Run reporter.
  if (template.postCheckRunOnFailure) {
    const reporter = getReporter('checkRun')
    if (reporter) {
      try {
        await reporter.dispatch(reporterPayload)
      } catch (err) {
        console.warn(
          `[ci reporters] checkRun reporter threw for run ${input.runId}:`,
          err,
        )
      }
    }
  }
}

/** Names of reporters known to the registry that the run-start fan-out
 * iterates. The single source of truth so a new reporter that wants the
 * onRunStart hook adds its name here (one place to edit) — matches the
 * pattern `dispatchReporters` uses for the terminal fan-out (one
 * `if (template.<flag>) { const reporter = getReporter('<name>') }`
 * block per reporter). */
const REPORTER_NAMES_WITH_START_HOOK = ['checkRun'] as const

/** Input to `onRunStart`. Built by the trigger paths' run-start
 * callbacks (the rule dispatcher and the v1 + in-app run routes)
 * after the `running` TestRun row is pre-created but before
 * `startTestRun` is invoked.
 *
 * Carries the same identity fields as `OnRunTerminalInput` minus the
 * terminal-only fields (`status`, `summary`, `failingTests`, …) —
 * those don't exist at run-start. `templateId` + `applicationId`
 * remain optional for backwards-compat with callers that pre-date
 * the start-hook addition; reporter dispatch silently skips when
 * either is absent. */
export interface OnRunStartInput {
  workspaceId: string
  runId: string
  runUrl: string
  buildMetadata?: Record<string, unknown>
  templateId?: string
  applicationId?: string
}

/** Dispatch the run-start hook to every reporter that implements it.
 * Same guard ladder as `dispatchReporters` for the terminal
 * path:
 *   - `templateId` / `applicationId` absent → skip (backwards-compat
 *     callers haven't yet wired the start hook).
 *   - template not found or not a replay kind → skip silently.
 *   - reporter-specific opt-in flag false → skip that reporter.
 *
 * Best-effort: every reporter call's `await` is wrapped in catch +
 * log; an exception in one reporter never blocks the next. */
async function dispatchReportersOnStart(input: OnRunStartInput): Promise<void> {
  if (!input.templateId || !input.applicationId) return

  let template
  try {
    template = await runTemplateRepo.findById(input.templateId)
  } catch (err) {
    console.warn(
      '[ci reporters] failed to load template %s for run-start dispatch:', input.templateId,
      err,
    )
    return
  }

  if (!template || template.kind !== 'replay') return

  const startPayload: ReporterStartPayload = {
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    runId: input.runId,
    templateId: input.templateId,
    runUrl: input.runUrl,
    buildMetadata: input.buildMetadata,
  }

  for (const name of REPORTER_NAMES_WITH_START_HOOK) {
    // Per-reporter opt-in: today the only reporter with an
    // `onRunStart` hook is `checkRun`, gated by
    // `postCheckRunOnFailure`. A future reporter would add its flag
    // check in the same shape.
    if (name === 'checkRun' && !template.postCheckRunOnFailure) continue

    const reporter = getReporter(name)
    if (!reporter || typeof reporter.onRunStart !== 'function') continue
    try {
      await reporter.onRunStart(startPayload)
    } catch (err) {
      console.warn(
        `[ci reporters] ${name} reporter onRunStart threw for run ${input.runId}:`,
        err,
      )
    }
  }
}

/** Fire run-start reporter hooks for a freshly-created run.
 *
 * Called by every trigger path AFTER `runRepo.create(...)` pre-creates
 * the `running` TestRun row and BEFORE `startTestRun(...)` boots the
 * orchestrator. The ordering matters — the Check Run reporter writes
 * `externalCheckRunId` on the TestRun, so the row must exist; and
 * `onRunStart` posts the in-progress Check Run before the first
 * test executes, so the customer sees "Tests running" the moment
 * GitHub processes the PR event.
 *
 * Best-effort — failures are logged, not thrown. The pipeline
 * proceeds regardless. */
export async function onRunStart(input: OnRunStartInput): Promise<void> {
  await dispatchReportersOnStart(input)
}

/** Fan out webhook outbox rows and dispatch template-flag reporters on
 * terminal-state runs. Best-effort — failures logged, not thrown. */
export async function onRunTerminal(input: OnRunTerminalInput): Promise<void> {
  // ── Webhook fan-out ───────────────────────────────────────────────────

  let integrations: ICiIntegration[]
  try {
    integrations = await ciIntegrationsRepo.listByWorkspace(input.workspaceId)
  } catch (err) {
    console.warn(`[ci] failed to list integrations for workspace ${input.workspaceId}:`, err)
    // Continue to reporter dispatch even when the integration list fails —
    // the two surfaces are independent.
    integrations = []
  }

  // A1 only knows the 'webhook' provider; the github/gitlab/azureDevops
  // variants are Phase B/C. Filter so we don't try to enqueue a
  // webhook outbox row against a managed-provider integration that
  // hasn't shipped yet.
  const webhookIntegrations = integrations.filter(i => i.provider === 'webhook')
  if (webhookIntegrations.length === 0) {
    if (input.perTriggerCallbackUrl) {
      console.log(
        `[ci] per-trigger callbackUrl supplied for workspace ${input.workspaceId} but no webhook integration registered — skipping webhook fan-out`,
      )
    }
  } else {
    const payload = buildPayload(input)

    for (const integration of webhookIntegrations) {
      try {
        // `secret` is schema-required for the 'webhook' provider, so a
        // webhook integration always has one — this guard is type-level
        // honesty (the field is optional since managed-provider rows
        // leave it absent) plus defense in depth.
        if (!integration.secret) {
          console.warn(
            `[ci] webhook integration ${integration._id} has no secret — skipping enqueue`,
          )
          continue
        }
        const secret = decryptCiIntegrationSecret(integration.secret)
        const callbackUrl = input.perTriggerCallbackUrl ?? integration.callbackUrl
        if (!callbackUrl) {
          console.warn(
            `[ci] integration ${integration._id} has no callbackUrl and no per-trigger override — skipping enqueue`,
          )
          continue
        }
        await ciWebhookOutbox.enqueue({
          workspaceId: input.workspaceId,
          integrationId: integration._id,
          runId: input.runId,
          event: statusToEvent(input.status),
          callbackUrl,
          secret,
          payload,
        })
      } catch (err) {
        console.warn(
          `[ci] enqueue failed for integration ${integration._id} (run ${input.runId}):`,
          err,
        )
      }
    }
  }

  // ── Reporter dispatch ─────────────────────────────────────────────────

  await dispatchReporters(input)
}
