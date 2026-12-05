/**
 * /api/admin/audit — superadmin-only audit-log reader.
 *
 * Two endpoints:
 *
 *   - `GET /api/admin/audit` — paginated query over the `auditEvents`
 *     collection. Accepts the same filter fields the underlying
 *     `auditRepo.query` already supports (actorUserId, actorOrgId,
 *     action, targetType, targetId, since, until) plus pagination
 *     (limit / offset / sortDir). Returns
 *     `{ events, actors, contexts, limit, offset }`. `total` is NOT
 *     computed — `countDocuments` against the full `auditEvents`
 *     collection is unbounded and would dominate the request budget
 *     once the collection grows; the UI relies on
 *     `events.length < limit` to detect end-of-feed instead.
 *
 *   - `GET /api/admin/audit/count` — count of rows matching the same
 *     filter shape (no pagination knobs). Drives the reader UI's
 *     "N new events" badge: poll with `since = currentTopRowTs` and
 *     surface a non-zero count as a refresh prompt. **`since` is
 *     required** — without it a caller could trigger an effectively-
 *     full `countDocuments({})` on the unbounded audit collection,
 *     which is exactly what this header forbids for the read path.
 *     The badge poller always supplies it; rejecting bare `/count`
 *     requests with 400 keeps the public endpoint cheap.
 *
 * Gated by `requireSession` + `requireSuperadmin` — same data
 * boundary as every other `/api/admin/*` route. The middleware
 * combination is the actual enforcement; the frontend's
 * `<RequireSuperadmin>` route wrapper is UX defense-in-depth.
 *
 * **No audit row for the read action itself.** Recording every audit
 * query into the same collection would (a) recurse on the page-2 load
 * and beyond, (b) bloat the actor's own audit footprint with routine
 * investigation activity, and (c) make the page itself unusable
 * (every paint generates more rows to render). Read-side observability
 * lives in the request log instead — operationally sufficient,
 * structurally simpler.
 *
 * Actor filtering:
 *   - `actorUserId` is interpreted as a PREFIX (the repo anchors a
 *     regex at the start so the `{actorUserId: 1, ts: -1}` compound
 *     index still serves the lookup). Minimum 5 chars to keep the
 *     match selective enough — with 24-char ObjectIds, 5 chars is
 *     ~1B combinations. The reader UI no longer exposes this filter
 *     (PR locked email as the only actor surface) but the parameter
 *     stays accepted for direct-URL queries / power users.
 *   - `actorEmail` is a UX affordance — the route resolves email →
 *     actorUserId(s) via the Better Auth users collection, then
 *     queries audit by the resolved id set. Email is NEVER stored
 *     in the audit row (AU-3 minimization / SI-12); resolution
 *     happens read-side.
 *   - `actorUserId` and `actorEmail` are mutually exclusive (set
 *     both → 400; together they would AND-narrow to no rows in
 *     practice).
 *
 * Display enrichment:
 *   - Response includes an `actors: { [id]: { email, name } }`
 *     map populated by batch-loading the user docs for the distinct
 *     actorUserIds in the result set. The audit row stays id-only
 *     on disk; the map is display-only. Missing users (deleted
 *     account, legacy row) are absent from the map — the UI falls
 *     back to bare id rendering in that case.
 *   - Response also includes a `contexts: { [eventId]: ChainContext }`
 *     map carrying the resolved org/workspace/app/variant names for
 *     each event. Built by walking the chain from `targetType` /
 *     `targetId` (for `variant_test_data` → full variant→app→
 *     workspace→org chain; for `org` → just the org; for everything
 *     else → org name from `actorOrgId` when present). Same fail-soft
 *     pattern as `actors`: any resolver throw degrades to bare-id
 *     rendering in the UI, never to a 500. Lookups batched per
 *     chain step via `Promise.all` over distinct ids so a 100-row
 *     page makes at most a few dozen point lookups per entity layer.
 *
 * Validation philosophy:
 *   - Date fields (`since` / `until`) must be ISO 8601 parseable by
 *     `new Date()`. Reject NaN explicitly so a bad string doesn't
 *     silently fall through as "no filter" and return the whole
 *     collection.
 *   - `limit` defaults to 100 (matches `DEFAULT_LIMIT` in the repo),
 *     caps at 1000 (matches `MAX_LIMIT`). Values above the cap are
 *     clamped (a friendly behavior — a UI that asks for "lots of
 *     rows" gets the max instead of a 400); negative values are
 *     rejected with 400 (they're a caller bug, not a knob).
 *   - `offset` defaults to 0; negative is rejected.
 *   - `sortDir` must be the literal string `'asc'` or `'desc'`;
 *     anything else 400s.
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadminWithoutAccessLog,
} from '@server/infrastructure/auth/middleware.js'
import {
  auditRepo,
  type AuditEvent,
  type AuditQueryFilter,
  type AuditQueryOptions,
} from '@server/infrastructure/audit/index.js'
import {
  resolveUsersByIds,
  resolveUserIdsByEmail,
} from '@server/infrastructure/users/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { getWorkspacesByIdsIncludingDeleted } from '@server/domain/workspaces/workspaceRepository.js'
import { getOrgsByIdsIncludingDeleted } from '@server/domain/orgs/orgRepository.js'

const router = Router()

// Uses the no-access-log variant of requireSuperadmin so audit-log
// reads don't write `superadmin.access` rows into the same collection
// (would recurse on page-2 load, bloat the actor's audit footprint
// with routine investigation activity, and make the page itself
// unusable). See `requireSuperadmin` jsdoc for the locked rationale.
router.use(requireSession, requireSuperadminWithoutAccessLog)

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

interface ValidatedFilter {
  filter: AuditQueryFilter
  /** Set when the caller filtered by `actorEmail`. The route
   * resolves email → ids via the users collection BEFORE calling
   * `auditRepo.query`. `undefined` means "no email filter set";
   * a resolved-to-zero-users lookup short-circuits the route to
   * an empty event list. */
  actorEmail?: string
}

