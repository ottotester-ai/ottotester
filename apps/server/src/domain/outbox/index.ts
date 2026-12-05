/**
 * Generic outbox primitive — channel-agnostic dispatch queue.
 *
 * Extracted from the notification outbox (ADR 0012) so the
 * forthcoming CI/CD webhook delivery and any future
 * delivery channel (Slack, custom HTTP transforms, observability sinks)
 * can reuse the same claim/lease/backoff/DLQ mechanics without
 * duplicating ~250 lines per channel.
 *
 * Each channel owns its own Mongoose collection (NotificationOutbox,
 * WebhookOutbox, ...) so per-channel schemas can carry their own
 * specific fields (FK columns, severity, integrationId, etc.) without
 * field-bloat on shared rows. The generic factory operates on any
 * model whose row type extends `OutboxRow` below; channel-specific
 * repositories are thin wrappers that bind the factory to their model
 * and overlay typed enqueue helpers.
 *
 * **What stays generic:**
 *   - Status taxonomy (`pending | inFlight | sent | dead`)
 *   - Atomic claim with lease-based multi-process safety
 *   - Failure → retry-with-backoff → dead-letter state machine
 *   - Failure-reason capping at 500 chars
 *
 * **What stays channel-specific (in the channel's module):**
 *   - The Mongoose model + schema (lifts per-channel optional fields)
 *   - The enqueue payload shape (typed per channel)
 *   - The backoff schedule (notifications: ~3h; webhooks: ~24h per ADR 0015)
 *   - Transport implementations + transport registry instance
 */
import type { Model, Schema } from 'mongoose'

// Mongoose's `MongoFilter` / `MongoUpdate` don't resolve cleanly
// through `Parameters<typeof model.X>` when T is an unbound generic in
// our factory, so the per-call object literals get cast through these
// loose-typed aliases. Each call site builds the literal as a typed
// `Record<string, unknown>` for our own readability, then casts at the
// Mongoose seam. Channel-specific repositories that wrap this factory
// always pass concrete model types so end consumers still get T-safe
// returns from claimOne / findById / etc.
type MongoFilter = Record<string, unknown>
type MongoUpdate = Record<string, unknown>

// ── Status taxonomy ────────────────────────────────────────────────────

/** The four persisted statuses every outbox row passes through.
 *
 * - `pending` — fresh row OR a row whose previous dispatch failed and
 *   is waiting for `retryAfter` to elapse. There is no separate
 *   `'failed'` persisted state — failures cycle the row back to
 *   `pending` with `retryAfter` set; the dispatcher returns a
 *   discriminated `MarkFailedOutcome` (`'retrying' | 'dead' | 'missing'`)
 *   that callers switch on without inspecting `status`.
 * - `inFlight` — claimed by a dispatcher and currently being delivered.
 *   Holds a `leaseExpiresAt` deadline; if that elapses before the
 *   transport settles (the dispatching process crashed or hung), the
 *   row becomes claimable again. Multi-process safety primitive — two
 *   server replicas polling concurrently cannot both deliver the same
 *   row because the claim is an atomic `findOneAndUpdate`.
 * - `sent` — terminal success.
 * - `dead` — terminal failure (transport returned `dead`, OR exhausted
 *   `MAX_DELIVERY_ATTEMPTS`).
 */
export const OUTBOX_STATUSES = ['pending', 'inFlight', 'sent', 'dead'] as const
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number]

// ── Constants ──────────────────────────────────────────────────────────

/** How long an `inFlight` lease lasts before another dispatcher
 * instance can re-claim the row. Must exceed the slowest plausible
 * transport call (so well-behaved dispatches finish inside the window)
 * but stay short enough that a crashed process's orphans recover
 * promptly. 5 minutes covers email-provider timeouts comfortably; an
 * HTTP webhook with a 5-second receiver SLA fits the same envelope. */
export const LEASE_DURATION_MS = 5 * 60 * 1000

/** How many delivery attempts before flipping to `dead`. Each attempt
 * bumps `attempts`; when `attempts === MAX_DELIVERY_ATTEMPTS` and the
 * row would otherwise retry, the repo flips to `dead`. Channels pick
 * their own backoff schedule via the value passed to `markFailed`;
 * this constant only governs the dead-letter threshold. */
export const MAX_DELIVERY_ATTEMPTS = 5

// ── Row type ───────────────────────────────────────────────────────────

