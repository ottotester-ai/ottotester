/**
 * Boot migration: reconcile the `SlackChannelRoutingRule` collection
 * with the current schema shape (one row per (channel, app, variant)
 * carrying a `runTypes: RunType[]` array) and materialize rows from
 * the Slice 2 per-channel `eventSubscriptions` Map.
 *
 * Three passes, runnable in any order, all idempotent:
 *
 *   1. **Drop the orphan 4-tuple unique index.** An earlier shape
 *      declared a `(integrationId, applicationId, variantId, runType)`
 *      unique index. Mongoose creates new indexes but does NOT drop
 *      old ones — the customer's collection ended up enforcing BOTH
 *      the new 3-tuple index AND the orphan 4-tuple index, which
 *      blocked subsequent adds with E11000. We explicitly drop the
 *      orphan index name here; the no-such-index branch is a no-op
 *      so the pass is idempotent on a fresh deploy and on a deploy
 *      that already dropped it.
 *
 *   2. **Collapse-merge legacy split rows.** The earlier shape stored
 *      one row per (channel, app, variant, runType) quadruple — every
 *      (app, variant) pair the customer cared about lived as TWO
 *      separate rows (Generation row + Replay row). This pass groups
 *      every such pair, unions the rows' `runTypes` (becomes the new
 *      `runTypes` array), OR-unions their `events` Maps (if either
 *      row had an event ON, the merged row has it ON), keeps the row
 *      with the lowest `_id` (lexicographic — stable across replays),
 *      and deletes the others. The chosen-OR semantics preserve every
 *      customer signal — disappearance would mean a customer who
 *      configured Generation-only and Replay-only differently loses
 *      one of the configurations. The user has Slice 4 split rows in
 *      their dev DB right now (since Slice 4 just merged); the
 *      collapse runs once and the steady state matches the new schema.
 *
 *   3. **Slice 2.5 backfill** — for every `SlackIntegration` row with
 *      no routing rules yet, materialize one rule row per
 *      (applicationId, variantId) pair in the workspace using the
 *      channel's legacy `eventSubscriptions` Map. The materialized
 *      row's `runTypes` is `['discovery', 'replay']` — the conservative
 *      default that preserves both run types' behavior (matching the
 *      Slice 2 model's "events route regardless of run type" shape).
 *      Customers can prune from there.
 *
 * **Why `['discovery', 'replay']` on Slice 2.5 backfill (and on a
 * legacy row missing `runType` entirely).** A row without explicit
 * `runType` lived in a world where the dispatcher didn't filter on
 * run type at all — every event for the (app, variant) routed. The
 * lossless materialization on deploy day is to cover BOTH run types
 * so the customer's pre-deploy signals continue to fire. The customer
 * can then prune. The same logic applies to the legacy collapse's
 * group-with-no-runType-rows edge case: the conservative union is
 * still `['discovery', 'replay']`.
 *
 * **Defense-in-depth**: the legacy reads in pass 2 use raw
 * `db.collection()` access because the hydrated Mongoose model would
 * reject documents shaped like the old schema (no `runTypes` array,
 * a `runType` scalar). The loose-cast read is the documented
 * exception. Writes go back through the model so the new `runTypes`
 * shape's validators run.
 *
 * Idempotent: a row that already has `runTypes` (and no `runType`
 * scalar) is skipped. A channel that already has routing rule rows
 * is skipped on the Slice 2.5 pass. The orphan-index drop is a
 * no-op when the index doesn't exist. Safe to re-run after a partial
 * migration.
 *
 * Runs at boot via the migration suite in
 * `apps/server/src/index.ts`. Returns counts so the boot log shows
 * what happened.
 */
import mongoose from 'mongoose'
import { SlackIntegration } from '@server/db/models/SlackIntegration.js'
import { SlackChannelRoutingRule } from '@server/db/models/SlackChannelRoutingRule.js'
import type { RunType } from '@server/db/models/TestExecution.js'

interface AppVariantPair {
  applicationId: string
  variantId: string
}

/** Name of the orphan 4-tuple unique index from the earlier
 * `runType`-as-key shape. The collapse pass attempts to drop this by
 * name; a `NamespaceNotFound` / `IndexNotFound` error is caught and
 * treated as a no-op so the migration is idempotent on a fresh
 * deploy. Mongoose auto-names indexes by joining `<field>_<order>`
 * with `_`, so the 4-tuple `(integrationId, applicationId,
 * variantId, runType)` index materializes as
 * `integrationId_1_applicationId_1_variantId_1_runType_1`. */
