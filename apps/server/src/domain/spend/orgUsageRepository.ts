/**
 * orgUsageRepository — centralized access point for the `OrgUsage`
 * Mongoose model.
 *
 * `OrgUsage` is the per-org-per-period usage counter doc, keyed
 * `(orgId, period)` with `period` a `YYYY-MM` calendar month. It is
 * the fast cache the billing guard consults; `RunMetrics`
 * stays the authoritative source of truth and the superadmin
 * recompute action rebuilds the cache from it.
 *
 * This is the ONLY module that imports the `OrgUsage` model — every
 * other caller (the finalize-time accounting helper, the recompute
 * repair action, future guard + visibility surfaces) goes through
 * this module's API. Mirrors the
 * `domain/orgs/settings/orgSettingsRepository.ts` shape:
 * module-level functions, no class wrapper, so `vi.mock` can
 * intercept on the exact module path.
 *
 * Why a new `domain/billing/` module: `OrgUsage` is a new persistent
 * entity, and a persistent entity gets a `domain/` module that owns
 * its lifecycle (CLAUDE.md "domain objects belong to one module").
 * The billing tiers came first: the tier *enum* went on the
 * `OrganizationSettings` model and the `TIER_LIMITS` *table* in
 * `application/billing/` — no `domain/billing/` was needed because
 * nothing billing-specific was persisted. Usage counting adds the first
 * billing-owned persistent entity, so `domain/billing/` is created to
 * own it.
 */
import {
  OrgUsage,
  type IOrgUsage,
  type UsagePeriod,
} from '@server/db/models/OrgUsage.js'
import { randomUUID } from 'node:crypto'

export type { IOrgUsage, UsagePeriod }

/** The four counter increments an accounting event applies to a
 * `(orgId, period)` doc. Every field is optional so a caller can
 * move just the dimensions a given run affects (a replay run leaves
 * `authoringRunCount` untouched). All values are added via Mongo
 * `$inc` — a negative value is legal but no caller currently passes
 * one. */
export interface UsageIncrement {
  /** Agent (LLM) spend to add, in integer cents. */
  agentCostCents?: number
  /** Runs to add to the combined run count. */
  runCount?: number
  /** Runs to add to the authoring (discovery) subset. */
  authoringRunCount?: number
  /** Runs to add to the replay subset. */
  replayCount?: number
  /** Per-source out-of-run cost to add, in integer cents.
   * Keyed by a `source` string (`'scanner'`, `'proposer'`); each entry's
   * `costCents` is added to `bySource.<source>.costCents` via a dotted
   * `$inc` path, materializing the nested object on first use. Data-
   * driven — the keys come from the caller, never a hardcoded
   * per-source branch. The out-of-run accounting path passes the SAME
   * cost under both `agentCostCents` (the summary total) and one
   * `bySource` entry. */
  bySource?: Record<string, { costCents: number }>
  /** Per-user cost to add, in integer cents. Keyed by the
   * triggering user's regex-safe `_id`, or the reserved `'system'` bucket
   * for unattributed spend — the caller resolves the key via
   * `resolveByUserKey` BEFORE it reaches here, so it is always safe to
   * interpolate into the dotted `$inc` path (`byUser.<key>.costCents`). The
   * in-run path passes the run's whole `agentCostCents` under one key; the
   * out-of-run path passes its `totalCostCents` under one key. Same
   * data-driven, materialize-on-first-use shape as `bySource`. */
  byUser?: Record<string, { costCents: number }>
}

/** The absolute counter values a recompute writes. The four scalar
 * counters are required — a recompute always produces a complete,
 * authoritative snapshot (zeroes included), never a partial patch.
 *
 * `agentCostCents` is the COMBINED total (in-run + out-of-run). A
 * recompute once wrote the in-run-only sum here, clobbering *out* the
 * out-of-run portion. */