/** Generic outbox row — every channel's row extends this. The factory
 * operates on `Model<T extends OutboxRow>` so channel-specific fields
 * on the extending row are preserved through reads/writes; the factory
 * never inspects them. */
export interface OutboxRow {
  _id: string
  /** Channel-specific transport identifier (e.g. `'email'`, `'inApp'`,
   * `'webhook'`). The dispatcher uses this to look up the matching
   * transport in the channel's registry. Stored as plain string here;
   * channel schemas can constrain via enum. */
  transport: string
  /** Channel-specific event payload. The repo and dispatcher never
   * inspect this — only the channel's transport renderer / sender does. */
  payload: Record<string, unknown>
  status: OutboxStatus
  attempts: number
  retryAfter?: Date
  failureReason?: string
  sentAt?: Date
  leaseExpiresAt?: Date
  /** Seconds this row has been put off in total by `markDeferred` ("try
   * again at"), which doesn't count as an attempt. Capped per row. */
  deferredSeconds?: number
  createdAt: Date
  updatedAt: Date
}

/** Recognize an E11000 duplicate-key error from the Mongo driver.
 *
 * Every outbox channel needs this: each one carries a unique partial
 * index so two concurrent enqueues cannot both queue the same work, and
 * losing that race is a normal outcome to be mapped, not an error to be
 * reported. It lives here because it is the same check for all of them,
 * and because matching on the message text instead would break on a
 * driver that rewords it.
 *
 * Defensive about wrapping: Mongoose passes the driver's error through
 * with `code: 11000` on the top-level object, and some versions surface
 * it on a wrapper's `cause`. Both checked. */
export function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: number; cause?: { code?: number } }
  return e.code === 11000 || e.cause?.code === 11000
}

// ── Schema helper ──────────────────────────────────────────────────────

/** Mixes the generic outbox fields + dispatcher index into a channel
 * schema. Call after defining channel-specific fields on the schema;
 * channels keep their own `_id`, `timestamps`, and channel-specific
 * indexes / TTL.
 *
 * Each channel typically also adds:
 *   - `_id` (UUID default)
 *   - `timestamps: true` (createdAt + updatedAt — referenced by the
 *     dispatcher's claim sort and by the TTL index)
 *   - A TTL index on `createdAt` (retention varies by channel; 30 days
 *     is the notification default)
 *
 * The compound dispatcher-claim index `(status, retryAfter,
 * leaseExpiresAt, createdAt)` is added here so every channel benefits
 * without rediscovering it. */
export function applyOutboxBaseSchema(schema: Schema): void {
  schema.add({
    transport: { type: String, required: true },
    payload: { type: 'Mixed', required: true, default: {} },
    status: {
      type: String,
      enum: OUTBOX_STATUSES as unknown as string[],
      required: true,
      default: 'pending',
    },
    attempts: { type: Number, required: true, default: 0 },
    retryAfter: { type: Date },
    failureReason: { type: String },
    sentAt: { type: Date },
    leaseExpiresAt: { type: Date },
    deferredSeconds: { type: Number },
  })
  // Dispatcher claim hot-path: `findOneAndUpdate({ $or: [
  //   pending + retryAfter eligible,
  //   inFlight + lease expired,
  // ] }, sort: createdAt asc, ...)` on every poll tick. The compound
  // covers both arms of the $or plus the sort.
  schema.index({ status: 1, retryAfter: 1, leaseExpiresAt: 1, createdAt: 1 })
}

// ── Repository factory ─────────────────────────────────────────────────

/** Outcome of a `markFailed` call. Distinct from `OutboxStatus` because
 * `'retrying'` corresponds to a row that STAYS `'pending'` (with
 * `retryAfter` scheduled) — there is no `'failed'` persisted state. */
export type MarkFailedOutcome = 'retrying' | 'dead' | 'missing'

/** Input shape accepted by `enqueue` — strips every dispatch-state /
 * lifecycle field so a caller can't seed a row with a stale lease,
 * a pre-set sentAt timestamp, a backoff-scheduled retryAfter, or
 * any of the other state-machine fields the repo and dispatcher own.
 * Only channel-specific row fields (payload, transport, plus the
 * channel's own extension fields) are accepted, with optional
 * `status` + `attempts` overrides for test-driven seeding. */
export type OutboxEnqueueInput<T extends OutboxRow> =
  Omit<
    T,
    | '_id'
    | 'status'
    | 'attempts'
    | 'retryAfter'
    | 'failureReason'
    | 'sentAt'
    | 'leaseExpiresAt'
    | 'createdAt'
    | 'updatedAt'
  >
  & Partial<Pick<T, 'status' | 'attempts'>>

