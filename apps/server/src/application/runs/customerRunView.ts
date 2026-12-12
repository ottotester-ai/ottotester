/**
 * Customer-facing shaping of a run's live progress.
 *
 * `TestRunProgress` carries `costCents` — the raw LLM spend in integer cents,
 * added so internal tooling (the eval harness, admin dashboards) could
 * read a run's cost off `GET /api/runs/:runId` without a second round-trip.
 * That number must not reach customers: the customer run view surfaces AI
 * credits instead (a run-log line), never a raw cent cost, and
 * enterprise buyers should not see per-run cent spend at all.
 *
 * The two customer-facing channels — the live WebSocket progress stream and
 * the polled `GET /api/runs/:runId` response for non-superadmins — send the
 * shape this function returns. Superadmin callers (the internal tooling the
 * field exists for) keep `costCents` on the GET route; the route decides who
 * is a superadmin, this function only produces the stripped view.
 *
 * Pure and non-mutating: the in-memory progress object is read elsewhere for
 * cost accounting, so we return a shallow copy rather than deleting on the
 * original.
 */
import type { TestRunProgress } from '@server/types/index.js'
import type { ITestRun } from '@server/domain/testRuns/runRepository.js'
import type { RunDrillDownPayload } from '@server/application/bi/dashboardService.js'

/**
 * A run's cost as the customer sees it: AI credits, at 1 credit per cent of
 * the saved cost, and only where credits are on. The one place that turns a
 * run's cents into credits. The run log's "This run used N AI credits" line
 * and the run's analytics reply both go through it, so the two can't differ.
 *
 * Returns undefined when credits are off, so an install that doesn't bill in
 * credits never shows its raw spend under another name, and when the cost
 * isn't known. A run that cost nothing is 0, which is a real answer. The log
 * line still skips it; the analytics reply sends it.
 */
export function runCreditsUsed(costCents: number | undefined, creditsEnforced: boolean): number | undefined {
  if (!creditsEnforced) return undefined
  if (typeof costCents !== 'number' || !Number.isFinite(costCents) || costCents < 0) return undefined
  return Math.round(costCents)
}

/** The run analytics reply with `creditsUsed` added, which every caller gets. */
export type RunDrillDownWithCredits = RunDrillDownPayload & { creditsUsed?: number }

/** A field holding a cent figure. Every cost field in the run's metrics is
 * named this way (`totalCostCents`, each row's `costCents`, a late charge's
 * `chargeCents`). */
const CENT_FIELD = /Cents$/

/** Remove every cent field, at any depth, from a plain JSON value. */
function dropCentFields(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) dropCentFields(item)
    return
  }
  if (!value || typeof value !== 'object') return
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (CENT_FIELD.test(key)) delete record[key]
    else dropCentFields(record[key])
  }
}

/**
 * The run analytics reply for anyone who is not a global admin: everything
 * but the raw cost. `creditsUsed` stays.
 *
 * Drops every field whose name ends in `Cents`, wherever it sits, rather than
 * a list of known fields. A list would let the next cost field added to the
 * metrics reach customers until someone remembered to add it here. The late
 * charges go too: with their cents gone, all that is left is a supplier's
 * call ids.
 *
 * Works on a plain copy, so the database row the reply was built from is
 * never changed.
 */
export function toCustomerRunDrillDown(payload: RunDrillDownWithCredits): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown> & {
    runMetrics?: Record<string, unknown>
  }
  if (copy.runMetrics) delete copy.runMetrics.lateCharges
  dropCentFields(copy)
  return copy
}

export function toCustomerRunProgress(progress: TestRunProgress): TestRunProgress {
  // Destructure-and-rest rather than clone+delete: `delete` can deoptimize
  // V8's hidden class for the object, and building the rest is cleaner.
  const { costCents: _omit, ...customerSafe } = progress
  void _omit
  return customerSafe
}

/**
 * Customer-facing shaping of a PERSISTED run document.
 *
 * A run no longer saves its cost (it lives on `RunMetrics`, ADR 0039), but
 * runs saved before that still carry an old `costCents` value on disk, and
 * a document read from Mongo keeps fields the schema no longer lists. The
 * in-app run routes (`GET /api/test-runs`, `/:id`, `/by-app/:appId`, plus
 * the write echoes) return the raw document, so the strip stays for as long
 * as old runs exist. We go through the schema's `toObject` transform, which
 * already removes the `subprocessToken` secret. Falls back to a shallow
 * copy if handed a plain (lean) object rather than a hydrated document.
 */
export function toCustomerRun(run: ITestRun): Record<string, unknown> {
  const doc = run as unknown as { toObject?: () => Record<string, unknown> }
  const obj =
    typeof doc.toObject === 'function'
      ? doc.toObject()
      : { ...(run as unknown as Record<string, unknown>) }
  const { costCents: _omit, ...customerSafe } = obj
  void _omit
  return customerSafe
}

/**
 * One socket's live message, and how many of the run's log lines it has had
 * once this is sent. The message carries only the lines after `sent`, and
 * `logsFrom` says which line it starts at, so the page adds them in place
 * (`mergeLiveLogs` in the web app). A new socket starts at 0 and gets every
 * line once.
 *
 * Cut at send time, from the run's whole in-memory log: a message the
 * throttle held back loses nothing, since the next one carries every line
 * since this socket's last. That works because the run's log is only ever
 * added to, in one place (`log()` in the orchestrator), so a line's place
 * in it is its number.
 *
 * Takes the message as the socket will get it (after
 * `toCustomerRunProgress`), so the cut is the last change made to it.
 */
export function liveProgressFrom(progress: TestRunProgress, sent: number): { data: TestRunProgress; sent: number } {
  // A count past the end can't come from this run's log: send it whole.
  const from = sent >= 0 && sent <= progress.logs.length ? sent : 0
  return { data: { ...progress, logs: progress.logs.slice(from), logsFrom: from }, sent: progress.logs.length }
}

/**
 * Something that sends each of a run's sockets its own live message. A
 * socket that asked for new lines only (`wantsNewLines`) gets the progress
 * with only the log lines it hasn't had (`liveProgressFrom`); its count is
 * kept by the socket itself, so a socket that closes takes it along, and a
 * new one starts at 0. Any other socket gets the whole log each time, as
 * before: a page opened before this change replaces its list with each
 * message, so new lines alone would wipe its earlier ones. `sendTo`
 * delivers the text; the caller decides which sockets are open.
 */
export function createLiveProgressSender<Socket extends object>(
  sendTo: (socket: Socket, text: string) => void,
  wantsNewLines: (socket: Socket) => boolean,
): (sockets: Iterable<Socket>, progress: TestRunProgress) => void {
  const sent = new WeakMap<Socket, number>()
  return (sockets, progress) => {
    for (const socket of sockets) {
      if (!wantsNewLines(socket)) {
        sendTo(socket, JSON.stringify({ type: 'progress', data: progress }))
        continue
      }
      const live = liveProgressFrom(progress, sent.get(socket) ?? 0)
      sendTo(socket, JSON.stringify({ type: 'progress', data: live.data }))
      sent.set(socket, live.sent)
    }
  }
}
