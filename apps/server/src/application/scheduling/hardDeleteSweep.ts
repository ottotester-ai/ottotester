/**
 * Hard-delete sweep — Phase 5c-2.
 *
 * Runs once per day at 03:00 UTC. Finds orgs and workspaces whose
 * `deletedAt` is older than `RECOVERY_WINDOW_DAYS` and removes them:
 * their stored files first (run files and data set files), then their
 * records through the repository cascades (every workspace-scoped doc,
 * every member, the workspace, and the org as appropriate). See
 * `application/provisioning/hardDelete.ts` for why files go first.
 *
 * Idempotency:
 *   - Each cascade helper is safe to re-run; a partial failure on
 *     one entity doesn't poison the others.
 *   - The `running` mutex prevents the same process from starting a
 *     second sweep on top of a still-running one (e.g. clock jitter
 *     or a slow cascade pushing into the next scheduled tick).
 *   - Multi-process leader election is NOT handled here — production
 *     deployments running >1 instance would have two sweeps fire at
 *     03:00. Both would race to delete the same docs; Mongo's idempotent
 *     `deleteMany` makes that safe but wasteful. Real production
 *     deferral: pin the sweep to a designated "primary" instance via
 *     env flag, OR move to a job queue (BullMQ etc.) when one ships.
 *
 * Schedule: simple `setInterval` ticking every minute, firing the
 * sweep when `now.getUTCHours() === 3 && now.getUTCMinutes() === 0`
 * (a single-minute window). `lastFiredDay` is set ONLY after a
 * successful sweep, so a transient failure (DB blip, cascade error)
 * still gets retried on the next tick that same minute and again the
 * next day. No external cron library needed; the sweep is rare
 * enough that minute-precision is fine.
 *
 * No boot-time catch-up: a missed sweep day is self-correcting
 * because items past the cutoff are still past the cutoff on the
 * next sweep.
 */
