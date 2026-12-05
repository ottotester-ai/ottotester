/**
 * Call-charge lookup dispatcher — thin per-channel wrapper around the
 * generic outbox dispatcher.
 *
 * Same shape as the candidate-grading dispatcher. The loop mechanics live
 * in `@server/application/outbox/index.js`; this file owns only the
 * channel's configuration: which outbox, which transport, the backoff, the
 * flag and the log label.
 *
 * Boot wiring: `startCallChargeLookupDispatcher()` is called from the
 * server's `server.listen` callback. Idempotent.
 *
 * `CALL_CHARGE_LOOKUP_ENABLED=false` skips the interval. Lookups still
 * queue while it is off and are asked when it is back on, though one queued
 * more than 30 minutes earlier that is still not final is then recorded as
 * "charge unknown" on its first ask.
 */
import { callChargeLookupOutboxRepository } from '@server/domain/spend/callChargeLookupOutboxRepository.js'
import type { CallChargeLookupOutboxRow } from '@server/db/models/CallChargeLookupOutbox.js'
import {
  startDispatcher,
  _stopAllDispatchersForTests,
  type Transport,
} from '@server/application/outbox/index.js'
import { callChargeLookupTransport } from './callChargeLookup.js'

/** Poll interval. Not tunable: a lookup is a small read on a schedule of
 * its own (asked again a minute later), so the poll only bounds how soon a
 * newly queued one is first asked. */
const POLL_INTERVAL_MS = 10_000

/** Backoff on a failed ask (the gateway down, a 5xx, a contended write).
 * Short, because the useful window is the 30 minutes the transport gives a
 * call, and five failures in a row is then a real outage for the dead-letter
 * state to show. */
const BACKOFF_SECONDS = [30, 60, 120, 300, 600] as const

const LABEL = 'callChargeLookup'

function getTransport(name: string): Transport<CallChargeLookupOutboxRow> | undefined {
  return name === callChargeLookupTransport.name ? callChargeLookupTransport : undefined
}

/** Start the poll loop. Idempotent: the generic dispatcher is keyed by
 * label, so a second call does not start a second interval. */
export function startCallChargeLookupDispatcher(): void {
  startDispatcher<CallChargeLookupOutboxRow>({
    label: LABEL,
    outbox: callChargeLookupOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: POLL_INTERVAL_MS,
    enabled: process.env.CALL_CHARGE_LOOKUP_ENABLED !== 'false',
  })
}

/** Test-only: stop the interval so a test process exits cleanly. */
export function _stopCallChargeLookupDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}
