/**
 * Assign every run template to one pool — manual, scheduler, or CI.
 *
 * ## Why
 *
 * Before this change all three ways of starting a run read one
 * variant-wide list of templates, so a single row could be what you pick by hand AND what
 * tonight's schedule runs AND what CI runs on the next commit. Editing it
 * anywhere changed it everywhere, with no warning.
 *
 * Now a template belongs to exactly one pool. Existing rows carry
 * no pool, and the schema default ('manual') is not enough on its own: a
 * template a schedule already points at would land in the manual pool and
 * the schedule's binding would then be a cross-pool reference — precisely
 * what the new rule forbids. This migration reads what actually references
 * each row and assigns from that.
 *
 * ## The rule
 *
 * Every template starts in `manual`. Then, for each consuming pool in turn
 * (scheduler, then CI), for every template its consumers reference:
 *
 *   - Reserved (already claimed by another pool, or `isDefault`)
 *       → clone the row into this pool and repoint this pool's references
 *         at the clone. The original stays where it is.
 *   - Otherwise
 *       → move the row into this pool. References already point at it and
 *         are left untouched.
 *
 * `isDefault` rows are reserved because they are the three per-kind
 * templates the Run, Resume and Explore buttons open (slice 2). Taking one
 * into the scheduler pool would leave a variant without the default its
 * manual surface needs.
 *
 * Cloning rather than picking a winner is deliberate: a template serving
 * two pools has no non-arbitrary winner, and assigning it to one takes it
 * away from the other — so
 * "nothing that runs today stops running" could not hold.
 *
 * ## Safety
 *
 * Idempotent. On a second run every reference already points at a row
 * inside its own pool, so no template resolves as needing a move or a
 * clone and nothing is written. Best-effort, matching the adjacent boot
 * migrations: a failure is logged and does not prevent startup. Logs
 * counts only, never names or ids.
 *
 * A failure is not free, though, and the log line says so. A row this pass
 * does not reach has no `pool` at all — schema defaults apply when a
 * document is created, not when an existing one is read, and `lean()` skips
 * them outright — so it matches no pool-narrowed query and vanishes from
 * every list until the pass runs cleanly.
 */
import { RunTemplate, type RunTemplatePool } from '@server/db/models/RunTemplate.js'
import { ScheduledRun } from '@server/db/models/ScheduledRun.js'
import { TriggerRule } from '@server/db/models/TriggerRule.js'
import { randomUUID } from 'crypto'

export interface AssignRunTemplatePoolsResult {
  /** Rows given a pool for the first time (every row without one). */
  assigned: number
  /** Rows moved out of manual into the pool that references them. */
  moved: number
  /** Copies made for a pool that could not take the original. */
  cloned: number
}

/** The two pools whose references live in their own collection. `manual`
 * is the starting point rather than a claimant — nothing stores a
 * "manual reference," which is why it is the default. */
const CLAIMING_POOLS: {
  pool: Exclude<RunTemplatePool, 'manual'>
  /** Every templateId this pool's consumers reference today. */
  referencedIds: () => Promise<string[]>
  /** Repoint this pool's references from one template to a clone. */
  repoint: (fromId: string, toId: string) => Promise<void>
}[] = [
  {
    pool: 'scheduler',
    referencedIds: async () => ScheduledRun.distinct('templateId'),
    repoint: async (fromId, toId) => {
      await ScheduledRun.updateMany({ templateId: fromId }, { $set: { templateId: toId } })
    },
  },
  {
    pool: 'ci',
    referencedIds: async () => TriggerRule.distinct('templateId'),
    repoint: async (fromId, toId) => {
      await TriggerRule.updateMany({ templateId: fromId }, { $set: { templateId: toId } })
    },
  },
]

