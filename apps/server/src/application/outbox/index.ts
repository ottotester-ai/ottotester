/**
 * Generic outbox dispatcher loop — channel-agnostic poll + claim +
 * dispatch + settle. Each channel (notifications, CI webhooks, future
 * Slack / observability sinks) calls `startDispatcher` with its own
 * outbox repository + transport registry + env-gated config; the loop
 * mechanics live here exactly once.
 *
 * Extracted from `application/notifications/dispatcher.ts` so that
 * webhook delivery can drive the same loop against its own
 * outbox collection without duplicating reentrancy, batched-claim, and
 * transport-error handling.
 *
 * The `Transport` interface + `DispatchOutcome` shape are also defined
 * here so a transport implementation in any channel can import them
 * from one canonical location.
 */
import type {
  OutboxRepository,
  OutboxRow,
  MarkFailedOutcome,
} from '@server/domain/outbox/index.js'

// ── Transport contract ─────────────────────────────────────────────────

/** What the dispatcher should do with the row after a dispatch attempt:
 *   - `sent` — terminal success. Dispatcher calls `markSent`.
 *   - `failed` — transient failure. Dispatcher calls `markFailed`, which
 *     bumps attempts and schedules retryAfter. The transport MAY suggest
 *     a backoff (e.g. respecting a `Retry-After: <seconds>` header from
 *     an upstream HTTP 429); when omitted, the dispatcher's
 *     channel-supplied curve takes over.
 *   - `dead` — unrecoverable failure (e.g. "user no longer exists",
 *     "address permanently bounced"). Dispatcher calls `markDead`
 *     immediately, bypassing the attempts counter.
 *
 * Discriminated so the dispatcher can pattern-match without inferring
 * from thrown-vs-returned. Throwing from `dispatch` is a "transport bug"
 * path the dispatcher also handles (treats as a generic `failed` for
 * retry); the declared contract is "return an outcome."
 */
export type DispatchOutcome =
  | { kind: 'sent' }
  | { kind: 'failed'; reason: string; retryAfterSeconds?: number }
  | { kind: 'dead'; reason: string }
  /** This run finished one step and more remain: requeue the same row at
   * once as a fresh job (tries reset). Lets a long job run in steps, each
   * inside one claim, instead of outliving its lease. */
  | { kind: 'continue' }
  /** The far side asked to be called back later (a rate limit): run the
   * row again at `retryAt`, without counting an attempt. Up to
   * `MAX_DEFERRED_SECONDS` per row in total; after that it counts as an
   * ordinary failure, so a row can't be put off forever. */
  | { kind: 'deferred'; reason: string; retryAt: Date }

/** The most a row may be put off by `deferred` outcomes, in total. */
export const MAX_DEFERRED_SECONDS = 24 * 60 * 60

/** A registered delivery channel. Parameterized on the channel's row
 * type so transport impls see the channel-specific fields they need
 * (FK columns on notification rows, integration FK on webhook rows,
 * etc.) without unsafe casts. */
export interface Transport<TRow extends OutboxRow = OutboxRow> {
  /** Matches the outbox row's `transport` field — the dispatcher's
   * `getTransport(row.transport)` lookup uses this. Two transports
   * within the same channel cannot share a name. */
  name: string
  /** Deliver a single outbox row. Implementations should be idempotent
   * where possible — the same row may be dispatched twice after a
   * crash between transport-call and settle-write (covered by the
   * lease-expiry orphan-recovery path). */
  dispatch(row: TRow): Promise<DispatchOutcome>
}

// ── Dispatcher loop ────────────────────────────────────────────────────

/** Per-poll cap on rows claimed in one tick. A backlog above this
 * count carries to the next tick — no rows are lost; each tick just
 * processes a bounded window so a single slow tick can't park
 * subsequent ticks for an unbounded interval. */
const POLL_BATCH_SIZE = 50

/** Configuration for a channel dispatcher. Each channel constructs one
 * of these and hands it to `startDispatcher`. The function is
 * idempotent per `label` — calling twice does NOT start a second
 * interval — and returns a `stop()` for test cleanup. */
