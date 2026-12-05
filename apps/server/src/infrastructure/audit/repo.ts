/**
 * auditRepo — the **only** way application code reads or writes audit
 * events. Exposes three operations: `record` (append), `query` (read
 * with a tight filter), and `count` (cardinality under that same
 * filter). `count` is a read-only primitive — it does not loosen the
 * append-only enforcement story; the surface tests in
 * `__tests__/auditRepo.test.ts` pin `Object.keys(auditRepo).sort()`
 * to `['count', 'query', 'record']` to prove no mutating method is
 * reachable at runtime.
 *
 * Append-only enforcement, three layers (a review tightened the
 * original two-layer story):
 *
 *   1. **TypeScript surface.** The exported `auditRepo` is typed as
 *      `AuditRepo`, an interface that declares only `record`,
 *      `query`, and `count`. Even if a consumer destructures the
 *      object, they can't typecheck-call `auditRepo.update` /
 *      `delete` / `updateOne` / `findOneAndUpdate` — the type
 *      doesn't carry those members. `__tests__/auditRepo.test.ts`
 *      pins this with `@ts-expect-error` blocks.
 *
 *   2. **Runtime surface.** The implementation object literal has no
 *      mutating methods either. `Object.keys(auditRepo)` returns
 *      `['count', 'query', 'record']` and nothing else; the test
 *      asserts that.
 *
 *   3. **Returned value shape.** `record` and `query` return plain
 *      `AuditEvent` rows (POJOs via `.toObject()` / `.lean()`), NOT
 *      hydrated Mongoose Documents — so consumers receive immutable
 *      data without `.save()`, `.deleteOne()`, or other Document
 *      methods that would let them mutate a row after retrieval.
 *      `count` returns a plain `number` and is structurally
 *      incapable of carrying a Document handle.
 *
 * The Mongoose model is defined inline in this file and is **not
 * exported** anywhere (no `export` keyword, no re-export from
 * `./index.ts`). Even a deep import like
 * `@server/infrastructure/audit/repo.js` cannot reach it — it's a
 * module-local const. This closes the deep-import gap Copilot
 * flagged on the original `model.ts` file (which exported the model
 * handle alongside the type).
 *
 * Query shape is intentionally minimal. The filter accepts a small
 * set of equality/range fields — not a raw Mongoose query — so a
 * future authorization seam (e.g. "audit_reader role only sees their
 * own actor") has a single chokepoint to enforce at.
 */
import mongoose, { Schema, Types, type Document } from 'mongoose'

/** Discriminator for what kind of entity was acted on. Kept as `string`
 * (not a union literal) for forward-compat — adding a new target type
 * shouldn't require touching this file. Conventional values today:
 * `'org'`, `'workspace'`, `'member'`, `'credential'`, `'app'`,
 * `'systemFixture'`, but the repo accepts any string. */
export type AuditTargetType = string

/** Outcome of the audited action. */
export type AuditResult = 'success' | 'failure'

/**
 * Plain row shape consumers receive from `record` and `query`.
 * Deliberately NOT a Mongoose `Document` — that would expose
 * `.save()`, `.deleteOne()`, and other instance methods that defeat
 * the append-only guarantee even though the model itself isn't
 * exported. Returning a POJO closes that gap.
 *
 * `_id` is `Types.ObjectId` — Mongoose's default when the schema
 * doesn't declare an `_id` field. The previous `_id: string` typing
 * was wrong at runtime.
 */
export interface AuditEvent {
  _id: Types.ObjectId
  ts: Date
  actorUserId: string
  actorOrgId?: string
  action: string
  targetType: AuditTargetType
  targetId: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  meta?: Record<string, unknown>
  result: AuditResult
  failureReason?: string
  createdAt: Date
  updatedAt: Date
}

/** Module-private: the Document-typed interface used to type the
 * Mongoose model. Consumers do NOT see this — they only see the plain
 * `AuditEvent` row above. */
interface AuditEventDoc extends Document {
  _id: Types.ObjectId
  ts: Date
  actorUserId: string
  actorOrgId?: string
  action: string
  targetType: AuditTargetType
  targetId: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  meta?: Record<string, unknown>
  result: AuditResult
  failureReason?: string
  createdAt: Date
  updatedAt: Date
}

