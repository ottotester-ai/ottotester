/**
 * jobRegistry — in-memory catalog of code-defined scheduled jobs.
 *
 * **What this is.** A module-load registration surface. Each job's
 * definition file imports `registerJob` and calls it once at module
 * load. The registry is a plain `Map<jobId, JobDefinition>` keyed on
 * the stable `jobId`. The boot seeder reads this map to populate the
 * Mongo catalog; the runner reads it on every tick to look up the
 * `run` function for a due row.
 *
 * **Why module-load (and not runtime).** Jobs must be reviewed via PR,
 * type-checked, and tested before they wire into the runner. The
 * admin UI explicitly does NOT have an "add job" path — every job
 * lands in code. A `registerJob` call at module load enforces that:
 * if a job isn't in code, it doesn't exist.
 *
 * **The seam between code and Mongo is the boot seeder
 * (`seedCatalog.ts`).** Adding a new job → seeder creates a fresh
 * row. Removing a job from code → seeder flips the row to
 * `registered: false`. Operators control cron/status/alerts via the
 * admin UI; code controls everything else.
 */
import { createHash } from 'crypto'
import type {
  ScheduledJobEditPolicy,
  ScheduledJobStatus,
} from '@server/domain/scheduledJobs/index.js'

/** Per-invocation context the runner passes to a job's `run`
 * function. */
export interface JobRunContext {
  /** Stable jobId for the row currently executing. */
  jobId: string
  /** The ScheduledJobRun row id; jobs may attach metadata to it via
   * the metrics/rowsTouched return. */
  runId: string
  /** Log helper. The runner captures these into the run row's
   * `logExcerpt` (capped). */
  log: (level: 'info' | 'warn' | 'error', msg: string) => void
  /** AbortSignal that fires when the runner enforces the per-job
   * timeout (`maxDurationSec`). Jobs that respect this surface a
   * cleaner shutdown than the runner's hard-kill. Optional to
   * consume — the runner will still time the job out either way. */
  abortSignal: AbortSignal
}

/** What a job's `run` function returns. The runner streams these
 * fields onto the ScheduledJobRun row. */
export interface JobRunResult {
  /** Structured metrics — written verbatim to the run row's
   * `metrics` field. Shape is per-job; the admin UI renders the
   * key/value pairs as-is. */
  metrics?: Record<string, unknown>
  /** Cached count of rows the job touched. Convenience surface for
   * the detail page; sometimes also present in `metrics`. */
  rowsTouched?: number
  /** Optional pointer into the observability sink (Phoenix) for the
   * full log. The runner falls back to the captured `logExcerpt`
   * when omitted. */
  logRef?: string
}

/** Why a job does not apply here, in the words the Scheduled Jobs page shows. */
export interface JobOff {
  /** The sentence beside the Off pill, naming what the job waits for:
   * "Off until this install has an Anthropic key." */
  reason: string
  /** What turns it on, for the job's own page. Absent when nothing an
   * operator adds would, as for a price list an install's account scope
   * rules out. */
  turnsOnWhen?: string
}