export interface DispatcherConfig<TRow extends OutboxRow = OutboxRow> {
  /** Short label for log prefixes ("notifications", "ci-webhooks", ...). */
  label: string
  /** Channel's outbox repository instance (built via
   * `createOutboxRepository(model)`). */
  outbox: OutboxRepository<TRow>
  /** Per-channel transport lookup — typically a closure over the
   * channel's registry Map. Returning `undefined` is fair game: the
   * dispatcher treats unregistered transports as transient (e.g. a
   * startup race) and schedules a retry. */
  getTransport: (name: string) => Transport<TRow> | undefined
  /** Per-channel backoff curve. The dispatcher consults this on every
   * `failed` outcome that omits its own `retryAfterSeconds`. Indexed
   * by `attempts-before-bump`; the dispatcher clamps to a valid index.
   *
   * Notifications use [30, 120, 600, 1800, 7200] (~3h total window);
   * webhooks per ADR 0015 use a longer curve (~24h window) to absorb
   * receiver infrastructure outages. */
  backoffSeconds: readonly number[]
  /** Poll interval in milliseconds. Each channel resolves its own
   * value (typically from an env flag); the dispatcher just consumes
   * the resolved number. */
  pollIntervalMs: number
  /** When `false`, the registry / hook wiring still completes (so
   * `dispatchOne` can be poked directly from tests) but the interval
   * doesn't start. Channels gate this via their own env flag. */
  enabled: boolean
}

interface DispatcherHandle {
  /** Stop the interval. Idempotent. Test-only — production never
   * calls this. */
  stop(): void
}

/** Run one tick: claim up to POLL_BATCH_SIZE rows, dispatch each.
 * Exported for tests that want to drive a tick without waiting on
 * the interval. */
export async function runTick<TRow extends OutboxRow>(
  cfg: Omit<DispatcherConfig<TRow>, 'pollIntervalMs' | 'enabled'>,
): Promise<{ claimed: number }> {
  let claimed = 0
  while (claimed < POLL_BATCH_SIZE) {
    const row = await cfg.outbox.claimOne()
    if (!row) break
    claimed++
    try {
      await dispatchOne(row, cfg)
    } catch (err) {
      // dispatchOne shouldn't throw — it catches transport errors and
      // settles via markFailed. If we land here it's a repo / Mongo
      // error after the claim, which leaves the row in `inFlight`
      // with a lease. The lease will elapse in LEASE_DURATION_MS and
      // the row will be re-claimed; until then no other dispatcher
      // will touch it. Logging is the only action we can take here.
      console.error(`[${cfg.label}] dispatchOne unexpected throw for row ${row._id}:`, err)
    }
  }
  return { claimed }
}

/** Dispatch a single outbox row. Exported so tests can drive it
 * directly without claiming. Returns the settlement outcome so callers
 * can assert on it. */