interface ValidatedQuery extends ValidatedFilter {
  options: AuditQueryOptions
}

/** Pull a string query param, treating empty string as absent. Express
 * surfaces unset params as `undefined`; a UI that builds the URL by
 * concatenating may emit `?actorUserId=` (empty) when a filter is
 * cleared — handle that the same as absent so a cleared filter
 * doesn't try to match `actorUserId === ''` (which would silently
 * return zero rows). */
function readString(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Strict ISO 8601 date-time pattern. `new Date(...)` alone accepts
 * many non-ISO inputs (US-locale slash dates, RFC 2822, implementation-
 * defined formats) which would silently pass through and make the
 * endpoint's "ISO 8601 only" contract a lie. This regex covers the
 * forms the frontend actually emits — `YYYY-MM-DDTHH:mm:ss[.sss][Z|±HH:mm]`
 * plus the bare `YYYY-MM-DD` shorthand. Anything else fails fast with
 * a clear error rather than getting silently coerced. */
const ISO_8601_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/

/** Parse an ISO 8601 date string into a `Date`. Returns undefined if
 * the value is unset, or a string error if the value is present but
 * unparseable. */
function parseDateParam(
  raw: unknown,
  field: string,
): { ok: true; value: Date | undefined } | { ok: false; error: string } {
  const s = readString(raw)
  if (s === undefined) return { ok: true, value: undefined }
  if (!ISO_8601_PATTERN.test(s)) {
    return { ok: false, error: `${field} must be an ISO 8601 date string` }
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) {
    // Regex matched but `Date` still rejected (e.g. '2026-13-99'). Catch
    // the residual gap so a structurally-OK-but-semantically-invalid
    // date doesn't escape the validator.
    return { ok: false, error: `${field} must be an ISO 8601 date string` }
  }
  return { ok: true, value: d }
}

function parseIntParam(
  raw: unknown,
  field: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const s = readString(raw)
  if (s === undefined) return { ok: true, value: undefined }
  if (!/^-?\d+$/.test(s)) {
    return { ok: false, error: `${field} must be an integer` }
  }
  const n = parseInt(s, 10)
  if (n < 0) {
    return { ok: false, error: `${field} must be a non-negative integer` }
  }
  return { ok: true, value: n }
}

/** Minimum length for a partial `actorUserId` filter. With 24-char
 * ObjectIds, 5 chars give ~1B combinations — enough to keep a
 * prefix query reasonably selective (false-positive collisions
 * are bounded). Shorter than 5 risks the prefix matching too
 * much of the collection and degrading to a near-scan despite
 * the index. */
const MIN_ACTOR_USER_ID_PREFIX = 5

/** Validate the filter-only subset (every field except limit/offset/
 * sortDir). Shared by `validateQuery` (used by GET /) and the count
 * endpoint (which has no pagination knobs). */
function validateFilter(query: Record<string, unknown>): { ok: true; value: ValidatedFilter } | { ok: false; error: string } {
  const filter: AuditQueryFilter = {}

  // actorUserId is now interpreted as a PREFIX — operators rarely
  // have a full 24-char ObjectId memorized. The repo anchors the
  // regex at the start so `{actorUserId: 1, ts: -1}` still serves
  // the lookup. Reject very short prefixes (< 5 chars) so the
  // pattern stays selective enough to avoid a near-scan.
  const actorUserId = readString(query.actorUserId)
  if (actorUserId) {
    if (actorUserId.length < MIN_ACTOR_USER_ID_PREFIX) {
      return {
        ok: false,
        error: `actorUserId must be at least ${MIN_ACTOR_USER_ID_PREFIX} characters (id prefix)`,
      }
    }
    filter.actorUserIdPrefix = actorUserId
  }

  // actorEmail is a UX affordance — the audit row stores actorUserId
  // (per AU-3 minimization), so an email filter resolves email →
  // ids server-side before the actual query. The validator pulls
  // the string here; route handler does the lookup (async).
  const actorEmail = readString(query.actorEmail)
  if (actorEmail) {
    if (!actorEmail.includes('@')) {
      return { ok: false, error: 'actorEmail must contain @' }
    }
    if (actorUserId) {
      return {
        ok: false,
        error: 'set actorUserId OR actorEmail, not both — they would AND-narrow to no rows in practice',
      }
    }
  }

  const actorOrgId = readString(query.actorOrgId)
  if (actorOrgId) filter.actorOrgId = actorOrgId
  const action = readString(query.action)
  if (action) filter.action = action
  const targetType = readString(query.targetType)
  if (targetType) filter.targetType = targetType
  const targetId = readString(query.targetId)
  if (targetId) {
    // `targetId` alone has no efficient lookup path — the only
    // target-related compound index is `{ targetType, targetId, ts }`.
    // A targetId-only query would scan the whole collection. Require
    // the pair so the index can serve the lookup. Semantically
    // unambiguous too: `targetId` is per-targetType (an org id and
    // a credential id may share the same _id namespace via raw
    // collision).
    if (!targetType) {
      return { ok: false, error: 'targetId requires targetType — set both or neither' }
    }
    filter.targetId = targetId
  }

  const since = parseDateParam(query.since, 'since')
  if (!since.ok) return since
  if (since.value) filter.since = since.value

  const until = parseDateParam(query.until, 'until')
  if (!until.ok) return until
  if (until.value) filter.until = until.value

  return { ok: true, value: { filter, actorEmail } }
}

function validateQuery(query: Record<string, unknown>): { ok: true; value: ValidatedQuery } | { ok: false; error: string } {
  const base = validateFilter(query)
  if (!base.ok) return base

  const options: AuditQueryOptions = {}

  const limit = parseIntParam(query.limit, 'limit')
  if (!limit.ok) return limit
  // Clamp limit at MAX_LIMIT (friendlier than 400-ing on an over-spec
  // request from a UI that asked for "lots of rows"). The repo
  // clamps internally too — this layer is for the visible response
  // (the actual paging window the UI sees matches what it asked
  // for, capped).
  options.limit = limit.value !== undefined
    ? Math.min(limit.value, MAX_LIMIT)
    : DEFAULT_LIMIT

  const offset = parseIntParam(query.offset, 'offset')
  if (!offset.ok) return offset
  options.offset = offset.value ?? 0

  const sortDir = readString(query.sortDir)
  if (sortDir !== undefined) {
    if (sortDir !== 'asc' && sortDir !== 'desc') {
      return { ok: false, error: "sortDir must be 'asc' or 'desc'" }
    }
    options.sortDir = sortDir
  }

  return { ok: true, value: { ...base.value, options } }
}

/** Display-only context for one audit event, keyed by entity layer.
 * Every layer is optional — `variant_test_data` resolves all four;
 * `org` resolves only org; everything else resolves at most org via
 * `actorOrgId`. The frontend renders id-fallback when a layer is
 * absent. */
interface ChainContext {
  org?: { id: string; name: string }
  workspace?: { id: string; name: string }
  app?: { id: string; name: string }
  variant?: { id: string; name: string }
}

/** Resolve the org/workspace/app/variant chain for every event in
 * the result set, keyed by event `_id` (stringified).
 *
 * Strategy:
 *   1. Walk events, collect distinct ids per chain entry-point
 *      (variantIds from `variant_test_data` targets, appIds from
 *      `app` targets, workspaceIds from `workspace` targets,
 *      orgIds from `org` targets + every event's `actorOrgId`).
 *   2. Batch-load variants in one Mongo round-trip via
 *      `findManyByIds`. From the loaded variants, collect derived
 *      appIds + workspaceIds.
 *   3. Batch-load apps. From the loaded apps, collect derived
 *      workspaceIds (in case the chain entered at `app` not
 *      `variant_test_data`).
 *   4. Batch-load workspaces (including soft-deleted — investigators
 *      need to see historical names). Collect derived orgIds.
 *   5. Batch-load orgs (same "including deleted" rationale).
 *   6. Walk events again and build the per-event ChainContext from
 *      the loaded maps.
 *
 * Fail-soft: any thrown error from the underlying repos degrades the
 * whole `contexts` map to `{}` (caller's per-row rendering falls back
 * to bare ids). Same contract as `resolveUsersByIds` — a transient DB
 * blip shouldn't 500 a non-data-affecting read.
 *
 * Cost: 4 sequential Mongo round-trips per page (one per chain
 * layer), each using `$in` against the distinct id set. Bounded
 * regardless of page size; the prior implementation issued one point
 * lookup per id under `Promise.all`, which could fan out to thousands
 * of concurrent queries at `limit=1000` and overload the connection
 * pool. */
async function resolveEventContexts(
  events: readonly AuditEvent[],
): Promise<Record<string, ChainContext>> {
  if (events.length === 0) return {}
  try {
    // ── Step 1: distinct entry-point ids ────────────────────────
    const variantIds = new Set<string>()
    const appIds = new Set<string>()
    const workspaceIds = new Set<string>()
    const orgIds = new Set<string>()
    for (const ev of events) {
      if (ev.actorOrgId) orgIds.add(ev.actorOrgId)
      if (ev.targetType === 'variant_test_data') variantIds.add(ev.targetId)
      else if (ev.targetType === 'app') appIds.add(ev.targetId)
      else if (ev.targetType === 'workspace') workspaceIds.add(ev.targetId)
      else if (ev.targetType === 'org') orgIds.add(ev.targetId)
    }

    // ── Step 2: variants ────────────────────────────────────────
    const variantDocs = await variantRepo.findManyByIds(Array.from(variantIds))
    const variantMap = new Map<string, { id: string; name: string; applicationId: string; workspaceId?: string }>()
    for (const v of variantDocs) {
      variantMap.set(v._id, { id: v._id, name: v.name, applicationId: v.applicationId, workspaceId: v.workspaceId })
      appIds.add(v.applicationId)
      if (v.workspaceId) workspaceIds.add(v.workspaceId)
    }

    // ── Step 3: apps ────────────────────────────────────────────
    const appDocs = await applicationRepo.findManyByIds(Array.from(appIds))
    const appMap = new Map<string, { id: string; name: string; workspaceId: string }>()
    for (const a of appDocs) {
      appMap.set(a._id, { id: a._id, name: a.name, workspaceId: a.workspaceId })
      workspaceIds.add(a.workspaceId)
    }

    // ── Step 4: workspaces (incl. soft-deleted) ────────────────
    const workspaceDocs = await getWorkspacesByIdsIncludingDeleted(Array.from(workspaceIds))
    const workspaceMap = new Map<string, { id: string; name: string; orgId: string }>()
    for (const w of workspaceDocs) {
      workspaceMap.set(w._id, { id: w._id, name: w.name, orgId: w.orgId })
      orgIds.add(w.orgId)
    }

    // ── Step 5: orgs (incl. soft-deleted) ──────────────────────
    const orgDocs = await getOrgsByIdsIncludingDeleted(Array.from(orgIds))
    const orgMap = new Map<string, { id: string; name: string }>()
    for (const o of orgDocs) {
      orgMap.set(o._id, { id: o._id, name: o.name })
    }

    // ── Step 6: assemble per-event context ──────────────────────
    const out: Record<string, ChainContext> = {}
    for (const ev of events) {
      const ctx: ChainContext = {}
      let variantEntry: { id: string; name: string; applicationId: string; workspaceId?: string } | undefined
      let appEntry: { id: string; name: string; workspaceId: string } | undefined
      let workspaceEntry: { id: string; name: string; orgId: string } | undefined
      let orgId: string | undefined

      if (ev.targetType === 'variant_test_data') {
        variantEntry = variantMap.get(ev.targetId)
      } else if (ev.targetType === 'app') {
        appEntry = appMap.get(ev.targetId)
      } else if (ev.targetType === 'workspace') {
        workspaceEntry = workspaceMap.get(ev.targetId)
      } else if (ev.targetType === 'org') {
        orgId = ev.targetId
      }

      if (variantEntry) {
        ctx.variant = { id: variantEntry.id, name: variantEntry.name }
        appEntry = appMap.get(variantEntry.applicationId) ?? appEntry
        if (variantEntry.workspaceId) {
          workspaceEntry = workspaceMap.get(variantEntry.workspaceId) ?? workspaceEntry
        }
      }
      if (appEntry) {
        ctx.app = { id: appEntry.id, name: appEntry.name }
        workspaceEntry = workspaceMap.get(appEntry.workspaceId) ?? workspaceEntry
      }
      if (workspaceEntry) {
        ctx.workspace = { id: workspaceEntry.id, name: workspaceEntry.name }
        orgId = workspaceEntry.orgId
      }
      // Fall back to actorOrgId for the org layer when the chain
      // didn't produce one (e.g. `member` event with no resolvable
      // target → still display the actor's org).
      if (!orgId) orgId = ev.actorOrgId
      if (orgId) {
        const org = orgMap.get(orgId)
        if (org) ctx.org = org
      }

      out[String(ev._id)] = ctx
    }
    return out
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(`[adminAudit] resolveEventContexts failed; degrading to bare-id rendering: ${msg}`)
    return {}
  }
}

router.get('/', async (req, res) => {
  const validation = validateQuery(req.query as Record<string, unknown>)
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error })
  }
  const { filter, options, actorEmail } = validation.value

  try {
    // Email filter — resolve to ids first. Zero matches → empty
    // result without hitting the audit collection at all.
    // `resolveUserIdsByEmail` is fail-loud (throws on DB-unavailable)
    // — the catch below turns that into a 500 so a DB blip doesn't
    // masquerade as "no users matched."
    if (actorEmail) {
      const ids = await resolveUserIdsByEmail(actorEmail)
      if (ids.length === 0) {
        return res.json({ events: [], actors: {}, contexts: {}, limit: options.limit, offset: options.offset })
      }
      filter.actorUserIdIn = ids
    }

    const events = await auditRepo.query(filter, options)

    // Display-only enrichment: batch-resolve actorUserIds in the
    // result set to `{email, name}`. The audit row is unchanged on
    // disk — id-only, per AU-3 minimization. The map is keyed by
    // actorUserId so the frontend can render `email · id-truncated`
    // when an actor is resolvable, fall back to id alone otherwise.
    // `resolveUsersByIds` is fail-soft (returns `{}` on DB-unavailable)
    // — losing the enrichment degrades the UI to bare-id rendering,
    // acceptable for a non-data-affecting read.
    const distinctIds = Array.from(new Set(events.map((e) => e.actorUserId)))
    // Two display-enrichment lookups in parallel — neither depends on
    // the other and both are display-only / fail-soft.
    const [actors, contexts] = await Promise.all([
      resolveUsersByIds(distinctIds),
      resolveEventContexts(events),
    ])

    res.json({
      events,
      actors,
      contexts,
      limit: options.limit,
      offset: options.offset,
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to query audit events',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── Count endpoint (drives the reader UI's "N new events" badge) ─────
//
// Same filter algebra as GET /, sans pagination. The frontend polls
// this every ~10s with `since=lastTopRowTs` and surfaces a non-zero
// count as a refresh prompt — better UX for an investigation surface
// than silent prepending that would shift the user's scroll position
// and "Load more" offset under them.
//
// **`since` is REQUIRED.** The audit collection grows unbounded; a
// caller without `since` could trigger an effectively-full
// `countDocuments({})` which is exactly what the GET / handler
// header forbids. The badge poller always supplies `since=topRowTs`,
// so requiring it doesn't constrain the legitimate use case.
//
// Same fail-soft email-resolution short-circuit as GET / — if email
// resolves to zero users, return `{ count: 0 }` without hitting the
// audit collection.
router.get('/count', async (req, res) => {
  const validation = validateFilter(req.query as Record<string, unknown>)
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error })
  }
  const { filter, actorEmail } = validation.value

  if (filter.since === undefined) {
    return res.status(400).json({
      error: 'since is required on /count — every count must be bounded by a time predicate to keep the query cheap',
    })
  }

  try {
    if (actorEmail) {
      const ids = await resolveUserIdsByEmail(actorEmail)
      if (ids.length === 0) {
        return res.json({ count: 0 })
      }
      filter.actorUserIdIn = ids
    }
    const count = await auditRepo.count(filter)
    res.json({ count })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to count audit events',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
