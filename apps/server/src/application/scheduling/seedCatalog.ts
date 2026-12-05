/**
 * seedCatalog — boot-time reconciliation of the in-memory job
 * registry against the Mongo `ScheduledJob` catalog.
 *
 * **When this runs.** Once per server boot. Idempotent — calling
 * twice in a row is a no-op against the database (the second pass
 * sees the same registry + same Mongo state and writes nothing
 * meaningful).
 *
 * **Three reconciliation paths.**
 *   1. **Registered + Mongo row missing** → create a fresh row with
 *      registry defaults. Status defaults to `active`, alerts to
 *      `silent`. `nextRunAt` is computed via `cronResolver` from the
 *      registry's `defaultCron` + `defaultTimezone`.
 *   2. **Registered + Mongo row exists** → set `registered: true`,
 *      refresh code-owned metadata (display name, description,
 *      maxDurationSec, definitionHash, editPolicy). Operator-owned
 *      fields (cron, timezone, status, onFailure) are NOT touched —
 *      a previous operator pause survives a deploy. **Exception:**
 *      for `editPolicy === 'code-owned-schedule'` rows, cron +
 *      timezone are refreshed too (they're code-owned for that
 *      policy).
 *   3. **Mongo row exists but jobId no longer in registry** → flip
 *      `registered: false`. Runner skips on next tick; the admin UI
 *      shows a "no longer registered — Delete?" banner.
 *
 * **Creator on seeder-created rows.** Fresh rows use the sentinel
 * `'system:boot-seeder'` as `createdBy` — there's no operator
 * involved at boot. Mirrors the `'system:bootstrap'` convention from
 * the superadmin-grant module.
 */
import {
  createForNewRegistration,
  findByJobId,
  markUnregisteredExcept,
  refreshCodeOwnedMetadata,
  refreshCodeOwnedScheduleFields,
  setNextRunAt,
} from '@server/domain/scheduledJobs/index.js'
import {
  computeDefinitionHash,
  listRegisteredJobs,
} from './jobRegistry.js'
import { resolveNextRunAt } from './cronResolver.js'

/** Sentinel actor recorded as `createdBy` on seeder-created rows.
 * The audit-log surface never queries for this id but recording it
 * keeps the row self-describing — "this row was created by the
 * automatic boot-time reconciliation, not by an operator." */
export const SYSTEM_BOOT_SEEDER = 'system:boot-seeder'

export interface SeedCatalogResult {
  /** Newly-created rows for jobs first-seen in this build. */
  created: number
  /** Existing rows whose code-owned metadata was refreshed. */
  refreshed: number
  /** Rows whose jobId is no longer in the registry; flipped to
   * `registered: false`. */
  unregistered: number
}

/** Reconcile the in-memory registry against the Mongo catalog. See
 * file header for the per-row decision tree. Returns counts for
 * boot-log surfacing. */
export async function seedCatalog(
  log: (level: 'info' | 'warn', msg: string) => void = (lvl, msg) =>
    console.log(`[scheduledJobs/seed] ${lvl}: ${msg}`),
): Promise<SeedCatalogResult> {
  const registered = listRegisteredJobs()
  const now = new Date()
  let created = 0
  let refreshed = 0

  for (const def of registered) {
    const hash = computeDefinitionHash(def)
    const existing = await findByJobId(def.jobId)

    if (!existing) {
      // Path 1 — fresh row. Compute initial nextRunAt.
      let nextRunAt: Date | undefined
      try {
        nextRunAt = resolveNextRunAt(def.defaultCron, def.defaultTimezone, now)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        log('warn', `${def.jobId}: cron/timezone parse failed at seed — ${reason}`)
        // Skip the create; an operator-supplied fix via the admin
        // UI on the next deploy will land normally. Better than
        // creating a row with no nextRunAt that silently never
        // runs.
        continue
      }
      // A job may seed itself non-active — e.g.
      // `modelPricingRefresh` with `MODEL_PRICING_REFRESH_ENABLED=false`.
      // Default is `active`.
      const seedStatus = def.defaultStatus ?? 'active'
      await createForNewRegistration({
        jobId: def.jobId,
        cron: def.defaultCron,
        timezone: def.defaultTimezone,
        maxDurationSec: def.maxDurationSec,
        displayName: def.displayName,
        description: def.description,
        definitionHash: hash,
        editPolicy: def.editPolicy,
        status: seedStatus,
        createdBy: SYSTEM_BOOT_SEEDER,
      })
      // Stamp the computed nextRunAt — `createForNewRegistration`
      // uses $setOnInsert which doesn't carry nextRunAt (kept off
      // the schema's required set so test fixtures can omit it).
      // Skip for a `disabled` seed: the model's contract is that a
      // disabled row has a cleared `nextRunAt` (resuming re-sets the
      // cadence). The runner skips non-active rows regardless, so
      // leaving nextRunAt unset keeps the row self-consistent.
      if (seedStatus !== 'disabled') {
        await setNextRunAt(def.jobId, nextRunAt)
      }
      created++
      log(
        'info',
        `${def.jobId}: created (cron="${def.defaultCron}" tz=${def.defaultTimezone} status=${seedStatus})`,
      )
      continue
    }

    // Path 2 — existing row. Always refresh code-owned metadata.
    // For code-owned-schedule rows, also refresh cron + timezone.
    if (def.editPolicy === 'code-owned-schedule') {
      await refreshCodeOwnedScheduleFields({
        jobId: def.jobId,
        cron: def.defaultCron,
        timezone: def.defaultTimezone,
        maxDurationSec: def.maxDurationSec,
        displayName: def.displayName,
        description: def.description,
        definitionHash: hash,
        editPolicy: def.editPolicy,
      })
      // If the code-owned cron/tz changed, recompute nextRunAt so
      // the runner picks up the new cadence on the next tick. Skip
      // for `disabled` rows: the operator explicitly cleared
      // nextRunAt and resuming requires re-setting cadence (see
      // ScheduledJob status semantics in the model file header).
      if (
        existing.status !== 'disabled' &&
        (existing.cron !== def.defaultCron || existing.timezone !== def.defaultTimezone)
      ) {
        try {
          const next = resolveNextRunAt(def.defaultCron, def.defaultTimezone, now)
          await setNextRunAt(def.jobId, next)
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          log('warn', `${def.jobId}: cron/timezone refresh failed — ${reason}`)
        }
      }
    } else {
      await refreshCodeOwnedMetadata({
        jobId: def.jobId,
        maxDurationSec: def.maxDurationSec,
        displayName: def.displayName,
        description: def.description,
        definitionHash: hash,
        editPolicy: def.editPolicy,
      })
    }
    refreshed++
  }

  // Path 3 — flip un-registered for every Mongo row whose jobId
  // is NOT in the current registry.
  const unregistered = await markUnregisteredExcept(registered.map((j) => j.jobId))

  log(
    'info',
    `seed complete: created=${created}, refreshed=${refreshed}, unregistered=${unregistered}`,
  )

  return { created, refreshed, unregistered }
}