/** Public surface of an outbox repository instance — the shape returned
 * by `createOutboxRepository`. Channel modules expose this directly (a
 * thin re-export of `createOutboxRepository(theirModel)`) so consumer
 * call sites look identical across channels. */
export interface OutboxRepository<T extends OutboxRow> {
  enqueue(input: OutboxEnqueueInput<T>): Promise<T>
  claimOne(opts?: { now?: Date }): Promise<T | null>
  findPending(opts?: { limit?: number; now?: Date }): Promise<T[]>
  markSent(id: string): Promise<void>
  markFailed(id: string, reason: string, backoffSeconds: number): Promise<MarkFailedOutcome>
  markDead(id: string, reason: string): Promise<void>
  /** Put a row straight back in the queue as a fresh job: pending, no
   * wait, try count reset, claim released. For a transport that does its
   * work in steps (one step per run) and has more to do. Optional: only
   * a channel whose transport returns `continue` needs it, and
   * `createOutboxRepository` always provides it. */
  markContinue?(id: string): Promise<void>
  /** Put a row off until `retryAt` without counting an attempt, because
   * the far side asked to be called back later (a rate limit), not
   * because the work failed. The total put-off time per row is capped:
   * past `maxTotalSeconds` nothing is written and `'exceeded'` comes back,
   * so the caller counts it as an ordinary failure. Optional: only a
   * channel whose transport returns `deferred` needs it, and
   * `createOutboxRepository` always provides it. */
  markDeferred?(id: string, reason: string, retryAt: Date, maxTotalSeconds: number): Promise<'deferred' | 'exceeded' | 'missing'>
  findById(id: string): Promise<T | null>
}

/** Cap the failure-reason string so a paste of a giant stack trace
 * doesn't bloat the doc. Truncate-with-indicator so an operator
 * looking at the row sees the truncation happened. */
function capReason(reason: string): string {
  return reason.length > 500 ? reason.slice(0, 500) + '... [truncated]' : reason
}

/** Build a repository bound to a specific channel's Mongoose model.
 * The returned object is the channel's outbox API — channels typically
 * re-export it directly with a single line, then layer channel-specific
 * helpers (typed enqueue input, audit lookups) on top. */
