/**
 * /api/admin/run-artifacts/retention — operator-tunable run-artifact
 * retention.
 *
 * Two endpoints, both behind `requireSession + requireSuperadmin`:
 *
 *   - `GET  /api/admin/run-artifacts/retention` returns the current
 *     setting + the derived soft cap + the bucket's actual lifecycle
 *     state + cached bucket stats. The UI binds the whole thing —
 *     the difference between `maxAgeDays` (what the operator set) and
 *     `lifecycle.appliedMaxAgeDays` (what the bucket actually enforces)
 *     is the "Retry sync" signal.
 *
 *   - `PUT  /api/admin/run-artifacts/retention` validates the new
 *     value, persists it on `AppSettings.runArtifacts.maxAgeDays`,
 *     then issues the S3 `PutBucketLifecycleConfiguration`. On S3
 *     failure the route returns HTTP 207 with the partial-success
 *     body so the UI can render the "Retry sync" affordance — DB
 *     value is still the source of truth for the backend serving cap,
 *     so transient drift is fine and operator-resolvable.
 *
 * The disk store (every self-hosted install, and local dev) has no
 * bucket; PUT skips the S3 call and the response carries
 * `store: 'disk'`, the folder, and `lifecycle: { skipped: 'disk-store' }`.
 * On disk the daily run file cleanup deletes runs past `maxAgeDays`.
 */
import { Router } from 'express'

import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  APP_SETTINGS_SINGLETON_ID,
  RUN_ARTIFACT_MAX_AGE_MAX,
  RUN_ARTIFACT_MAX_AGE_MIN,
  TRACE_RETENTION_MIN,
  TRACE_RETENTION_MAX,
  getCachedAppSettings,
  loadAppSettingsCache,
  resolveRunArtifactMaxAgeDays,
  resolveTraceRetentionDays,
  updateAppSettings,
} from '@server/db/models/AppSettings.js'
import {
  applyLifecyclePolicy,
  getActiveArtifactBucket,
  getLifecycleState,
  type LifecycleState,
} from '@server/infrastructure/runArtifacts/lifecycleManager.js'
import {
  bustBucketStatsCache,
  getCachedBucketStats,
  type BucketStats,
} from '@server/infrastructure/runArtifacts/bucketStats.js'
import { SOFT_CAP_MARGIN_DAYS } from '@server/infrastructure/runArtifacts/softCap.js'
import { getRunArtifactDiskFolder } from '@server/infrastructure/runArtifacts/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

export interface RetentionResponse {
  /** Effective retention (operator setting OR built-in default if
   * unset). The UI binds the input to this. */
  maxAgeDays: number
  /** Whether `maxAgeDays` came from the AppSettings doc or the
   * code-bundled fallback. Surfaced so the UI can hint "unset →
   * using default 90" rather than just showing 90 ambiguously. */
  source: 'doc' | 'default'
  /** `maxAgeDays - SOFT_CAP_MARGIN_DAYS`. The backend's actual
   * serving cap. */
  softCapDays: number
  /** Where run files are kept: this server's disk, or S3. The page
   * shows a different panel for each. Chosen by `RUN_ARTIFACT_STORE`. */
  store: 'disk' | 's3'
  /** The folder run files are kept in (disk only), or null on S3. */
  diskFolder: string | null
  /** Bucket name (S3 mode) or null when on disk store. */
  bucket: string | null
  /** Read of the bucket's actual lifecycle rule. Null on disk store
   * (no bucket). The `appliedMaxAgeDays` field is what the bucket
   * enforces *right now* — if it doesn't match `maxAgeDays`, the
   * UI surfaces a "Retry sync" affordance. */
  lifecycle:
    | LifecycleState
    | { skipped: 'disk-store' }
    | { error: string }
  /** Cached bucket stats. Always present (zeros + refreshedAt when
   * the bucket is empty or the store is disk + dir doesn't exist). */
  stats: BucketStats
  /** Echo the inclusive validation range so the UI input can apply
   * the same bounds without hardcoding them client-side. */
  range: { min: number; max: number }
  /** Effective trace-retention window (the trace-cleanup job
   * deletes traces past this, keeping the report). Distinct from, and
   * usually shorter than, `maxAgeDays`. */
  traceRetentionDays: number
  /** Whether `traceRetentionDays` is pinned on the doc or the default. */
  traceSource: 'doc' | 'default'
  /** Inclusive validation range for the trace-retention input. */
  traceRange: { min: number; max: number }
}

const router = Router()

router.use(requireSession, requireSuperadmin)

router.get('/retention', async (_req, res) => {
  try {
    const body = await buildRetentionResponse()
    res.json(body)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: msg })
  }
})

