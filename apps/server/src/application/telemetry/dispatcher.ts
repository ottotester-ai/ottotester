/**
 * The loop that drains the queue, and the one decision it makes.
 *
 * The loop itself is `application/outbox/index.ts` — claiming, leasing,
 * backoff, the delivery cap, orphan recovery after a crash. Six channels
 * already run on it. This file supplies the three things that are this
 * channel's own: whether to run at all, how long to wait between ticks,
 * and what a given answer from the receiver means for the row.
 *
 * **The decision worth reading is criterion 11.** A record the receiver
 * refuses is logged with the reason it gave and never retried unchanged.
 * A refusal is a disagreement about the shape of a record, so the same
 * bytes get the same answer every time and a retry is a loop rather than
 * a repair. An outage is the opposite: the same bytes will very likely
 * work in a minute. `SendResult` splits those two at the point where the
 * status code is still in hand, and this file only has to honor the
 * split.
 *
 * **The setting is checked here as well as at the queue.** Same reason as
 * there: criterion 1 promises an install with telemetry off makes no
 * outbound request to any host of ours, verified by capture. One check
 * would be enough if nothing ever changed; two is what the layered-seam
 * rule in `CLAUDE.md` asks for on a rule that matters.
 */
import {
  startDispatcher,
  dispatchOne as genericDispatchOne,
  _stopAllDispatchersForTests,
  type DispatchOutcome,
  type Transport,
} from '@server/application/outbox/index.js'
import type { MarkFailedOutcome } from '@server/domain/outbox/index.js'
import type { TelemetryOutboxRow } from '@server/db/models/TelemetryOutbox.js'
import {
  TELEMETRY_TRANSPORT_NAME,
  telemetryOutboxRepository,
} from '@server/domain/telemetry/outboxRepository.js'
import { resolveTelemetry } from '@server/domain/telemetry/enabled.js'
import { telemetryIdFor } from '@server/domain/telemetry/telemetryIdRepository.js'
import { sendProposalRecord, sendRunRecord, type SendResult } from '@server/infrastructure/telemetry/sender.js'
import type { RunRecord } from '@server/domain/telemetry/runRecord.js'
import type { ProposalRecord } from '@server/domain/telemetry/proposalRecord.js'

const LABEL = 'telemetry'

/**
 * One tick a minute.
 *
 * Slower than every other channel here, for two reasons that agree.
 * Nothing waits on a measurement, so latency has no cost. And the
 * receiver accepts 120 records a minute from one address while the
 * generic loop claims at most 50 in a tick, so a minute between ticks
 * keeps an install comfortably inside a published limit even when it has
 * a backlog to clear.
 */
const DEFAULT_POLL_INTERVAL_MS = 60_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 60 * 60 * 1_000

export const TELEMETRY_POLL_SETTING = 'TELEMETRY_POLL_INTERVAL_SECONDS'

/** Exported for its test. A pure function of the environment. */
export function resolvePollIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[TELEMETRY_POLL_SETTING]
  if (!raw) return DEFAULT_POLL_INTERVAL_MS
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS
  const ms = Math.round(parsed * 1000)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, ms))
}

/**
 * Backoff on a transient failure, in seconds.
 *
 * Longer and flatter than the notification channel's curve, because
 * nobody is waiting for a measurement and the thing most likely to be
 * wrong is the far end being down for a while. Five attempts across
 * about eight hours, inside the row's seven-day retention, so the
 * retention never expires a row that is still trying.
 */
const BACKOFF_SECONDS = [60, 300, 1_800, 7_200, 21_600] as const

/**
 * Turn the receiver's answer into what should happen to the row.
 *
 * Exported separately from the transport so the mapping can be tested
 * without a queue, a network or a database.
 */
export function outcomeFor(result: SendResult): DispatchOutcome {
  switch (result.kind) {
    case 'accepted':
      return { kind: 'sent' }
    case 'dry-run':
      // Settled rather than left pending. A dry run that put the row
      // back would print the same record on every tick forever, and the
      // log line already says nothing was sent.
      return { kind: 'sent' }
    case 'refused':
      return { kind: 'dead', reason: `refused ${result.status}: ${result.reason}` }
    case 'retry':
      return {
        kind: 'failed',
        reason: result.reason,
        ...(result.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: result.retryAfterSeconds }
          : {}),
      }
  }
}

/**
 * The payload as it may be sent: without the install's own id.
 *
 * A row queued by an older version holds the install's own run id, or the
 * converted proposal key, in its payload as well as on the row. That is how
 * such a row is told apart, since a payload built now carries a random id
 * that is never the row's. Its id is exchanged here, at the one place a
 * record leaves, so the sent log holds the random one too. Both passes of
 * one proposal hold the same key, so they still get one id between them.
 */
async function payloadToSend(row: TelemetryOutboxRow): Promise<Record<string, unknown>> {
  const payload = row.payload as Record<string, unknown>
  if (row.kind === 'proposal') {
    if (!row.proposalId || payload.proposalId !== row.proposalId) return payload
    return { ...payload, proposalId: await telemetryIdFor('proposal', row.proposalId) }
  }
  if (!row.runId || payload.runId !== row.runId) return payload
  return { ...payload, runId: await telemetryIdFor('run', row.runId) }
}

export const telemetryTransport: Transport<TelemetryOutboxRow> = {
  name: TELEMETRY_TRANSPORT_NAME,
  async dispatch(row) {
    // The payload was built by `runRecord.ts` or `proposalRecord.ts` and
    // stored untouched, so this is the record rather than a shape to
    // rebuild. Nothing between the builder and here may add a field,
    // which is what makes the allowlist there sufficient. Only an older
    // row's id is exchanged (`payloadToSend`). A row with no kind predates
    // proposal records and is a run.
    const payload = await payloadToSend(row)
    if (row.kind === 'proposal') {
      return outcomeFor(await sendProposalRecord(payload as unknown as ProposalRecord))
    }
    return outcomeFor(await sendRunRecord(payload as unknown as RunRecord))
  },
}

function getTransport(name: string): Transport<TelemetryOutboxRow> | undefined {
  return name === telemetryTransport.name ? telemetryTransport : undefined
}

/**
 * Start the loop. Idempotent: a second call does not start a second
 * interval.
 *
 * An install with telemetry off wires the transport but never starts the
 * interval, so a test can still drive `dispatchOne` directly while
 * nothing leaves on its own.
 */
export function startTelemetryDispatcher(env: NodeJS.ProcessEnv = process.env): void {
  const telemetry = resolveTelemetry(env)
  if (!telemetry.enabled) {
    console.log(`[${LABEL}] not sending: ${telemetry.reason}`)
  }
  startDispatcher<TelemetryOutboxRow>({
    label: LABEL,
    outbox: telemetryOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: resolvePollIntervalMs(env),
    enabled: telemetry.enabled,
  })
}

/** Test-only: stop the interval so a test process exits cleanly. */
export function _stopTelemetryDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}

/** Dispatch a single row, for tests and for a manual drain. */
export async function dispatchOne(
  row: TelemetryOutboxRow,
): Promise<'sent' | 'dead' | 'continue' | 'deferred' | MarkFailedOutcome> {
  return genericDispatchOne<TelemetryOutboxRow>(row, {
    outbox: telemetryOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
  })
}