/** What `registerJob` accepts. */
export interface JobDefinition {
  /** Stable identifier shared with the Mongo row. Must be unique
   * across the registry. */
  jobId: string
  /** Human-readable name shown in the admin catalog. Refreshed by
   * the seeder onto every existing row. */
  displayName: string
  /** Short description shown in the catalog row + detail page. */
  description: string
  /** Default cron used when the seeder creates a fresh row. Existing
   * rows preserve operator edits unless `editPolicy ===
   * 'code-owned-schedule'`. */
  defaultCron: string
  /** Default IANA timezone for fresh rows. The boot seeder uses this
   * verbatim today; future work may default to the creator's
   * `user.timezone` when a row is created via an admin POST (out of
   * scope — the meta forbids operator-created jobs anyway). */
  defaultTimezone: string
  /** Hard per-invocation duration cap. The runner kills runs that
   * exceed this. Code-owned: refreshed by the seeder. */
  maxDurationSec: number
  /** Whether operators may retime the schedule. See the
   * `ScheduledJob` file header for the lock semantics. */
  editPolicy: ScheduledJobEditPolicy
  /** Status the seeder stamps on a FRESH row. Optional; the seeder
   * defaults to `'active'` when omitted (the original behavior).
   * This is a SEED only — it is applied via `$setOnInsert`, so once
   * a row exists the operator owns the status and a later deploy
   * never overwrites it. Used by
   * `modelPricingRefresh`, whose long-standing
   * `MODEL_PRICING_REFRESH_ENABLED=false` knob now seeds a `'disabled'`
   * row instead of suppressing a standalone boot timer.
   *
   * Deliberately NOT part of `computeDefinitionHash` — status is
   * operator-owned, so a seed-status flip must not announce a
   * "definition changed" on the detail page. */
  defaultStatus?: ScheduledJobStatus
  /**
   * Why this job does not apply to this install, or null when it does.
   *
   * Worked out from the install's settings on every read, never saved.
   * Status belongs to the operator: a saved "off" would need a second
   * writer that could clobber a pause, and would leave the job off after
   * the key it waits for is added. A job that answers is not run on its
   * schedule, refuses Run now, and reads Off on the Scheduled Jobs page.
   * Absent means the job always applies.
   */
  whenOff?: () => JobOff | null
  /** The function the runner calls when this job is due. Receives
   * the per-invocation context; returns metrics + rowsTouched
   * surfaced on the run row. Throwing rejects the run as
   * `status: 'failed'` with the thrown message as the error
   * summary. */
  run: (ctx: JobRunContext) => Promise<JobRunResult>
}

/** Module-private storage. Plain `Map` keyed on jobId. Single global
 * registry — the server runs one process worth of registered jobs at
 * a time (matched against the shared Mongo catalog). */
const registry = new Map<string, JobDefinition>()

/** Register a job at module load. Throws if a job with the same
 * `jobId` is already registered — the registry is a singleton; a
 * duplicate jobId is always a bug (likely two registration files
 * accidentally using the same id).
 *
 * Each job's definition file calls this ONCE at module load. Import
 * the file (no further wiring needed) and the registration is live.
 * `seedCatalog` reads the registry's current state at boot to upsert
 * Mongo rows. */
export function registerJob(def: JobDefinition): void {
  if (registry.has(def.jobId)) {
    throw new Error(
      `Duplicate scheduled-job registration for jobId="${def.jobId}". ` +
      `Each registration file must use a unique jobId.`,
    )
  }
  registry.set(def.jobId, def)
}

/** Look up a registered job by id. Returns `undefined` when the
 * jobId isn't in the registry (the runner skips the row in that
 * case). */
export function getRegisteredJob(jobId: string): JobDefinition | undefined {
  return registry.get(jobId)
}

/** Snapshot every registered job. Used by the boot seeder to upsert
 * the Mongo catalog. */
/** Why a registered job does not apply here, or null. Null as well for a
 * job no longer registered: its own banner already says it won't run. */
export function jobOffReason(jobId: string): JobOff | null {
  return registry.get(jobId)?.whenOff?.() ?? null
}

export function listRegisteredJobs(): readonly JobDefinition[] {
  return [...registry.values()]
}

/** Test-only: clear the registry. The registry is process-global;
 * tests that register fake jobs need a way to reset between runs. */
export function _resetRegistryForTests(): void {
  registry.clear()
}

/** Compute the metadata hash that `ScheduledJob.definitionHash`
 * tracks. The seeder writes this on every boot; the admin detail
 * page surfaces "definition changed on this deploy" when the stored
 * hash differs from the current one.
 *
 * Hash is over the FIELDS that are code-owned (the operator's edits
 * to cron / timezone / status / alerts must NOT change the hash, or
 * we'd announce "definition changed" on every operator save). */
export function computeDefinitionHash(def: JobDefinition): string {
  const payload = JSON.stringify({
    displayName: def.displayName,
    description: def.description,
    defaultCron: def.defaultCron,
    defaultTimezone: def.defaultTimezone,
    maxDurationSec: def.maxDurationSec,
    editPolicy: def.editPolicy,
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 16)
}