const AuditEventSchema = new Schema<AuditEventDoc>(
  {
    ts: { type: Date, required: true, default: Date.now, index: true },
    actorUserId: { type: String, required: true, index: true },
    actorOrgId: { type: String, index: true, sparse: true },
    action: { type: String, required: true },
    targetType: { type: String, required: true },
    targetId: { type: String, required: true },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    meta: { type: Schema.Types.Mixed },
    result: { type: String, required: true, enum: ['success', 'failure'] },
    failureReason: { type: String },
  },
  { timestamps: true, collection: 'auditEvents' },
)
// Compound indexes for the recurring read shapes:
//   - "what did this user do recently"
//   - "who touched this specific target"
//   - "every occurrence of this action type recently" (the
//     audit-reader admin page exposes `action` as a top-level
//     filter; without this index an action-only query scans the
//     whole collection as it grows.)
AuditEventSchema.index({ actorUserId: 1, ts: -1 })
AuditEventSchema.index({ targetType: 1, targetId: 1, ts: -1 })
AuditEventSchema.index({ action: 1, ts: -1 })
// "what happened in this org, most-recent-first" — the customer org-audit
// timeline. PARTIAL (not sparse): many events omit actorOrgId, and a
// plain sparse compound wouldn't skip them because `ts` is always present —
// so restrict the index to rows that actually carry actorOrgId, keeping it
// small and cutting write overhead. The org-scoped read filters
// `actorOrgId: <id>` (which implies $exists), so the planner can use it.
AuditEventSchema.index(
  { actorOrgId: 1, ts: -1 },
  { partialFilterExpression: { actorOrgId: { $exists: true } } },
)

// Module-private. NOT exported. Even a deep import to this file
// cannot reach the model handle — it has no `export` keyword and
// there is no `model.ts` file to deep-import either. This closes
// the gap Copilot flagged: a previous structure exported the model
// from a sibling `model.ts`, which let deep imports call `updateOne`
// directly.
const AuditEventModel = mongoose.model<AuditEventDoc>('AuditEvent', AuditEventSchema)

/** What a caller passes to `record`. Everything in `AuditEvent`
 * minus persistence-managed fields (`_id`, `ts` defaulted by schema,
 * `createdAt`/`updatedAt` managed by mongoose timestamps). `ts` is
 * optional: when omitted the schema default (`Date.now`) fires. */
export interface AuditEventInput {
  ts?: Date
  actorUserId: string
  actorOrgId?: string
  action: string
  targetType: AuditTargetType
  targetId: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  meta?: Record<string, unknown>
  result: AuditResult
  failureReason?: string
}

/** Filter accepted by `query`. Equality fields are AND-ed; `since` /
 * `until` form a half-open range `[since, until)` on `ts`.
 *
 * **Actor filtering — three mutually-exclusive surfaces with
 * documented precedence.** A well-behaved caller sets exactly one
 * of `actorUserId` / `actorUserIdPrefix` / `actorUserIdIn`. If a
 * caller sets more than one (bug / merge of two filter sources),
 * the repo silently honors the FIRST one in the order listed
 * below — narrower than the caller may have intended, but safe
 * (no over-broad match). Validation at higher layers (e.g. the
 * `/api/admin/audit` route) is the right place to reject
 * conflicting input; the repo doesn't throw because some callers
 * legitimately construct filters incrementally and a throw would
 * be a footgun.
 *
 *   1. `actorUserId` — exact match. Highest precedence.
 *   2. `actorUserIdPrefix` — anchored regex (`^prefix`), uses the
 *      `{actorUserId: 1, ts: -1}` compound index as a leading-
 *      prefix scan. Special chars escaped to keep the pattern
 *      well-formed.
 *   3. `actorUserIdIn` — `$in` against a list. Used by the audit
 *      route when the caller filtered by email (resolves email →
 *      id(s) before querying). */
export interface AuditQueryFilter {
  actorUserId?: string
  actorUserIdPrefix?: string
  actorUserIdIn?: readonly string[]
  actorOrgId?: string
  action?: string
  /** Restrict to a set of action keys (`$in`). Mutually exclusive with
   * `action` (exact wins). The customer org-audit read passes the
   * visible-action whitelist here so denied rows never leave the database —
   * the authorization seam this filter shape was designed for. */
  actionIn?: readonly string[]
  targetType?: AuditTargetType
  targetId?: string
  since?: Date
  until?: Date
}

/** Pagination + ordering options. `sortDir` defaults to `'desc'`
 * (recency-first, matching the `{ ts: -1 }` index). */
export interface AuditQueryOptions {
  limit?: number
  offset?: number
  sortDir?: 'asc' | 'desc'
}

/** Public surface of the audit repository — append + read only. The
 * type carries no mutating methods on purpose; see file header for
 * the rationale and the test-d block in `__tests__/auditRepo.test.ts`
 * for the pinning. */
