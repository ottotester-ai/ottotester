/**
 * Slack notification dispatcher — thin per-channel wrapper around the
 * generic outbox dispatcher (`application/outbox`).
 *
 * Mirrors `dispatcher.ts` (the notification-channel dispatcher) but
 * drains the Slack outbox instead and registers only the Slack
 * transport. Two dispatchers run side-by-side at boot:
 *   - the notification dispatcher, draining `NotificationOutbox` rows
 *     into the per-user `email` + `inApp` transports;
 *   - this one, draining `SlackOutbox` rows into the per-channel
 *     `slack` transport.
 *
 * They are kept apart because the row shape and recipient resolution
 * are fundamentally different (per-user vs per-channel). Sharing the
 * notification outbox would mean shoehorning `integrationId` onto
 * every notification row.
 *
 * The backoff curve is wider than the notification channel's because
 * Slack's `Retry-After` for rate-limit errors can ask for several
 * minutes; a 30s/2m/10m curve covers most Slack reactive behaviors
 * without piling up retries when Slack returns its own backoff hint.
 */
import type { SlackOutboxRow } from '@server/db/models/SlackOutbox.js'
import * as slackOutboxRepo from '@server/domain/slack/outbox/index.js'
import type { MarkFailedOutcome } from '@server/domain/outbox/index.js'
import {
  startDispatcher,
  dispatchOne as genericDispatchOne,
  type Transport,
} from '@server/application/outbox/index.js'
import { slackTransport } from './transports/slack.js'

/** Slack channel backoff schedule. Indexed by attempts-before-bump.
 * Curve sized for Slack's typical rate-limit + transient-error
 * windows: 30s starting backoff so a quick recovery is fast, ramping
 * to 30 minutes by the fifth attempt (covers most transient Slack
 * outages without overwhelming the dispatcher with churn). */
const BACKOFF_SECONDS = [30, 120, 600, 1_800, 1_800] as const

const LABEL = 'slack'

/** Default poll interval. The Slack outbox sees less volume than the
 * notification outbox (one row per matching channel × event, vs one
 * row per user × event × transport), so a 10s interval is plenty —
 * Slack still feels real-time at that cadence. */
const DEFAULT_POLL_INTERVAL_MS = 10_000

function getTransport(name: string): Transport<SlackOutboxRow> | undefined {
  if (name === 'slack') return slackTransport
  return undefined
}

/** Start the Slack outbox poll loop. Idempotent (same `label` as a
 * prior start is a no-op). Gated by `SLACK_DISPATCH_ENABLED` —
 * positive-default per the repo's env-flag convention. */
export function startSlackDispatcher(): void {
  const enabled = process.env.SLACK_DISPATCH_ENABLED !== 'false'
  startDispatcher<SlackOutboxRow>({
    label: LABEL,
    outbox: slackOutboxRepo,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    enabled,
  })
}

/** Dispatch a single Slack outbox row. Exported so tests can drive a
 * row through the transport without waiting on the interval. */
export async function dispatchOne(
  row: SlackOutboxRow,
): Promise<'sent' | 'dead' | 'continue' | 'deferred' | MarkFailedOutcome> {
  return genericDispatchOne<SlackOutboxRow>(row, {
    outbox: slackOutboxRepo,
    getTransport,
    backoffSeconds: BACKOFF_SECONDS,
  })
}