import { listOrgsPastRecoveryWindow } from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesPastRecoveryWindow } from '@server/domain/workspaces/workspaceRepository.js'
import { hardDeleteOrg, hardDeleteWorkspace } from '@server/application/provisioning/hardDelete.js'
import {
  listSuiteIdsPastArchiveWindow,
  hardDeleteByIds as hardDeleteSuiteIds,
} from '@server/domain/testSuites/suiteRepository.js'
import {
  listVariantIdsPastArchiveWindow,
  hardDeleteByIds as hardDeleteVariantIds,
} from '@server/domain/variants/variantRepository.js'
import { cascadeVariantsHardDelete as cascadeSlackRoutingForVariants } from '@server/domain/slack/routingRules/index.js'
import {
  listUsersPastRecoveryWindow,
  deleteOrphanUser,
  UserNotOrphanError,
  UserIsSuperadminError,
  UserNotFoundError,
} from '@server/domain/users/index.js'
import { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/index.js'

const SWEEP_HOUR_UTC = 3
const SWEEP_MINUTE_UTC = 0
const TICK_INTERVAL_MS = 60_000

/** Recovery window for archived TestSuites + Variants. Applies
 * to every archived entity regardless of `ciProtected` — the marker
 * gates the deletion confirmation contract, but the archive lifecycle
 * (soft-delete → 30-day recovery → hard-delete sweep) is universal.
 * Distinct from `RECOVERY_WINDOW_DAYS` (which governs workspace/org
 * soft-delete) so the two windows can diverge if product requirements
 * pull them apart. Today both happen to be 30 days. */
export const ARCHIVE_WINDOW_DAYS = 30
const ARCHIVE_WINDOW_MS = ARCHIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000

let running = false
let lastFiredDay: string | null = null
let timer: NodeJS.Timeout | null = null

interface SweepResult {
  orgs: number
  workspaces: number
  /** Hard-deleted user accounts whose deletion hold expired. */
  users: number
  /** Hard-deleted TestSuites whose archive window expired. */
  archivedSuites: number
  /** Hard-deleted Variants whose archive window expired. */
  archivedVariants: number
}

/** Run the sweep once. Idempotent and safe to call manually. */
export async function runHardDeleteSweep(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<SweepResult> {
  if (running) {
    log('warn', 'sweep already running — skipping overlapping invocation')
    return { orgs: 0, workspaces: 0, users: 0, archivedSuites: 0, archivedVariants: 0 }
  }
  running = true
  try {
    const orgIds = await listOrgsPastRecoveryWindow()
    const wsIds = await listWorkspacesPastRecoveryWindow()
    const archiveCutoff = new Date(Date.now() - ARCHIVE_WINDOW_MS)
    const suiteIds = await listSuiteIdsPastArchiveWindow(archiveCutoff)
    const variantIds = await listVariantIdsPastArchiveWindow(archiveCutoff)
    log(
      'info',
      `sweep: ${orgIds.length} expired org(s), ${wsIds.length} expired workspace(s), ` +
      `${suiteIds.length} expired archived suite(s), ${variantIds.length} expired archived variant(s)`,
    )

    // Hard-delete orgs first; the cascade includes their workspaces
    // (whether or not the workspace had its own expired clock). Then
    // sweep the surviving expired workspaces (orphan from active
    // orgs whose workspaces alone were soft-deleted).
    let orgCount = 0
    for (const id of orgIds) {
      try {
        await hardDeleteOrg(id, log)
        orgCount++
      } catch (err) {
        log('warn', `org ${id} cascade failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    let wsCount = 0
    for (const id of wsIds) {
      try {
        const result = await hardDeleteWorkspace(id, log)
        if (result.workspaceDeleted) wsCount++
      } catch (err) {
        log('warn', `workspace ${id} cascade failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // Purge accounts whose deletion hold has expired.
    // Runs AFTER the org/workspace sweeps above so a user's solely-owned
    // orgs are already gone — leaving them an orphan (zero memberships),
    // which is `deleteOrphanUser`'s precondition. If their orgs weren't
    // purged this tick (a cascade failed, or clock skew) they're not yet
    // an orphan → `UserNotOrphanError` → skip and retry next sweep, rather
    // than force a delete that would strand data. Reuses the same hard
    // delete + `user.deleted` audit shape as the superadmin orphan-delete;
    // `meta.via` distinguishes the sweep from the admin action.
    const userIds = await listUsersPastRecoveryWindow()
    let userCount = 0
    for (const uid of userIds) {
      let purge: Awaited<ReturnType<typeof deleteOrphanUser>>
      try {
        purge = await deleteOrphanUser(uid)
      } catch (err) {
        if (err instanceof UserNotOrphanError) {
          log('info', `user ${uid} not yet an orphan — deferring purge to next sweep`)
          continue
        }
        if (err instanceof UserNotFoundError) continue // already gone
        if (err instanceof UserIsSuperadminError) {
          log('warn', `user ${uid} holds a superadmin grant — skipping purge (revoke first)`)
          continue
        }
        log('warn', `user ${uid} purge failed: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      // Count the purge BEFORE the audit write so a failed audit record
      // can never mask a completed hard delete. Best-effort audit with the
      // delete-time snapshot, matching the `user.deleted` shape the
      // superadmin orphan-delete records (before = identity snapshot,
      // after = per-collection counts); `meta.via` distinguishes the
      // sweep from the admin action.
      // `record()` (not `auditedAction`) is deliberate: the skip cases
      // above are expected, not failures, so they must not write
      // failure rows — which a success/failure wrapper would.
      userCount++
      try {
        await auditRepo.record({
          action: AUDIT_ACTIONS.user.deleted,
          actorUserId: uid, // the user's own scheduled deletion completing
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: uid,
          before: purge.before,
          after: { deletedCounts: purge.deletedCounts },
          meta: { via: 'hardDeleteSweep', email: purge.before.email },
          result: 'success',
        })
      } catch (err) {
        log('warn', `user ${uid} purged but audit write failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (userIds.length > 0) {
      log('info', `purged ${userCount}/${userIds.length} expired account(s)`)
    }

    // CI-archive sweep. Independent of the org/workspace
    // cascade above — these are entities customers explicitly archived
    // (typically because a CI integration's reference moved on), not
    // entities that fell out of an org/workspace soft-delete. If a
    // workspace's cascade already hard-deleted these rows, the bulk
    // deleteMany here is a harmless no-op.
    let archivedSuites = 0
    try {
      archivedSuites = await hardDeleteSuiteIds(suiteIds)
    } catch (err) {
      log('warn', `archived-suite sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    let archivedVariants = 0
    try {
      // Defense-in-depth: the variant archive route already cascade-
      // deletes Slack routing rules at archive time. This second
      // cascade catches any rows that were created BEFORE the archive
      // cascade route landed AND covers the no-route-archive code
      // path (e.g. the workspace cascade archived a variant directly
      // via repo). The deleteMany is a no-op when there are no
      // matching rows. Failure here is logged but doesn't block the
      // variant hard-delete itself.
      try {
        const routingCascade = await cascadeSlackRoutingForVariants(variantIds)
        if (routingCascade.deleted > 0) {
          log(
            'info',
            `cascaded ${routingCascade.deleted} Slack routing rule row(s) for hard-deleted variants`,
          )
        }
      } catch (err) {
        log('warn', `Slack routing rule cascade failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      archivedVariants = await hardDeleteVariantIds(variantIds)
    } catch (err) {
      log('warn', `archived-variant sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    return { orgs: orgCount, workspaces: wsCount, users: userCount, archivedSuites, archivedVariants }
  } finally {
    running = false
  }
}

/** Start the daily ticker. Idempotent — calling twice is a no-op. */
export function startHardDeleteSweep(
  log: (level: 'info' | 'warn', msg: string) => void = (lvl, msg) => console.log(`[hardDeleteSweep] ${lvl}: ${msg}`),
): void {
  if (timer) return
  log('info', `started; will fire daily at ${SWEEP_HOUR_UTC}:00 UTC`)

  timer = setInterval(() => {
    const now = new Date()
    const dayKey = now.toISOString().slice(0, 10) // YYYY-MM-DD
    // Single-minute fire window: 03:00 UTC exactly. The hour-only
    // gate fires for any minute in 03:xx, which combined with
    // `lastFiredDay` would still only run once per day — but it
    // looked like a 60-minute window and made the schedule
    // ambiguous. Pin to one minute.
    if (now.getUTCHours() !== SWEEP_HOUR_UTC) return
    if (now.getUTCMinutes() !== SWEEP_MINUTE_UTC) return
    if (lastFiredDay === dayKey) return

    void runHardDeleteSweep(log)
      .then(() => {
        // Mark the day done ONLY on success. A failed sweep is NOT
        // retried within the same minute: `TICK_INTERVAL_MS` is 60s
        // and the gate requires `getUTCMinutes() === 0`, so the next
        // matching tick is tomorrow's 03:00. Items past the cutoff
        // are still past the cutoff next sweep, so a one-day miss
        // is self-correcting at the cost of one extra day on disk.
        lastFiredDay = dayKey
      })
      .catch(err => {
        log('warn', `sweep failed: ${err instanceof Error ? err.message : String(err)} — will retry tomorrow at 03:00 UTC`)
      })
  }, TICK_INTERVAL_MS)
}

/** Test-only: stop the ticker. */
export function stopHardDeleteSweep(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
