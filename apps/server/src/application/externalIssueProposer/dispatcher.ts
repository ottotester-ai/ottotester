/**
 * External-issue ingest dispatcher — thin per-channel wrapper around the
 * generic outbox dispatcher (`application/outbox/`), mirroring
 * `candidateProposer/dispatcher.ts`.
 *
 * The loop mechanics live in the generic dispatcher; this file owns only
 * the channel config: which outbox to drain, the single transport, the
 * backoff curve, poll interval, env flags, and log label.
 */
import { externalIssueProposalOutboxRepository } from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'
import type { ExternalIssueProposalOutboxRow } from '@server/db/models/ExternalIssueProposalOutbox.js'
import type { MarkFailedOutcome } from '@server/domain/outbox/index.js'
import {
  startDispatcher,
  dispatchOne as genericDispatchOne,
  _stopAllDispatchersForTests,
  type Transport,
} from '@server/application/outbox/index.js'
import { externalIssueProposerTransport } from './transport.js'

const DEFAULT_POLL_INTERVAL_MS = 5_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 5 * 60 * 1_000

/** Exported for unit test. Pure function of `process.env`. */
export function resolvePollIntervalMs(): number {
  const raw = process.env.EXTERNAL_ISSUE_PROPOSER_POLL_INTERVAL_SECONDS
  if (!raw) return DEFAULT_POLL_INTERVAL_MS
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS
  const ms = Math.round(parsed * 1000)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, ms))
}

// Same curve as the proposer channel (~3h window) — Jira/LLM transients
// resolve in seconds-to-minutes; a still-failing job heads to DLQ via
// MAX_DELIVERY_ATTEMPTS. A terminal issue (deleted / bad-creds / unmapped)
// is marked `dead` directly by the transport, bypassing this curve.
const BACKOFF_SECONDS = [30, 120, 600, 1_800, 7_200] as const

const LABEL = 'externalIssueProposer'

function getTransport(name: string): Transport<ExternalIssueProposalOutboxRow> | undefined {
  return name === externalIssueProposerTransport.name ? externalIssueProposerTransport : undefined
}

/** Start the poll loop. Idempotent (keyed by label). Gated by
 * `EXTERNAL_ISSUE_PROPOSER_DISPATCH_ENABLED=false`. */
export function startExternalIssueProposerDispatcher(): void {
  const enabled = process.env.EXTERNAL_ISSUE_PROPOSER_DISPATCH_ENABLED !== 'false'
  startDispatcher<ExternalIssueProposalOutboxRow>({
    label: LABEL,
    outbox: externalIssueProposalOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: resolvePollIntervalMs(),
    enabled,
  })
}

/** Test-only: stop the interval so a test process exits cleanly. */
export function _stopExternalIssueProposerDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}

/** Dispatch a single row directly (tests drive this without the interval). */
export async function dispatchOne(
  row: ExternalIssueProposalOutboxRow,
): Promise<'sent' | 'dead' | 'continue' | 'deferred' | MarkFailedOutcome> {
  return genericDispatchOne<ExternalIssueProposalOutboxRow>(row, {
    outbox: externalIssueProposalOutboxRepository,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
  })
}