export interface UsageSnapshot {
  agentCostCents: number
  runCount: number
  authoringRunCount: number
  replayCount: number
  /** The rebuilt per-source out-of-run breakdown, keyed exactly like
   * `OrgUsage.bySource`. Written by a whole-field `$set` so
   * STALE keys a prior period accrued (a source no longer present) are
   * dropped — a dotted-path `$set` would leave them. OPTIONAL: omitted
   * when the recompute has nothing to write for the period (no ledger
   * rows AND no existing breakdown to preserve), in which case
   * `overwriteUsage` leaves `bySource` untouched rather than writing an
   * empty object onto an in-run-only doc that never had the field. */
  bySource?: Record<string, { costCents: number }>
  /** The rebuilt per-user breakdown, keyed exactly like `OrgUsage.byUser`.
   * Written by a whole-field `$set` (drops stale keys), same as
   * `bySource`. Unlike `bySource`, `byUser` is a PURE rebuild — there
   * is no pre-ledger "preserve existing" case, because per-user
   * attribution is brand new: it is always reconstructed from
   * `RunMetrics.triggeredByUserId` (in-run) + the ledger's `userId`
   * (out-of-run), never carried forward from the cached doc. OPTIONAL:
   * omitted when the rebuild produced nothing (no attributable spend for
   * the period), in which case `overwriteUsage` leaves `byUser`
   * untouched rather than writing an empty object. */
  byUser?: Record<string, { costCents: number }>
}

/** A `bySource` key must be a plain `[A-Za-z0-9_-]+` token. The key is
 * both interpolated into a dotted Mongo update path
 * (`bySource.<key>.costCents`) in `incrementUsage` AND written as a
 * document field name by the whole-field `$set` in `overwriteUsage` —
 * Mongo rejects field names containing `.` or `$`. This predicate is the
 * single guard every layer that PRODUCES such a key must apply, so one
 * malformed key can't corrupt an update or brick a recompute. Defense in
 * depth: the out-of-run accrual only ever passes literal `'scanner'` /
 * `'proposer'`, but the ledger + recompute guard against a
 * legacy/corrupt row too. */
export function isSafeBySourceKey(source: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(source)
}

/** The reserved `byUser` key for spend with no human trigger
 * — scheduler / CI `deployment_status` / pipeline runs and the proposer
 * boot-backfill, all of which persist no triggering user. It is a plain
 * `[A-Za-z0-9_-]+` token (so it survives the same map-key guard as a real
 * id) and can't collide with a 24-hex Better Auth / ObjectId. The UI
 * renders it "System / automated" in a later slice. */
export const SYSTEM_USER_KEY = 'system'

/** Resolve a triggering user id into the `byUser` map key, coercing
 * anything that isn't a usable id into the reserved `SYSTEM_USER_KEY`.
 * This is the one place every `byUser` producer routes a raw id through
 * BEFORE it reaches `incrementUsage` / `overwriteUsage`, so attribution
 * is NEVER silently dropped the way an email key is by the map-key guard
 * (the exact bug per-user attribution exists to prevent).
 *
 * Two coercion cases, deliberately treated differently:
 *  • Absent (`undefined` / `null` / `''`) → `SYSTEM_USER_KEY`, NO log.
 *    This is the expected, common path for every automated run; logging
 *    each would be pure noise.
 *  • Present but not a safe `[A-Za-z0-9_-]+` token (an email slipped
 *    through, a corrupt value) → `SYSTEM_USER_KEY` AND a warning. A
 *    present-but-unsafe id is an anomaly worth surfacing — the spend still
 *    lands under `system` rather than vanishing.
 *
 * Reuses `isSafeBySourceKey` (the same regex both maps' keys must satisfy)
 * rather than forking the guard — the returned key is always safe to
 * interpolate into the dotted `$inc` path in `incrementUsage`, whose own
 * guard then becomes a never-firing backstop. */