router.put('/retention', async (req, res) => {
  // The PUT carries `maxAgeDays` and/or `traceRetentionDays`.
  // Validate whichever are present; require at least one.
  const raw = (req.body ?? {}) as { maxAgeDays?: unknown; traceRetentionDays?: unknown }
  const updates: Record<string, number> = {}
  let maxAgeDaysForLifecycle: number | undefined

  if (raw.maxAgeDays !== undefined) {
    const parsed = validateMaxAgeDays(raw.maxAgeDays)
    if (parsed.kind === 'invalid') {
      res.status(400).json({ error: parsed.reason })
      return
    }
    updates['runArtifacts.maxAgeDays'] = parsed.value
    maxAgeDaysForLifecycle = parsed.value
  }
  if (raw.traceRetentionDays !== undefined) {
    const parsed = validateTraceRetentionDays(raw.traceRetentionDays)
    if (parsed.kind === 'invalid') {
      res.status(400).json({ error: parsed.reason })
      return
    }
    updates['runArtifacts.traceRetentionDays'] = parsed.value
  }
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: 'provide maxAgeDays and/or traceRetentionDays' })
    return
  }

  await auditedAction<void>(
    {
      action: AUDIT_ACTIONS.appSettings.updated,
      actorUserId: req.user!.id,
      targetType: AUDIT_TARGET_TYPES.app_settings,
      targetId: APP_SETTINGS_SINGLETON_ID,
      meta: { fieldGroups: ['runArtifacts'], via: req.originalUrl },
    },
    async () => {
      await updateAppSettings(updates)
    },
  )
  await loadAppSettingsCache()
  bustBucketStatsCache()

  // The S3 lifecycle rule tracks `maxAgeDays` only — traces are pruned by
  // the scheduled job, not the lifecycle. Re-sync only when
  // maxAgeDays actually changed. Failure here is recoverable (Retry sync).
  let lifecycleError: string | null = null
  if (maxAgeDaysForLifecycle !== undefined) {
    try {
      await applyLifecyclePolicy(maxAgeDaysForLifecycle)
    } catch (err) {
      lifecycleError = err instanceof Error ? err.message : String(err)
    }
  }

  const body = await buildRetentionResponse(lifecycleError)
  res.status(lifecycleError ? 207 : 200).json({
    ...body,
    ...(lifecycleError ? { lifecycleError } : {}),
  })
})

/** Tight integer-in-range validator for the trace-retention window. */
function validateTraceRetentionDays(input: unknown): ValidMax | InvalidMax {
  if (typeof input !== 'number') {
    return { kind: 'invalid', reason: 'traceRetentionDays must be a number' }
  }
  if (!Number.isFinite(input)) {
    return { kind: 'invalid', reason: 'traceRetentionDays must be finite' }
  }
  if (!Number.isInteger(input)) {
    return { kind: 'invalid', reason: 'traceRetentionDays must be an integer' }
  }
  if (input < TRACE_RETENTION_MIN || input > TRACE_RETENTION_MAX) {
    return {
      kind: 'invalid',
      reason: `traceRetentionDays must be in [${TRACE_RETENTION_MIN}, ${TRACE_RETENTION_MAX}]`,
    }
  }
  return { kind: 'ok', value: input }
}

interface ValidMax {
  kind: 'ok'
  value: number
}
interface InvalidMax {
  kind: 'invalid'
  reason: string
}

/** Tight integer-in-range validator. Rejects non-numbers, NaN,
 * non-integers, and out-of-range values with a specific reason. */
function validateMaxAgeDays(input: unknown): ValidMax | InvalidMax {
  if (typeof input !== 'number') {
    return { kind: 'invalid', reason: 'maxAgeDays must be a number' }
  }
  if (!Number.isFinite(input)) {
    return { kind: 'invalid', reason: 'maxAgeDays must be finite' }
  }
  if (!Number.isInteger(input)) {
    return { kind: 'invalid', reason: 'maxAgeDays must be an integer' }
  }
  if (input < RUN_ARTIFACT_MAX_AGE_MIN || input > RUN_ARTIFACT_MAX_AGE_MAX) {
    return {
      kind: 'invalid',
      reason: `maxAgeDays must be in [${RUN_ARTIFACT_MAX_AGE_MIN}, ${RUN_ARTIFACT_MAX_AGE_MAX}]`,
    }
  }
  return { kind: 'ok', value: input }
}

async function buildRetentionResponse(
  prefetchedLifecycleError: string | null = null,
): Promise<RetentionResponse> {
  const maxAgeDays = resolveRunArtifactMaxAgeDays()
  // Distinguish "doc explicitly pins a value" from "doc unset →
  // resolver returned the code default." The cache reflects the
  // persisted doc state; a `runArtifacts.maxAgeDays` of type
  // `number` means the operator set it (possibly to a value that
  // happens to match the default).
  const cachedValue = getCachedAppSettings()?.runArtifacts?.maxAgeDays
  const source: 'doc' | 'default' =
    typeof cachedValue === 'number' ? 'doc' : 'default'

  const bucket = getActiveArtifactBucket()
  let lifecycle: RetentionResponse['lifecycle']
  if (bucket === null) {
    lifecycle = { skipped: 'disk-store' }
  } else if (prefetchedLifecycleError) {
    lifecycle = { error: prefetchedLifecycleError }
  } else {
    try {
      const state = await getLifecycleState()
      // getLifecycleState returns null only when bucket === null,
      // which we've already handled. Treat null defensively.
      lifecycle = state ?? { error: 'unexpected null lifecycle state' }
    } catch (err) {
      lifecycle = {
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const stats = await getCachedBucketStats()

  // Trace-retention window (independent of maxAgeDays).
  const traceRetentionDays = resolveTraceRetentionDays()
  const cachedTrace = getCachedAppSettings()?.runArtifacts?.traceRetentionDays
  const traceSource: 'doc' | 'default' =
    typeof cachedTrace === 'number' ? 'doc' : 'default'

  return {
    maxAgeDays,
    source,
    softCapDays: Math.max(1, maxAgeDays - SOFT_CAP_MARGIN_DAYS),
    store: bucket === null ? 'disk' : 's3',
    diskFolder: getRunArtifactDiskFolder(),
    bucket,
    lifecycle,
    stats,
    range: { min: RUN_ARTIFACT_MAX_AGE_MIN, max: RUN_ARTIFACT_MAX_AGE_MAX },
    traceRetentionDays,
    traceSource,
    traceRange: { min: TRACE_RETENTION_MIN, max: TRACE_RETENTION_MAX },
  }
}

export default router