export function createOutboxRepository<T extends OutboxRow>(
  model: Model<T>,
  options: {
    /** Tries before a row goes dead. Defaults to `MAX_DELIVERY_ATTEMPTS`.
     * A channel a person is waiting on sets fewer: retrying for hours
     * helps a notification, not someone watching a document read. */
    maxAttempts?: number
  } = {},
): OutboxRepository<T> {
  const maxAttempts = options.maxAttempts ?? MAX_DELIVERY_ATTEMPTS
  return {
    async enqueue(input) {
      // Defense in depth: even though OutboxEnqueueInput<T> excludes
      // lifecycle fields at compile time, strip them at runtime too so
      // a caller bypassing the type (`as unknown as`, plain JS, JSON
      // payloads, etc.) cannot seed a row with stale leaseExpiresAt /
      // pre-set sentAt / pre-scheduled retryAfter. The repo + dispatcher
      // own the entire state machine.
      const {
        retryAfter: _retryAfter,
        failureReason: _failureReason,
        sentAt: _sentAt,
        leaseExpiresAt: _leaseExpiresAt,
        ...safeInput
      } = input as Record<string, unknown>
      void _retryAfter; void _failureReason; void _sentAt; void _leaseExpiresAt
      // Mongoose's Model.create returns a Document; cast to plain via
      // toObject so callers don't accidentally mutate the live doc.
      // `as unknown as` because Mongoose's generic Document<T> doesn't
      // cleanly compose with the bare T shape we want to hand back.
      const doc = await model.create({
        ...safeInput,
        status: input.status ?? 'pending',
        attempts: input.attempts ?? 0,
      } as unknown as T)
      return (doc.toObject() as unknown) as T
    },

    async claimOne(opts = {}) {
      const now = opts.now ?? new Date()
      const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS)
      const filter: MongoFilter = {
        $or: [
          {
            status: 'pending',
            $or: [
              { retryAfter: { $exists: false } },
              { retryAfter: null },
              { retryAfter: { $lte: now } },
            ],
          },
          {
            status: 'inFlight',
            leaseExpiresAt: { $lte: now },
          },
        ],
      } as MongoFilter
      const update: MongoUpdate = { $set: { status: 'inFlight', leaseExpiresAt } } as MongoUpdate
      const claimed = await model.findOneAndUpdate(filter, update, {
        // Oldest first so the queue drains FIFO under contention.
        sort: { createdAt: 1 },
        // Return the row AFTER the update so the caller sees the
        // freshly-stamped leaseExpiresAt.
        returnDocument: 'after',
      }).lean<T | null>()
      return claimed
    },

    async findPending(opts = {}) {
      const now = opts.now ?? new Date()
      const filter: MongoFilter = {
        status: 'pending',
        $or: [
          { retryAfter: { $exists: false } },
          { retryAfter: null },
          { retryAfter: { $lte: now } },
        ],
      } as MongoFilter
      return model.find(filter)
        .sort({ createdAt: 1 })
        .limit(opts.limit ?? 100)
        .lean<T[]>()
        .exec()
    },

    async markSent(id: string) {
      const update: MongoUpdate = {
        $set: { status: 'sent', sentAt: new Date() },
        $unset: { retryAfter: 1, leaseExpiresAt: 1 },
      } as MongoUpdate
      await model.updateOne({ _id: id } as MongoFilter, update)
    },

    async markContinue(id: string) {
      const update: MongoUpdate = {
        $set: { status: 'pending', attempts: 0 },
        $unset: { retryAfter: 1, leaseExpiresAt: 1, failureReason: 1 },
      } as MongoUpdate
      await model.updateOne({ _id: id } as MongoFilter, update)
    },

    async markFailed(id, reason, backoffSeconds): Promise<MarkFailedOutcome> {
      const cappedReason = capReason(reason)
      // Read attempts first so the dispatcher knows whether the row
      // was killed. A single $inc + conditional would be denser but
      // the dispatcher branches on retry-vs-dead, so we split for
      // clarity.
      const doc = await model.findById(id).lean<T | null>()
      if (!doc) return 'missing'

      const nextAttempts = doc.attempts + 1
      if (nextAttempts >= maxAttempts) {
        const deadUpdate: MongoUpdate = {
          $set: { status: 'dead', attempts: nextAttempts, failureReason: cappedReason },
          $unset: { retryAfter: 1, leaseExpiresAt: 1 },
        } as MongoUpdate
        await model.updateOne({ _id: id } as MongoFilter, deadUpdate)
        return 'dead'
      }

      const retryAfter = new Date(Date.now() + backoffSeconds * 1000)
      const retryUpdate: MongoUpdate = {
        $set: {
          // status returns to 'pending' from 'inFlight' so the row
          // is visible to the next claim cycle once retryAfter
          // elapses. There is no 'failed' status — failures are
          // transient state on the path back to pending-with-retry.
          status: 'pending',
          attempts: nextAttempts,
          failureReason: cappedReason,
          retryAfter,
        },
        // Release the lease so the row can be re-claimed at
        // retryAfter without waiting for the lease window.
        $unset: { leaseExpiresAt: 1 },
      } as MongoUpdate
      await model.updateOne({ _id: id } as MongoFilter, retryUpdate)
      return 'retrying'
    },

    async markDeferred(id, reason, retryAt, maxTotalSeconds) {
      const doc = await model.findById(id).lean<T | null>()
      if (!doc) return 'missing'
      const wait = Math.max(0, Math.ceil((retryAt.getTime() - Date.now()) / 1000))
      const total = (doc.deferredSeconds ?? 0) + wait
      if (total > maxTotalSeconds) return 'exceeded'
      const update: MongoUpdate = {
        // Back to pending, waiting until the far side's reset time.
        // `attempts` is not touched: being asked to wait is not a failure.
        $set: { status: 'pending', retryAfter: retryAt, failureReason: capReason(reason), deferredSeconds: total },
        $unset: { leaseExpiresAt: 1 },
      } as MongoUpdate
      await model.updateOne({ _id: id } as MongoFilter, update)
      return 'deferred'
    },

    async markDead(id, reason) {
      const cappedReason = capReason(reason)
      const update: MongoUpdate = {
        $set: { status: 'dead', failureReason: cappedReason },
        $unset: { retryAfter: 1, leaseExpiresAt: 1 },
      } as MongoUpdate
      await model.updateOne({ _id: id } as MongoFilter, update)
    },

    async findById(id) {
      return model.findById(id).lean<T | null>()
    },
  }
}