export async function assignRunTemplatePools(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<AssignRunTemplatePoolsResult> {
  const result: AssignRunTemplatePoolsResult = { assigned: 0, moved: 0, cloned: 0 }

  try {
    // Step 1 — every row without a pool starts in manual. Rows that a
    // schedule or a CI rule references are corrected in step 2; doing it
    // in this order means a row nothing references needs no second pass,
    // and a re-run finds nothing here at all.
    const seeded = await RunTemplate.updateMany(
      { pool: { $exists: false } },
      { $set: { pool: 'manual' } },
    )
    result.assigned = seeded.modifiedCount ?? 0

    // Step 2 — hand each referenced row to the pool that references it,
    // or give that pool a copy when the row is not free to move.
    for (const { pool, referencedIds, repoint } of CLAIMING_POOLS) {
      const ids = (await referencedIds()).filter((id): id is string => Boolean(id))
      if (ids.length === 0) continue

      // Only rows still sitting outside this pool are candidates. On a
      // re-run every one of these is already in `pool`, so the query
      // returns nothing and the loop body never executes.
      const candidates = await RunTemplate.find({
        _id: { $in: ids },
        pool: { $ne: pool },
      }).lean<Record<string, unknown>[]>()

      for (const row of candidates) {
        const id = String(row._id)
        // Reserved: a default belongs to the manual surface, and a row
        // already moved into the other claiming pool is spoken for.
        const reserved = Boolean(row.isDefault) || row.pool !== 'manual'

        if (!reserved) {
          await RunTemplate.updateOne({ _id: id }, { $set: { pool } })
          result.moved++
          continue
        }

        // Clone. Strip the identity fields and let the copy take a fresh
        // `_id`; everything else — including the per-kind fields the
        // discriminator carries — is copied verbatim so the pool's runs
        // behave exactly as they did before. `isDefault` does NOT carry
        // over: the copy is a working template in its own pool, not that
        // pool's default.
        //
        // The write goes through the raw driver, NOT `RunTemplate.create`.
        // The base model's strict mode silently drops every per-kind path
        // (`aiInstructions`, `suiteId`, `phaseFilter`, …) — the same trap
        // documented on `updateOneByIdInWorkspace`, and here it would
        // produce a copy that runs differently from the row it replaced.
        // The source row is already schema-valid, so nothing is lost by
        // skipping validation on a verbatim copy of it.
        const { _id: _drop, __v: _dropVersion, createdAt: _dropCreated, updatedAt: _dropUpdated, ...rest } = row
        const cloneId = randomUUID()
        const clone: Record<string, unknown> = {
          ...rest,
          _id: cloneId,
          pool,
          isDefault: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        }
        await RunTemplate.collection.insertOne(clone as never)
        await repoint(id, cloneId)
        result.cloned++
      }
    }

    if (result.assigned > 0 || result.moved > 0 || result.cloned > 0) {
      // The caller supplies the module prefix, matching the adjacent boot
      // migrations — self-prefixing here would double it in the log line.
      log(
        'info',
        `assigned ${result.assigned} template(s) a pool; ` +
          `moved ${result.moved} to the pool that uses them; ` +
          `made ${result.cloned} copy(ies) for a second pool`,
      )
    }
    return result
  } catch (err) {
    // Best-effort, as with the adjacent boot migrations: a failed boot takes
    // the whole service down, and this is recoverable by rebooting.
    //
    // Be clear about what "recoverable" costs in the meantime. The schema
    // default does NOT rescue an unassigned row — Mongoose applies defaults
    // when a document is created, not when an existing one is read, and
    // `lean()` reads skip them entirely. So a row this pass did not reach
    // has no `pool` at all, matches no pool-narrowed query, and disappears
    // from every list; a schedule or a CI rule pointing at one starts
    // failing its binding check with "belongs somewhere else". The log says
    // so rather than reading as a shrug.
    log(
      'warn',
      `FAILED: ${(err as Error)?.message ?? String(err)} — templates left without a pool ` +
        `are missing from every list, and schedules or CI rules using them will be rejected ` +
        `until this runs cleanly. Fix the cause and restart.`,
    )
    return result
  }
}