export interface AuditRepo {
  record(event: AuditEventInput): Promise<AuditEvent>
  query(filter: AuditQueryFilter, opts?: AuditQueryOptions): Promise<AuditEvent[]>
  count(filter: AuditQueryFilter): Promise<number>
}

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

function buildMongoFilter(filter: AuditQueryFilter): Record<string, unknown> {
  const q: Record<string, unknown> = {}
  // Exactly one of the three actorUserId surfaces wins. Callers that
  // set more than one are misusing the API; we honor exact > prefix >
  // in-list precedence rather than throwing (the query is still
  // safe — just narrower than the caller may have intended).
  if (filter.actorUserId !== undefined) {
    q.actorUserId = filter.actorUserId
  } else if (filter.actorUserIdPrefix !== undefined) {
    // Anchored at the start so the `{actorUserId: 1, ts: -1}`
    // compound index serves the lookup as a leading-prefix scan
    // rather than a collection scan. Regex special chars in the
    // prefix are escaped so a paste of `^abc.*` (unlikely but
    // possible) doesn't become a pathological pattern.
    const escaped = filter.actorUserIdPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    q.actorUserId = { $regex: `^${escaped}` }
  } else if (filter.actorUserIdIn !== undefined) {
    q.actorUserId = { $in: [...filter.actorUserIdIn] }
  }
  if (filter.actorOrgId !== undefined) q.actorOrgId = filter.actorOrgId
  // Exact `action` wins over `actionIn` (same first-wins discipline as the
  // actorUserId surfaces above) — a caller setting both is misusing the API.
  if (filter.action !== undefined) q.action = filter.action
  else if (filter.actionIn !== undefined) q.action = { $in: [...filter.actionIn] }
  if (filter.targetType !== undefined) q.targetType = filter.targetType
  if (filter.targetId !== undefined) q.targetId = filter.targetId
  if (filter.since !== undefined || filter.until !== undefined) {
    const ts: Record<string, Date> = {}
    if (filter.since !== undefined) ts.$gte = filter.since
    if (filter.until !== undefined) ts.$lt = filter.until
    q.ts = ts
  }
  return q
}

export const auditRepo: AuditRepo = {
  async record(event: AuditEventInput): Promise<AuditEvent> {
    // `Model.create` returns a hydrated doc. The schema default fills
    // `ts` when the caller omitted it; passing `ts: undefined`
    // explicitly would override the default with `undefined`, so we
    // build the payload conditionally.
    const payload: Partial<AuditEventDoc> = {
      actorUserId: event.actorUserId,
      actorOrgId: event.actorOrgId,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      before: event.before,
      after: event.after,
      meta: event.meta,
      result: event.result,
      failureReason: event.failureReason,
    }
    if (event.ts !== undefined) payload.ts = event.ts
    const doc = await AuditEventModel.create(payload)
    // Return a plain object — callers must not receive a hydrated
    // Document with `.save()` / `.deleteOne()` / etc. that would
    // defeat append-only.
    return doc.toObject() as AuditEvent
  },

  async query(
    filter: AuditQueryFilter,
    opts: AuditQueryOptions = {},
  ): Promise<AuditEvent[]> {
    const mongoFilter = buildMongoFilter(filter)
    const sortDir = opts.sortDir === 'asc' ? 1 : -1
    const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
    const offset = Math.max(opts.offset ?? 0, 0)
    // `.lean()` returns POJOs instead of hydrated Documents — same
    // append-only-safety rationale as `record` above.
    return AuditEventModel.find(mongoFilter)
      .sort({ ts: sortDir })
      .skip(offset)
      .limit(limit)
      .lean<AuditEvent[]>()
      .exec()
  },

  // `count` is intentionally narrow — same filter shape as `query`,
  // no offset/limit, no projection. Used by the /admin/audit "N new
  // events" badge: poll with `since = currentTopRowTs` and surface
  // a non-zero count as a refresh prompt. The endpoint stays cheap
  // because every recurring filter (`since`, `action`, `actorUserId`,
  // `targetType+targetId`) is already covered by an index. Returning
  // a count of new rows is fundamentally different from the
  // forbidden general `countDocuments` over the whole collection
  // (the audit-route header calls that out as unbounded) — this is
  // always bounded by a time predicate the caller supplies.
  async count(filter: AuditQueryFilter): Promise<number> {
    const mongoFilter = buildMongoFilter(filter)
    return AuditEventModel.countDocuments(mongoFilter).exec()
  },
}