export async function dispatchOne<TRow extends OutboxRow>(
  row: TRow,
  cfg: Pick<DispatcherConfig<TRow>, 'outbox' | 'getTransport' | 'backoffSeconds'>,
): Promise<'sent' | 'dead' | 'continue' | 'deferred' | MarkFailedOutcome> {
  const transport = cfg.getTransport(row.transport)
  if (!transport) {
    // Treat unregistered as transient — startup race or
    // misconfiguration. The retry will pick it up once the registry
    // is populated.
    return cfg.outbox.markFailed(
      row._id,
      `no transport registered: ${row.transport}`,
      backoffFor(row.attempts, cfg.backoffSeconds),
    )
  }

  let outcome: DispatchOutcome
  try {
    outcome = await transport.dispatch(row)
  } catch (err) {
    // Transport threw rather than returning an outcome. Treat as a
    // generic transient failure — give the next attempt a chance.
    const reason = err instanceof Error ? err.message : String(err)
    return cfg.outbox.markFailed(row._id, reason, backoffFor(row.attempts, cfg.backoffSeconds))
  }

  switch (outcome.kind) {
    case 'sent':
      await cfg.outbox.markSent(row._id)
      return 'sent'
    case 'dead':
      await cfg.outbox.markDead(row._id, outcome.reason)
      return 'dead'
    case 'continue':
      if (!cfg.outbox.markContinue) {
        // A transport asked to run again on a channel built without that
        // ability: a wiring bug. Retry rather than drop the work.
        return cfg.outbox.markFailed(row._id, 'transport asked to continue on a channel that cannot', backoffFor(row.attempts, cfg.backoffSeconds))
      }
      await cfg.outbox.markContinue(row._id)
      return 'continue'
    case 'failed': {
      const backoff = outcome.retryAfterSeconds ?? backoffFor(row.attempts, cfg.backoffSeconds)
      return cfg.outbox.markFailed(row._id, outcome.reason, backoff)
    }
    case 'deferred': {
      // Past the put-off limit, or on a channel built without it: an
      // ordinary failed attempt, with the far side's wait as the backoff.
      const waitSeconds = Math.max(1, Math.ceil((outcome.retryAt.getTime() - Date.now()) / 1000))
      const deferred = cfg.outbox.markDeferred
        ? await cfg.outbox.markDeferred(row._id, outcome.reason, outcome.retryAt, MAX_DEFERRED_SECONDS)
        : 'exceeded'
      if (deferred === 'deferred') return 'deferred'
      if (deferred === 'missing') return 'missing'
      return cfg.outbox.markFailed(row._id, outcome.reason, waitSeconds)
    }
  }
}

/** Pick the backoff value for a given `attempts-before-bump` count.
 * `markFailed` will bump to `(attempts + 1)`; we want the backoff
 * matching that post-bump index, clamped to the schedule's last
 * entry so an off-by-one (e.g. if MAX_DELIVERY_ATTEMPTS is later
 * raised past the schedule length) can't crash. */
function backoffFor(attemptsBeforeBump: number, schedule: readonly number[]): number {
  if (schedule.length === 0) return 60 // defensive fallback; shouldn't happen with a configured curve
  const idx = Math.min(attemptsBeforeBump, schedule.length - 1)
  return schedule[idx]
}

/** Start the channel's poll loop. Idempotent per `cfg.label` — calling
 * twice does NOT start a second interval. When `enabled` is false the
 * interval is skipped but the handle still resolves so callers can
 * unconditionally invoke this from boot wiring. */
const intervalsByLabel = new Map<string, NodeJS.Timeout>()
const pollingByLabel = new Map<string, boolean>()

export function startDispatcher<TRow extends OutboxRow>(
  cfg: DispatcherConfig<TRow>,
): DispatcherHandle {
  const stop = (): void => {
    const existing = intervalsByLabel.get(cfg.label)
    if (existing) {
      clearInterval(existing)
      intervalsByLabel.delete(cfg.label)
    }
    pollingByLabel.delete(cfg.label)
  }

  if (intervalsByLabel.has(cfg.label)) return { stop }
  if (!cfg.enabled) {
    console.log(`[${cfg.label}] dispatcher disabled — interval not started`)
    return { stop }
  }

  console.log(`[${cfg.label}] dispatcher started (poll every ${cfg.pollIntervalMs}ms)`)
  const handle = setInterval(() => {
    if (pollingByLabel.get(cfg.label)) return // reentrancy guard
    pollingByLabel.set(cfg.label, true)
    void runTick(cfg)
      .catch(err => {
        console.error(`[${cfg.label}] dispatcher tick error:`, err)
      })
      .finally(() => {
        pollingByLabel.set(cfg.label, false)
      })
  }, cfg.pollIntervalMs)
  intervalsByLabel.set(cfg.label, handle)
  return { stop }
}

/** Test-only: stop every running dispatcher. Useful for clean process
 * exit in vitest. Production never calls this. */
export function _stopAllDispatchersForTests(): void {
  for (const handle of intervalsByLabel.values()) clearInterval(handle)
  intervalsByLabel.clear()
  pollingByLabel.clear()
}
