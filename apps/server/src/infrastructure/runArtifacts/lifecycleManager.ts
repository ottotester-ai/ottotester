/**
 * lifecycleManager — synchronize the S3 bucket's age-based delete rule
 * with the operator-tunable `maxAgeDays` setting.
 *
 * The bucket's lifecycle config is the durability layer (deletes
 * objects past the cutoff so storage cost stays bounded). The backend
 * serving cap (`refuses-to-serve > maxAgeDays - 7`, applied at the
 * read route) is the defensive layer in front of it. Both layers
 * always honor the same single setting — this module is what keeps
 * the lifecycle config in sync after an operator-driven change.
 *
 * When the active store is `DiskRunArtifactStore` (local dev), there
 * is no bucket and the apply is a no-op — the function returns
 * `{ skipped: 'disk-store' }` rather than throwing, so the admin
 * route's success path is the same locally and in cloud.
 *
 * The rule it writes is the same one the hosted buckets get from our
 * hosted servers' settings (`artifact-retention`), differing only in the
 * day count: it covers `runs/`
 * only, and moves files to cheaper storage after 30 days. The bucket
 * also holds files that must never expire this way: files uploaded to
 * shared data sets (`sharedSets/`) and the server's boot script
 * (`bootstrap/`). So the rule never covers the whole bucket, and an
 * apply edits only the app's own rule, keeping every other rule.
 *
 * An earlier version wrote `ottotester-artifact-retention` with an empty
 * prefix, covering the whole bucket. An apply removes that rule if it is
 * still there, so an install that pressed Apply before stops expiring
 * its data set files.
 */
import {
  GetBucketLifecycleConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
  S3Client,
  type GetBucketLifecycleConfigurationCommandOutput,
  type LifecycleRule,
} from '@aws-sdk/client-s3'

import { S3RunArtifactStore } from './s3RunArtifactStore.js'
import { getRunArtifactStore } from './storeFactory.js'

/** The app's rule ID, the same as the infrastructure config's, so an
 * apply replaces that rule rather than adding a second one. */
const RULE_ID = 'artifact-retention'

/** The ID an earlier version wrote, with a whole-bucket filter. Kept
 * only so an apply can remove it. */
const OLD_RULE_ID = 'ottotester-artifact-retention'

/** Run files only. Never the whole bucket: see the file header. */
const RULE_PREFIX = 'runs/'

/** When run files move to cheaper storage, matching the infrastructure
 * config. Skipped when the age limit is not longer than this, because
 * S3 refuses a move that is not earlier than the delete. */
const TRANSITION_DAYS = 30

/**
 * The bucket's rules with the app's rule set to `maxAgeDays`: both
 * app-owned IDs are dropped and one rule is added; every other rule is
 * kept as it was. Pure, so the replacement can be tested on its own.
 */
export function withRetentionRule(existing: readonly LifecycleRule[], maxAgeDays: number): LifecycleRule[] {
  const others = existing.filter((r) => r.ID !== RULE_ID && r.ID !== OLD_RULE_ID)
  const rule: LifecycleRule = {
    ID: RULE_ID,
    Status: 'Enabled',
    Filter: { Prefix: RULE_PREFIX },
    Expiration: { Days: maxAgeDays },
    ...(maxAgeDays > TRANSITION_DAYS
      ? { Transitions: [{ Days: TRANSITION_DAYS, StorageClass: 'STANDARD_IA' }] }
      : {}),
  }
  return [...others, rule]
}

export type LifecycleApplyResult =
  | { skipped: 'disk-store'; syncedAt?: undefined }
  | { applied: true; syncedAt: string; maxAgeDays: number }

/** Apply the retention setting to the active artifact bucket. */
export async function applyLifecyclePolicy(
  maxAgeDays: number,
): Promise<LifecycleApplyResult> {
  const target = resolveS3Target()
  if (!target) return { skipped: 'disk-store' }

  // A Put replaces the whole lifecycle configuration, so read what is
  // there first and write it back with only the app's rule changed.
  const current = await readLifecycle(target)
  const command = new PutBucketLifecycleConfigurationCommand({
    Bucket: target.bucket,
    LifecycleConfiguration: {
      Rules: withRetentionRule(current?.Rules ?? [], maxAgeDays),
    },
    // A bucket-level setting returned beside the rules. Carried over so
    // the Put does not reset it.
    ...(current?.TransitionDefaultMinimumObjectSize
      ? { TransitionDefaultMinimumObjectSize: current.TransitionDefaultMinimumObjectSize }
      : {}),
  })

  await target.client.send(command)
  return {
    applied: true,
    syncedAt: new Date().toISOString(),
    maxAgeDays,
  }
}

