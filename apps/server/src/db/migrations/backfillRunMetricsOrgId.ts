/**
 * Backfill `orgId` on older `RunMetrics` docs.
 *
 * An `orgId` field was added to the `RunMetrics` BI rollup so the
 * billing subsystem can reconcile usage per org — `RunMetrics` is
 * the authoritative source the per-`(orgId, period)` usage cache
 * is recomputed from. New rollups carry `orgId` at write
 * time (the materializer denormalizes it from the run's workspace);
 * rollups written before that lack the field.
 *
 * Strategy
 * ────────
 * `RunMetrics` already carries `workspaceId`, and `Workspace.orgId`
 * is the FK to the owning org. For every `RunMetrics` doc missing
 * `orgId`, resolve the org from its `workspaceId` via the
 * `workspaces` collection and stamp it:
 *
 *   - workspace found        → stamp `Workspace.orgId`
 *   - workspace missing      → skipped, counted as an orphan, logged
 *                              (a RunMetrics whose workspace was
 *                              hard-deleted; nothing to resolve to)
 *
 * Cross-database
 * ──────────────
 * `RunMetrics` lives on the BI connection (`ottotester_bi`); the
 * `workspaces` collection lives on the OLTP connection. Both are
 * open by the time boot migrations run. This migration reads the
 * runMetrics cursor off the BI connection and resolves workspaces
 * off the OLTP connection — a deliberate cross-connection read, not
 * a join, with a per-`workspaceId` cache so each workspace is
 * fetched once regardless of how many runs reference it.
 *
 * Idempotency
 * ───────────
 * The cursor filters on `{ orgId: { $exists: false } }`. Once a
 * doc is stamped its `orgId` exists, so a second run skips it.
 * Orphan docs (no resolvable workspace) are *not* stamped — they
 * stay `orgId`-absent and are re-attempted on the next boot, which
 * is the desired behavior: if the workspace is somehow restored the
 * next run resolves it; if not, the doc remains a logged orphan and
 * billing reconciliation simply excludes it.
 *
 * Raw-collection access (no Mongoose model) on both connections —
 * consistent with the other boot migrations.
 */
import mongoose from 'mongoose'
import { getBiConnection } from '@server/db/biConnection.js'

export interface BackfillRunMetricsOrgIdResult {
  /** RunMetrics docs that were missing `orgId` and got stamped. */
  stamped: number
  /** RunMetrics docs whose `workspaceId` resolved to no workspace —
   * left `orgId`-absent and logged. */
  orphaned: number
}

export async function backfillRunMetricsOrgId(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillRunMetricsOrgIdResult> {
  const oltpDb = mongoose.connection.db
  if (!oltpDb) throw new Error('[backfillRunMetricsOrgId] mongoose.connection.db is undefined')

  // RunMetrics lives on the BI connection — `getBiConnection()`
  // throws if the boot path ordered this migration before
  // `connectBiDB()`, which would be a boot-ordering bug.
  const biDb = getBiConnection().db
  if (!biDb) throw new Error('[backfillRunMetricsOrgId] BI connection has no db handle')

  const runMetrics = biDb.collection('runMetrics')
  const workspaces = oltpDb.collection('workspaces')

  // Per-workspaceId cache: many RunMetrics docs share a workspace
  // (every run in that workspace), so resolve each workspace once.
  // `null` is a cached negative — workspace not found.
  const orgIdCache = new Map<string, string | null>()

  async function resolveOrgId(workspaceId: string): Promise<string | null> {
    const cached = orgIdCache.get(workspaceId)
    if (cached !== undefined) return cached
    const ws = await workspaces.findOne(
      { _id: workspaceId as unknown as never },
      { projection: { _id: 0, orgId: 1 } },
    )
    const orgId = ws?.orgId ? String(ws.orgId) : null
    orgIdCache.set(workspaceId, orgId)
    return orgId
  }

  let stamped = 0
  let orphaned = 0
  const orphanWorkspaceIds = new Set<string>()

  const cursor = runMetrics.find(
    { orgId: { $exists: false } },
    { projection: { _id: 1, workspaceId: 1 } },
  )
  for await (const doc of cursor) {
    const workspaceId = doc.workspaceId as string
    const orgId = await resolveOrgId(workspaceId)
    if (orgId === null) {
      orphaned++
      orphanWorkspaceIds.add(workspaceId)
      continue
    }
    await runMetrics.updateOne({ _id: doc._id }, { $set: { orgId } })
    stamped++
  }

  if (stamped > 0) {
    log('info', `Stamped orgId on ${stamped} RunMetrics doc(s)`)
  }
  if (orphaned > 0) {
    log(
      'warn',
      `${orphaned} RunMetrics doc(s) across ${orphanWorkspaceIds.size} workspaceId(s) had no ` +
      `resolvable workspace — left orgId-absent (workspace hard-deleted)`,
    )
  }

  return { stamped, orphaned }
}