export function resolveByUserKey(triggeredByUserId?: string | null): string {
  if (triggeredByUserId === undefined || triggeredByUserId === null || triggeredByUserId === '') {
    return SYSTEM_USER_KEY
  }
  if (!isSafeBySourceKey(triggeredByUserId)) {
    // Deliberately do NOT echo the raw value: an unsafe id is often an
    // email (PII) and could carry newlines/control chars that would forge
    // log lines. The length is enough for an operator to
    // correlate without leaking the value.
    console.warn(
      `[orgUsage] coercing unsafe byUser key (length ${triggeredByUserId.length}) → ` +
        `"${SYSTEM_USER_KEY}" — attribution preserved under the system bucket ` +
        `rather than dropped (only [A-Za-z0-9_-] is a valid map key)`,
    )
    return SYSTEM_USER_KEY
  }
  return triggeredByUserId
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Read the usage doc for `(orgId, period)`, or `null` when no run
 * has been accounted for that org in that period yet. Lean — callers
 * (the guard, the visibility surface) only read counter values. */
export async function findByOrgPeriod(
  orgId: string,
  period: UsagePeriod,
): Promise<IOrgUsage | null> {
  return OrgUsage.findOne({ orgId, period }).lean<IOrgUsage | null>()
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Atomically apply a counter increment to the `(orgId, period)`
 * usage doc, creating the doc on the first increment of the period.
 *
 * This is a single-document `$inc` upsert: concurrent finalizations
 * for the same org each issue one `$inc` and Mongo serializes them
 * at the document level, so no update is lost. The unique
 * `(orgId, period)` index makes the upsert race-safe — two
 * concurrent first-increments resolve to one insert + one update,
 * never two docs.
 *
 * Idempotency (not double-counting a re-finalized run) is NOT this
 * function's job — it accumulates whatever it is handed. The caller
 * (`application/spend/recordRunSpend.ts`) enforces idempotency by
 * claiming the `TestRun.usageAccountedAt` marker before calling here,
 * so this is reached at most once per run.
 *
 * `$setOnInsert` carries the immutable identity (`_id`, `orgId`,
 * `period`, `createdAt`); the schema's `default: 0` on every counter
 * means an insert that only `$inc`s a subset still materializes the
 * other counters at zero. */
export async function incrementUsage(
  orgId: string,
  period: UsagePeriod,
  inc: UsageIncrement,
): Promise<void> {
  const $inc: Record<string, number> = {}
  if (inc.agentCostCents) $inc.agentCostCents = inc.agentCostCents
  if (inc.runCount) $inc.runCount = inc.runCount
  if (inc.authoringRunCount) $inc.authoringRunCount = inc.authoringRunCount
  if (inc.replayCount) $inc.replayCount = inc.replayCount

  // Per-source out-of-run cost. Each non-zero entry becomes a
  // dotted `$inc` path (`bySource.scanner.costCents`); against the
  // `Schema.Types.Mixed` field that path materializes the nested object
  // on first use, so the breakdown is additive with no migration. A
  // zero (or absent) entry is skipped for the same reason the other
  // counters are — a no-op increment is a caller bug, not a doc to
  // create. The `source` key is taken verbatim from the caller — no
  // per-source branching here.
  //
  // Defense-in-depth on the key: the `source` is
  // interpolated into a dotted Mongo update path, so a key containing
  // `.` or `$` would be read by Mongo as a path/operator segment and
  // could write to an unexpected place (or throw). Today's callers pass
  // literal `'scanner'` / `'proposer'`, but a hostile/buggy future caller
  // shouldn't be able to corrupt the update. Skip any source key that
  // isn't a plain `[A-Za-z0-9_-]+` token — log + drop rather than build a
  // malformed path. Accounting is best-effort, so dropping one bad entry
  // is the right failure mode (never throw on the billing write path).
  if (inc.bySource) {
    for (const [source, { costCents }] of Object.entries(inc.bySource)) {
      if (!costCents) continue
      if (!isSafeBySourceKey(source)) {
        console.warn(
          `[orgUsage] skipping bySource entry with unsafe source key ` +
          `"${source}" — only [A-Za-z0-9_-] is allowed in a dotted $inc path`,
        )
        continue
      }
      $inc[`bySource.${source}.costCents`] = costCents
    }
  }

  // Per-user cost. Structurally identical to the `bySource`
  // loop above — each non-zero entry becomes a dotted `$inc` path
  // (`byUser.<userId>.costCents`) that materializes the nested object on
  // first use against the `Schema.Types.Mixed` field. The key is expected
  // to already be safe: every caller routes the raw id through
  // `resolveByUserKey` (which coerces absent/unsafe → the reserved
  // `system` bucket, so attribution never vanishes). The `isSafeBySourceKey`
  // check here is therefore a never-firing backstop — the SAME guard, not a
  // fork — so a malformed key can never corrupt the dotted path even if a
  // future caller forgets to resolve. Best-effort like `bySource`: log +
  // drop a bad key rather than throw on the billing write path.
  if (inc.byUser) {
    for (const [userId, { costCents }] of Object.entries(inc.byUser)) {
      if (!costCents) continue
      if (!isSafeBySourceKey(userId)) {
        // Don't echo the raw key — it may be an email (PII) or carry
        // log-forging control chars. Length is enough to
        // correlate. This is a never-firing backstop anyway (callers
        // resolve via resolveByUserKey first).
        console.warn(
          `[orgUsage] skipping byUser entry with an unsafe key (length ${userId.length}) — ` +
            `only [A-Za-z0-9_-] is allowed in a dotted $inc path (should have ` +
            `been coerced to the system bucket by resolveByUserKey upstream)`,
        )
        continue
      }
      $inc[`byUser.${userId}.costCents`] = costCents
    }
  }

  // An all-zero increment would still create the period doc via the
  // upsert — harmless, but a no-op increment is almost certainly a
  // caller bug, so skip it rather than silently materialize a doc.
  if (Object.keys($inc).length === 0) return

  const setOnInsert: Record<string, unknown> = { _id: randomUUID(), orgId, period }

  await OrgUsage.updateOne(
    { orgId, period },
    { $inc, $setOnInsert: setOnInsert },
    { upsert: true },
  )
}

/** Overwrite the `(orgId, period)` usage doc with an authoritative
 * snapshot — the write half of the superadmin recompute repair
 * action. `RunMetrics` is the source of truth; `recomputeOrgPeriodUsage`
 * aggregates it and hands the result here.
 *
 * `$set` (not `$inc`) because a recompute REPLACES the cached
 * counters, it does not add to them. The doc is upserted so a
 * recompute of a period that has no cached doc yet still produces
 * one (e.g. recomputing a historical period whose runs predate this
 * feature). `updatedAt` bumps via the schema's `timestamps`.
 *
 * `bySource`: when the snapshot carries a breakdown, it is
 * `$set` as a WHOLE-FIELD replacement — not a dotted `bySource.<k>`
 * path — so any stale key from a prior accrual is dropped (a dotted
 * `$set` merges and would leave orphaned keys). When the snapshot omits
 * `bySource`, the field is left untouched (see `UsageSnapshot.bySource`
 * — the recompute omits it for a period with no out-of-run spend to
 * write, so an in-run-only doc keeps `bySource` absent).
 *
 * `byUser`: same whole-field `$set` treatment as `bySource`
 * (drops stale user keys), omitted when the rebuild produced nothing.
 * Unlike `bySource` there is no pre-ledger preserve case — per-user
 * attribution is always a full rebuild (see `UsageSnapshot.byUser`). */
export async function overwriteUsage(
  orgId: string,
  period: UsagePeriod,
  snapshot: UsageSnapshot,
): Promise<void> {
  const $set: Record<string, unknown> = {
    agentCostCents: snapshot.agentCostCents,
    runCount: snapshot.runCount,
    authoringRunCount: snapshot.authoringRunCount,
    replayCount: snapshot.replayCount,
  }
  // Whole-field replace so stale source keys are dropped.
  // Only when the recompute produced a breakdown to write.
  if (snapshot.bySource !== undefined) {
    $set.bySource = snapshot.bySource
  }
  // Whole-field replace for the per-user breakdown too, so a
  // stale user key a prior rebuild wrote is dropped. Only when the
  // recompute produced a `byUser` to write — omitted for a period with no
  // attributable spend, leaving the field untouched.
  if (snapshot.byUser !== undefined) {
    $set.byUser = snapshot.byUser
  }

  await OrgUsage.updateOne(
    { orgId, period },
    {
      $set,
      $setOnInsert: {
        _id: randomUUID(),
        orgId,
        period,
      },
    },
    { upsert: true },
  )
}
