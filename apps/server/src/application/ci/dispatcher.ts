/**
 * CI webhook dispatcher — thin per-channel wrapper around the generic
 * outbox dispatcher (`application/outbox`). Mirrors the shape of
 * `application/notifications/dispatcher.ts` — only the channel
 * configuration differs.
 *
 * Channel-specific config:
 *   - outbox: ciWebhookOutbox (drains `WebhookOutbox` collection)
 *   - transports: webhook registry (`webhookTransport.ts`)
 *   - backoff curve: ~24h total per ADR 0015 (enterprise CI customers
 *     need a long retry window to absorb receiver-side outages)
 *   - env-flag: `CI_WEBHOOK_DISPATCH_ENABLED` (positive-default)
 *   - poll interval env: `CI_WEBHOOK_POLL_INTERVAL_SECONDS`
 *
 * Boot wiring: `startCiWebhookDispatcher()` is called from the
 * server's `server.listen` callback alongside the notification
 * dispatcher.
 */
import * as ciWebhookOutbox from '@server/domain/ci/webhookOutbox/index.js'
import {
  startDispatcher,
  _stopAllDispatchersForTests,
  type Transport,
} from '@server/application/outbox/index.js'
import type { WebhookOutboxRow } from '@server/db/models/WebhookOutbox.js'
import { getTransport, registerDefaultCiTransports } from './webhookTransport.js'

const DEFAULT_POLL_INTERVAL_MS = 5_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 5 * 60 * 1_000

/** Exported for unit test. Pure function of `process.env`. Mirrors
 * `resolvePollIntervalMs` from the notification dispatcher — same
 * shape, distinct env var so operators can tune the two channels
 * independently. */
export function resolvePollIntervalMs(): number {
  const raw = process.env.CI_WEBHOOK_POLL_INTERVAL_SECONDS
  if (!raw) return DEFAULT_POLL_INTERVAL_MS
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS
  const ms = Math.round(parsed * 1000)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, ms))
}

/** Webhook backoff schedule — ~24h total window per ADR 0015.
 * Indexed by attempts-after-bump. Honors the ADR's recommended curve:
 * [30, 120, 300, 900, 1800, 3600, 7200, 14400, 28800, 43200, 86400].
 * `MAX_DELIVERY_ATTEMPTS=5` (from `domain/outbox`) caps real-world
 * attempts at 5, so only the first 5 entries fire today; the rest
 * exist as headroom for future tuning. */
export const CI_WEBHOOK_BACKOFF_SECONDS = [
  30, 120, 300, 900, 1_800, 3_600, 7_200, 14_400, 28_800, 43_200, 86_400,
] as const

const LABEL = 'ci-webhooks'

function getTransportTyped(name: string): Transport<WebhookOutboxRow> | undefined {
  return getTransport(name)
}

/** Start the poll loop. Idempotent — calling twice does NOT start a
 * second interval (the generic dispatcher is keyed by label). */
export function startCiWebhookDispatcher(): void {
  registerDefaultCiTransports()
  const enabled = process.env.CI_WEBHOOK_DISPATCH_ENABLED !== 'false'
  startDispatcher<WebhookOutboxRow>({
    label: LABEL,
    outbox: ciWebhookOutbox,
    getTransport: getTransportTyped,
    backoffSeconds: CI_WEBHOOK_BACKOFF_SECONDS,
    pollIntervalMs: resolvePollIntervalMs(),
    enabled,
  })
}

/** Test-only: stop every running dispatcher. Useful for clean process
 * exit in vitest. */
export function _stopCiWebhookDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}
