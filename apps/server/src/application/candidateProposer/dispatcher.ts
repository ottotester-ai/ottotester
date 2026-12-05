/**
 * Candidate-proposer dispatcher — thin per-channel wrapper around
 * the generic outbox dispatcher (`application/outbox/`).
 *
 * Mirrors `application/notifications/dispatcher.ts`'s shape — the
 * loop mechanics (claim → dispatch → settle, reentrancy guard,
 * batched-claim cap, transport-error handling) live in
 * `@server/application/outbox/index.js`. This file owns only the
 * candidate-proposer channel's configuration:
 *
 *   - which outbox to drain (`candidateProposalOutboxRepository`)
 *   - which transports are wired (`candidateProposerTransport`)
 *   - the exponential backoff curve (~3h max window — proposer
 *     jobs are intentionally throttled so a misbehaving model or a
 *     transient rate-limit doesn't burn budget on rapid retries)
 *   - the env flags + log label
 *
 * Boot wiring: `startCandidateProposerDispatcher()` is called from
 * the server's `server.listen` callback alongside the other interval
 * workers. Idempotent — module reloads (e.g. tsx watch in dev) won't
 * double-start the timer.
 *
 * Disabled-flag: `CANDIDATE_PROPOSER_DISPATCH_ENABLED=false` skips
 * the interval start (registry still populates so tests can poke
 * `dispatchOne` directly). Positive-default naming per the repo's
 * env-flag convention.
 */
import {
  candidateProposalOutboxRepository,
  CANDIDATE_PROPOSER_RETRY_SECONDS,
} from '@server/domain/candidateTests/candidateProposalOutboxRepository.js'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'
import type { MarkFailedOutcome } from '@server/domain/outbox/index.js'
import {
  startDispatcher,
  dispatchOne as genericDispatchOne,
  _stopAllDispatchersForTests,
  type Transport,
} from '@server/application/outbox/index.js'
import { candidateProposerTransport } from './transport.js'

/** Default dispatcher poll interval (ms). Tunable via
 * `CANDIDATE_PROPOSER_POLL_INTERVAL_SECONDS` without a deploy.
 * Bounds: 1 s lower (anything tighter doesn't help — Mongo latency
 * dominates), 5 min upper (past that the queue feels indefinitely
 * stalled to a watching operator). Invalid values fall back to the
 * default. */
const DEFAULT_POLL_INTERVAL_MS = 5_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 5 * 60 * 1_000

/** Exported for unit test. Pure function of `process.env`. */
export function resolvePollIntervalMs(): number {
  const raw = process.env.CANDIDATE_PROPOSER_POLL_INTERVAL_SECONDS
  if (!raw) return DEFAULT_POLL_INTERVAL_MS
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS
  const ms = Math.round(parsed * 1000)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, ms))
}

/** Wait before each retry on a transient failure. A document read gets
 * two tries, the second 2 minutes after the first; see
 * `CANDIDATE_PROPOSER_RETRY_SECONDS` and `CANDIDATE_PROPOSER_MAX_ATTEMPTS`.
 * The dispatcher consults this on every `failed` outcome that omits its
 * own `retryAfterSeconds`. */
const BACKOFF_SECONDS = CANDIDATE_PROPOSER_RETRY_SECONDS

const LABEL = 'candidateProposer'

/** Transport-lookup closure. The candidate-proposer channel ships
 * exactly one transport today (`'candidate-proposer'`); the lookup
 * returns that one or undefined for any other name. */
function getTransport(name: string): Transport<CandidateProposalOutboxRow> | undefined {
  return name === candidateProposerTransport.name ? candidateProposerTransport : undefined
}

/** Start the poll loop. Idempotent — calling twice does NOT start a
 * second interval (the generic dispatcher is keyed by label).
 * Called from the server boot path alongside the other channel
 * dispatchers. */
export function startCandidateProposerDispatcher(): void {
  const enabled = process.env.CANDIDATE_PROPOSER_DISPATCH_ENABLED !== 'false'
  startDispatcher<CandidateProposalOutboxRow>({
    label: LABEL,
    outbox: candidateProposalOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: resolvePollIntervalMs(),
    enabled,
  })
}

/** Test-only: stop the interval so a test process exits cleanly.
 * Production never calls this; the dispatcher runs for the life of
 * the server. */
export function _stopCandidateProposerDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}

/** Dispatch a single outbox row. Exported so tests can drive it
 * directly without waiting on the interval. Returns the settlement
 * outcome so tests can assert on it. */
export async function dispatchOne(
  row: CandidateProposalOutboxRow,
): Promise<'sent' | 'dead' | 'continue' | 'deferred' | MarkFailedOutcome> {
  return genericDispatchOne<CandidateProposalOutboxRow>(row, {
    outbox: candidateProposalOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
  })
}