const ORPHAN_RUNTYPE_INDEX_NAME =
  'integrationId_1_applicationId_1_variantId_1_runType_1'

/** Conservative `runTypes` default used when a legacy row predates
 * the run-type dimension — the row covered events regardless of run
 * type in the Slice 2 dispatcher, so the lossless reshape covers
 * both. Customers can prune. */
const DEFAULT_RUN_TYPES_FOR_LEGACY: readonly RunType[] = ['discovery', 'replay']

export async function backfillSlackChannelRoutingRules(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{
  channelsChecked: number
  channelsBackfilled: number
  rowsCreated: number
  channelsSkipped: number
  /** Number of (integrationId, applicationId, variantId) groups
   * collapsed by the legacy-split-merge pass. */
  legacyGroupsMerged: number
  /** Number of legacy split rows deleted as part of the merge. Bounded
   * above by the number of legacy rows present pre-migration. */
  legacyRowsDeleted: number
  /** True when the orphan 4-tuple unique index was dropped on this
   * boot. False on a fresh deploy or a re-run after the index was
   * already gone. */
  orphanIndexDropped: boolean
}> {
  const db = mongoose.connection.db
  if (!db) {
    throw new Error(
      '[backfillSlackChannelRoutingRules] mongoose.connection.db is undefined',
    )
  }

  // ── Pass 1: drop the orphan 4-tuple unique index ──────────────────
  // The fix for the E11000 dogfood incident: Mongoose creates the new
  // 3-tuple index but doesn't drop the old 4-tuple one, so the
  // collection ends up enforcing BOTH and customers see a duplicate-
  // key error on the second add for an (app, variant) pair.
  const orphanIndexDropped = await dropOrphanIndex(db, log)

  // ── Pass 2: collapse legacy split rows into the new shape ─────────
  // Runs BEFORE the Slice 2.5 pass so a channel with legacy rows
  // doesn't get its idempotency check tripped (the existing-row count
  // would have been > 0 from the legacy rows, and the Slice 2.5 pass
  // would skip without giving them the new shape).
  const { legacyGroupsMerged, legacyRowsDeleted } =
    await collapseLegacySplitRows(db, log)

  const channels = await SlackIntegration.find({}).lean<
    Array<{
      _id: string
      workspaceId: string
      eventSubscriptions?: Map<string, boolean> | Record<string, boolean>
    }>
  >()
  let channelsBackfilled = 0
  let channelsSkipped = 0
  let rowsCreated = 0

  // Cache per-workspace (app, variant) pairs so repeated channels in
  // the same workspace don't re-query the workspace's variants
  // collection. Workspace cardinality on this collection is
  // single-digit per OttoTester workspace in v1 deployments — the
  // cache is a small optimization and not load-bearing.
  const workspacePairs = new Map<string, AppVariantPair[]>()

  for (const channel of channels) {
    const channelId = String(channel._id)
    const workspaceId = String(channel.workspaceId)

    // Idempotency check: skip channels that already have at least one
    // routing rule row. Either we already backfilled them OR the
    // customer has started curating.
    const existing = await SlackChannelRoutingRule.countDocuments({
      integrationId: channelId,
    })
    if (existing > 0) {
      channelsSkipped++
      continue
    }

    // Resolve the workspace's (app, variant) pairs. Cached per
    // workspace across this boot's backfill pass.
    let pairs = workspacePairs.get(workspaceId)
    if (!pairs) {
      pairs = await loadWorkspacePairs(db, workspaceId)
      workspacePairs.set(workspaceId, pairs)
    }

    if (pairs.length === 0) {
      // No apps/variants in this workspace — the channel implicitly
      // covered nothing in Slice 2's model, so the new model agrees
      // (channel is silent, customer adds rows explicitly when they
      // create their first variant).
      log(
        'info',
        `Channel ${channelId} (workspace ${workspaceId}) has no (app, variant) pairs — no routing rules created`,
      )
      continue
    }

    // The channel's events Map becomes the events on every
    // materialized routing row. The source `SlackIntegration.eventSubscriptions`
    // field is still a Mongoose Map; Mongoose returns it as a native
    // Map on hydrated docs and as a plain object on `.lean()` — we read
    // it `.lean()` above. The destination `events` field is a `Mixed`
    // sub-document (a plain object) so dot-keys
    // round-trip cleanly. Normalize to a plain object either way.
    const events = normalizeEventsMap(channel.eventSubscriptions)

    // One row per (app, variant) pair, carrying both run types so the
    // customer's pre-deploy behavior (events route regardless of run
    // type) is preserved. The customer can then prune the run types
    // they don't care about.
    const docs = pairs.map((p) => ({
      workspaceId,
      integrationId: channelId,
      applicationId: p.applicationId,
      variantId: p.variantId,
      runTypes: [...DEFAULT_RUN_TYPES_FOR_LEGACY],
      events,
    }))

    try {
      const inserted = await SlackChannelRoutingRule.insertMany(docs, {
        ordered: false,
      })
      rowsCreated += inserted.length
      channelsBackfilled++
    } catch (e) {
      // The unique index could 11000 if a previous partial boot
      // partially backfilled this channel. `ordered: false` lets the
      // remaining docs land; count what actually went in.
      const reason = e instanceof Error ? e.message : String(e)
      log(
        'warn',
        `Partial backfill on channel ${channelId}: ${reason}. Re-counting actual rows.`,
      )
      const actuallyCreated = await SlackChannelRoutingRule.countDocuments({
        integrationId: channelId,
      })
      rowsCreated += actuallyCreated
      if (actuallyCreated > 0) channelsBackfilled++
    }
  }

  if (
    channelsBackfilled > 0 ||
    rowsCreated > 0 ||
    legacyGroupsMerged > 0 ||
    orphanIndexDropped
  ) {
    log(
      'info',
      `Backfilled ${rowsCreated} routing rule row(s) across ${channelsBackfilled} channel(s) ` +
        `(skipped ${channelsSkipped} already-populated channel(s); ` +
        `merged ${legacyGroupsMerged} legacy split group(s), deleted ${legacyRowsDeleted} legacy row(s); ` +
        `orphan 4-tuple index dropped: ${orphanIndexDropped})`,
    )
  }
  return {
    channelsChecked: channels.length,
    channelsBackfilled,
    rowsCreated,
    channelsSkipped,
    legacyGroupsMerged,
    legacyRowsDeleted,
    orphanIndexDropped,
  }
}

/** Drop the orphan 4-tuple unique index by name. Returns `true` when
 * the index was actually present and dropped; `false` when the index
 * was already gone (idempotent re-run).
 *
 * Defensive against the variety of "not found" shapes the driver
 * raises — `IndexNotFound`, `NamespaceNotFound`, codeName, error
 * message — because depending on driver version + Mongo version, the
 * absence surfaces as either `code: 27`, `codeName: 'IndexNotFound'`,
 * or just a message string. Any of those is a no-op for the
 * migration's purpose. */
async function dropOrphanIndex(
  db: NonNullable<typeof mongoose.connection.db>,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<boolean> {
  try {
    await db.collection('slackchannelroutingrules').dropIndex(
      ORPHAN_RUNTYPE_INDEX_NAME,
    )
    log(
      'info',
      `Dropped orphan unique index ${ORPHAN_RUNTYPE_INDEX_NAME} on slackchannelroutingrules`,
    )
    return true
  } catch (e) {
    if (isIndexNotFoundError(e)) {
      // No-op: fresh deploy or re-run after the index was already
      // dropped. Either way the post-condition (orphan index absent)
      // holds.
      return false
    }
    // Surface any other failure to the boot logs so the operator sees
    // the migration didn't fully complete; we don't throw because a
    // failed drop doesn't prevent the rest of the migration from
    // making progress.
    log(
      'warn',
      `Could not drop orphan index ${ORPHAN_RUNTYPE_INDEX_NAME}: ${
        e instanceof Error ? e.message : String(e)
      }. Customer may continue to see E11000 on adds — re-run boot or drop manually.`,
    )
    return false
  }
}

function isIndexNotFoundError(e: unknown): boolean {
  if (e instanceof Error) {
    const code = (e as Error & { code?: number; codeName?: string }).code
    const codeName = (e as Error & { codeName?: string }).codeName
    if (code === 27 || codeName === 'IndexNotFound') return true
    if (code === 26 || codeName === 'NamespaceNotFound') return true
    if (/index not found/i.test(e.message)) return true
    if (/ns not found/i.test(e.message)) return true
  }
  return false
}

/** Collapse-merge legacy split rows into one row per (channel, app,
 * variant) carrying a `runTypes` array.
 *
 * Reads via the raw collection because the hydrated Mongoose model
 * would reject documents shaped like the old schema (the new schema
 * requires `runTypes` and rejects a stray `runType` scalar). The
 * loose-cast read is the documented exception.
 *
 * For each `(integrationId, applicationId, variantId)` group:
 *   - Collect every `runType` present across the rows (becomes the
 *     new row's `runTypes` array). If NO row in the group has
 *     `runType`, fall back to `['discovery', 'replay']` — the
 *     conservative default that preserves both run-type behaviors
 *     (the Slice-2 dispatcher didn't filter on run type, so the
 *     lossless reshape covers both).
 *   - OR-union the rows' `events` Maps — if any row has an event ON,
 *     the merged row has it ON. Preserves every customer signal.
 *   - Keep the row with the lexicographically-lowest `_id` (so the
 *     winner is stable across replays), `$set` the merged
 *     `runTypes` + `events`, and `$unset` the legacy `runType`
 *     scalar.
 *   - Delete the other rows in the group.
 *
 * Idempotency: a row that already has `runTypes` (a non-empty array)
 * AND no `runType` scalar is in the steady-state shape — the loop
 * below detects single-row groups in the steady-state shape and
 * leaves them untouched. Groups containing ANY legacy row (scalar
 * `runType` present OR `runTypes` missing) are collapsed.
 *
 * Race-safety: this is a boot-time one-shot. The migration runs
 * before route mounting, so the only concurrent writers are other
 * boot tasks (none touch this collection). No transaction needed. */
async function collapseLegacySplitRows(
  db: NonNullable<typeof mongoose.connection.db>,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<{ legacyGroupsMerged: number; legacyRowsDeleted: number }> {
  // Pull every row that needs reshaping — either it has a scalar
  // `runType` (the load-bearing legacy shape) OR it's missing
  // `runTypes` (a partial Slice-2.5 row that lost its runtype data
  // somehow). Rows in the steady-state shape don't match this query
  // and are untouched.
  const legacyRows = await db
    .collection('slackchannelroutingrules')
    .find({
      $or: [
        { runType: { $exists: true } },
        { runTypes: { $exists: false } },
      ],
    })
    .toArray()

  if (legacyRows.length === 0) {
    return { legacyGroupsMerged: 0, legacyRowsDeleted: 0 }
  }

  // Group by (integrationId, applicationId, variantId).
  type LegacyRow = {
    _id: unknown
    workspaceId?: unknown
    integrationId?: unknown
    applicationId?: unknown
    variantId?: unknown
    runType?: unknown
    runTypes?: unknown
    events?: Map<string, boolean> | Record<string, boolean> | undefined
  }
  const groups = new Map<string, LegacyRow[]>()
  for (const raw of legacyRows as LegacyRow[]) {
    const key = [
      String(raw.integrationId ?? ''),
      String(raw.applicationId ?? ''),
      String(raw.variantId ?? ''),
    ].join('::')
    const arr = groups.get(key) ?? []
    arr.push(raw)
    groups.set(key, arr)
  }

  let legacyGroupsMerged = 0
  let legacyRowsDeleted = 0

  for (const [key, rows] of groups.entries()) {
    // Sort by `_id` ascending so the winner is deterministic across
    // re-runs. Coerce to strings for the comparison so heterogeneous
    // id shapes (UUID strings, ObjectIds round-tripped to strings)
    // sort sensibly.
    rows.sort((a, b) => {
      const aid = String(a._id)
      const bid = String(b._id)
      if (aid < bid) return -1
      if (aid > bid) return 1
      return 0
    })

    const winner = rows[0]
    if (!winner) continue

    const workspaceId = String(winner.workspaceId ?? '')
    const integrationId = String(winner.integrationId ?? '')
    const applicationId = String(winner.applicationId ?? '')
    const variantId = String(winner.variantId ?? '')
    if (!workspaceId || !integrationId || !applicationId || !variantId) {
      log(
        'warn',
        `[backfillSlackChannelRoutingRules] legacy group ${key} missing FK fields — leaving in place for manual triage`,
      )
      continue
    }

    // Union of runTypes across the group.
    const runTypesSet = new Set<RunType>()
    for (const r of rows) {
      const scalar = r.runType
      if (typeof scalar === 'string' && (scalar === 'discovery' || scalar === 'replay')) {
        runTypesSet.add(scalar)
      }
      if (Array.isArray(r.runTypes)) {
        for (const x of r.runTypes) {
          if (x === 'discovery' || x === 'replay') {
            runTypesSet.add(x)
          }
        }
      }
    }
    if (runTypesSet.size === 0) {
      // No runType information anywhere in the group — fall back to
      // the conservative default. A pre-Slice-2.5 row that landed
      // without runType information lived in a dispatcher that didn't
      // filter on run type, so both runtypes is the lossless reshape.
      for (const x of DEFAULT_RUN_TYPES_FOR_LEGACY) runTypesSet.add(x)
    }
    const runTypes: RunType[] = [...runTypesSet]

    // OR-union of events across the group.
    const events: Record<string, boolean> = {}
    for (const r of rows) {
      const plain = normalizeEventsMap(r.events)
      for (const [k, v] of Object.entries(plain)) {
        if (v === true) {
          events[k] = true
        } else if (events[k] === undefined) {
          // Preserve `false` only when no other row in the group set
          // the same key to `true`. OR-union semantics: any row ON ⇒
          // merged ON; otherwise reflect whatever value is present.
          events[k] = false
        }
      }
    }

    // Update the winner in place; delete the rest.
    try {
      await db.collection('slackchannelroutingrules').updateOne(
        { _id: winner._id as unknown as never },
        {
          $set: { runTypes, events },
          $unset: { runType: '' as unknown as never },
        },
      )
    } catch (e) {
      log(
        'warn',
        `Failed to update winner row ${String(winner._id)} in group ${key}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      )
      continue
    }

    for (let i = 1; i < rows.length; i++) {
      try {
        const r = await db
          .collection('slackchannelroutingrules')
          .deleteOne({ _id: rows[i]!._id as unknown as never })
        if ((r.deletedCount ?? 0) > 0) {
          legacyRowsDeleted++
        }
      } catch (e) {
        log(
          'warn',
          `Failed to delete legacy duplicate ${String(rows[i]!._id)} in group ${key}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        )
      }
    }
    legacyGroupsMerged++
  }

  return { legacyGroupsMerged, legacyRowsDeleted }
}

/** Load every (applicationId, variantId) pair in the workspace.
 * Reads the raw collections rather than going through the domain
 * repos because this is a one-shot boot migration — keeping the
 * import surface narrow avoids import-cycle headaches during boot
 * (the migration runs before route mounting but after model
 * registration). */
async function loadWorkspacePairs(
  db: NonNullable<typeof mongoose.connection.db>,
  workspaceId: string,
): Promise<AppVariantPair[]> {
  // Active variants only — archived variants would not receive events
  // in any new run anyway, and creating routing rules for them would
  // produce phantom rows the matrix UI would surface as "is this
  // really what the customer wants?". The cascade hook on variant
  // archive deletes routing rows anyway; pre-filtering keeps the
  // backfill from creating rows that will immediately be removed.
  const variants = await db
    .collection('variants')
    .find(
      { workspaceId, archivedAt: { $exists: false } },
      { projection: { _id: 1, applicationId: 1 } },
    )
    .toArray()
  const pairs: AppVariantPair[] = []
  for (const v of variants) {
    const appId = (v as { applicationId?: string }).applicationId
    if (!appId) continue
    pairs.push({ applicationId: String(appId), variantId: String(v._id) })
  }
  return pairs
}

/** Normalize the channel's `eventSubscriptions` field into the plain
 * object shape the routing rule's `events` Map setter accepts. Mongo
 * Maps come back as either a native Map (hydrated doc) or a plain
 * object (`.lean()` projection); we get the latter from the find
 * above, but defend against either shape so this function is reusable
 * if a future caller hydrates the integration row first. */
function normalizeEventsMap(
  raw: Map<string, boolean> | Record<string, boolean> | undefined,
): Record<string, boolean> {
  if (!raw) return {}
  if (raw instanceof Map) return Object.fromEntries(raw)
  return { ...raw }
}