export interface LifecycleState {
  configured: boolean
  /** Days the bucket's lifecycle rule currently enforces. Undefined
   * when the bucket has no rule with our `RULE_ID`, OR when the rule
   * uses `Expiration.Date` instead of `Expiration.Days` (an
   * out-of-band edit — `nonStandardExpiration` is set in that case
   * so the UI can render an actionable message instead of
   * "> undefined days"). */
  appliedMaxAgeDays?: number
  /** Set when the rule exists but `Expiration.Days` is missing —
   * typically because someone replaced the age-based delete with a
   * fixed-date expiration outside this admin surface. Surfaced so
   * the UI renders a clear "re-Apply to normalize" message. */
  nonStandardExpiration?: boolean
  /** True when the bucket has a rule with our `RULE_ID` AND it has
   * `Status: 'Enabled'`. Surfaced so the admin UI can show whether
   * the bucket's actual state matches the operator's intent. */
  enabled: boolean
}

/** Read the bucket's current lifecycle configuration so the admin
 * UI can show what the bucket-side state actually is (vs the
 * setting the operator persisted). Discrepancy = the operator
 * should hit Apply to converge. */
export async function getLifecycleState(): Promise<LifecycleState | null> {
  const target = resolveS3Target()
  if (!target) return null

  const out = await readLifecycle(target)
  // Only the current rule counts. A bucket with just the old
  // whole-bucket rule reads as "no rule applied yet", which sends the
  // operator to Apply, and Apply replaces it.
  const rule = out?.Rules?.find((r) => r.ID === RULE_ID)
  if (!rule) return { configured: false, enabled: false }
  // The rule we write always uses `Expiration.Days`. If an operator
  // (or a bucket-tooling oddity) replaces it with `Expiration.Date`
  // — a literal cutoff timestamp rather than an age — the
  // appliedMaxAgeDays read becomes undefined and the UI can't
  // render "Deletes objects > N days" meaningfully. Surface this
  // as a separate `nonStandardExpiration: true` signal so the UI
  // can render an actionable message instead of "> undefined days."
  const days = rule.Expiration?.Days
  if (typeof days !== 'number') {
    return {
      configured: true,
      appliedMaxAgeDays: undefined,
      nonStandardExpiration: true,
      enabled: rule.Status === 'Enabled',
    }
  }
  return {
    configured: true,
    appliedMaxAgeDays: days,
    enabled: rule.Status === 'Enabled',
  }
}

/** The bucket's lifecycle configuration, or null when it has none.
 * NoSuchLifecycleConfiguration is the normal answer for a bucket with
 * no rules at all; every other error is a real fault and is thrown. */
async function readLifecycle(target: {
  client: S3Client
  bucket: string
}): Promise<GetBucketLifecycleConfigurationCommandOutput | null> {
  try {
    return await target.client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: target.bucket }),
    )
  } catch (err) {
    const e = err as { name?: string; Code?: string }
    if (
      e?.name === 'NoSuchLifecycleConfiguration' ||
      e?.Code === 'NoSuchLifecycleConfiguration'
    ) {
      return null
    }
    throw err
  }
}

/** Surface the bucket name so the admin UI can show it next to the
 * "Bucket" status line. Returns null when running on disk store. */
export function getActiveArtifactBucket(): string | null {
  const target = resolveS3Target()
  return target?.bucket ?? null
}

/** Internal: extract the S3 client + bucket from the active store
 * when (and only when) the active store is S3-backed. Returns null
 * for the disk store so callers can skip without an instanceof
 * check at every site. */
function resolveS3Target(): { client: S3Client; bucket: string } | null {
  const store = getRunArtifactStore()
  if (!(store instanceof S3RunArtifactStore)) return null
  // S3RunArtifactStore keeps `bucket` and `client` private; expose
  // them through narrowly-scoped accessors below. The cast is
  // intentional and the only place in the codebase that reaches
  // inside the class — keeps the public RunArtifactStore interface
  // clean of lifecycle/admin concerns.
  const inner = store as unknown as { bucket: string; client: S3Client }
  return { client: inner.client, bucket: inner.bucket }
}
