/**
 * Candidate-grading dispatcher — thin per-channel wrapper around the
 * generic outbox dispatcher.
 *
 * Same shape as `dispatcher.ts` next door. The loop mechanics (claim →
 * dispatch → settle, reentrancy guard, batched-claim cap) live in
 * `@server/application/outbox/index.js`; this file owns only the
 * grading channel's configuration:
 *
 *   - which outbox to drain (`candidateGradingOutboxRepository`)
 *   - which transport is wired (`candidateGradingTransport`)
 *   - the backoff curve and the env flags + log label
 *
 * **Its own loop is the point.** The generic dispatcher's reentrancy
 * guard is per label, so a channel runs one job at a time. Grading
 * shared the proposing channel's loop until now, which meant a second
 * document could not start being proposed until the first had finished
 * being graded. A separate label gives grading its own guard, so a
 * grade running for minutes no longer holds up the next proposal.
 *
 * Boot wiring: `startCandidateGradingDispatcher()` is called from the
 * server's `server.listen` callback beside the proposer one. Idempotent.
 *
 * Disabled-flag: `CANDIDATE_GRADING_DISPATCH_ENABLED=false` skips the
 * interval start. Rows still enqueue while it is off and are worked when
 * it is turned back on, which is what the proposer channel's flag
 * already means; nothing about the flag discards work.
 */
import { candidateGradingOutboxRepository } from '@server/domain/candidateTests/candidateGradingOutboxRepository.js'
import type { CandidateGradingOutboxRow } from '@server/db/models/CandidateGradingOutbox.js'
import {
  startDispatcher,
  _stopAllDispatchersForTests,
  type Transport,
} from '@server/application/outbox/index.js'
import { candidateGradingTransport } from './gradingTransport.js'

/** Default dispatcher poll interval (ms). Tunable via
 * `CANDIDATE_GRADING_POLL_INTERVAL_SECONDS` without a deploy. Same
 * bounds and fallback behavior as the proposer channel, so an operator
 * learns one convention rather than two. */
const DEFAULT_POLL_INTERVAL_MS = 5_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 5 * 60 * 1_000

/** Exported for unit test. Pure function of `process.env`. */
export function resolveGradingPollIntervalMs(): number {
  const raw = process.env.CANDIDATE_GRADING_POLL_INTERVAL_SECONDS
  if (!raw) return DEFAULT_POLL_INTERVAL_MS
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS
  const ms = Math.round(parsed * 1000)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, ms))
}

/** Backoff schedule on transient failure. The same ~3h window the
 * proposing channel uses: a judge failing on a rate limit resolves in
 * seconds to minutes, and one still failing hours later is bad input
 * heading for the dead-letter state via MAX_DELIVERY_ATTEMPTS. */
const BACKOFF_SECONDS = [30, 120, 600, 1_800, 7_200] as const

const LABEL = 'candidateGrading'

/** Transport-lookup closure. One transport on this channel. */
function getTransport(name: string): Transport<CandidateGradingOutboxRow> | undefined {
  return name === candidateGradingTransport.name ? candidateGradingTransport : undefined
}

/** Start the poll loop. Idempotent — the generic dispatcher is keyed by
 * label, so calling twice does not start a second interval. */
export function startCandidateGradingDispatcher(): void {
  const enabled = process.env.CANDIDATE_GRADING_DISPATCH_ENABLED !== 'false'
  startDispatcher<CandidateGradingOutboxRow>({
    label: LABEL,
    outbox: candidateGradingOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: resolveGradingPollIntervalMs(),
    enabled,
  })
}

/** Test-only: stop the interval so a test process exits cleanly. */
export function _stopCandidateGradingDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}
