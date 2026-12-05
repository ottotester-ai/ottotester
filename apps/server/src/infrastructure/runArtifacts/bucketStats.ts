/**
 * bucketStats — cached read of `{ objects, totalBytes, oldestObjectAt,
 * largestObjectBytes }` for the active artifact bucket.
 *
 * Naive on-load computation via `ListObjectsV2` walks every object in
 * the bucket — fine for the bucket size today, expensive at scale.
 * In-memory cache with TTL (default 10 min, tunable via
 * `RUN_ARTIFACT_STATS_TTL_SECONDS`) amortizes the cost. The admin
 * route busts the cache on Apply so a retention change shows fresh
 * stats immediately.
 *
 * Disk-backed store: walks the artifact directory tree instead, same
 * stat shape. Same TTL applies.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

import { DiskRunArtifactStore } from './diskRunArtifactStore.js'
import { S3RunArtifactStore } from './s3RunArtifactStore.js'
import { getRunArtifactStore } from './storeFactory.js'

export interface BucketStats {
  /** Total number of objects in the bucket. */
  objects: number
  /** Sum of object sizes in bytes. */
  totalBytes: number
  /** ISO 8601 timestamp of the oldest object's `LastModified`.
   * Undefined when the bucket is empty. */
  oldestObjectAt?: string
  /** Size in bytes of the largest single object. Undefined when
   * the bucket is empty. */
  largestObjectBytes?: number
  /** When the cache snapshot was computed. The UI shows this as
   * "Stats refreshed N min ago" so operators can tell freshness. */
  refreshedAt: string
}

const DEFAULT_TTL_SECONDS = 600

let cached: { value: BucketStats; expiresAtMs: number } | null = null

function resolveTtlMs(): number {
  const raw = process.env.RUN_ARTIFACT_STATS_TTL_SECONDS?.trim()
  if (!raw) return DEFAULT_TTL_SECONDS * 1000
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_SECONDS * 1000
  return Math.floor(n) * 1000
}

/** Returns the cached stats, computing fresh if the cache is empty
 * or expired. Safe to call from any thread / async context — no
 * locking; concurrent first calls may both compute but the result
 * is idempotent. */
export async function getCachedBucketStats(): Promise<BucketStats> {
  const now = Date.now()
  if (cached && cached.expiresAtMs > now) return cached.value
  const value = await computeStats()
  cached = { value, expiresAtMs: now + resolveTtlMs() }
  return value
}

/** Drop the cache so the next `getCachedBucketStats()` recomputes.
 * Called by the admin retention route after Apply succeeds. */
export function bustBucketStatsCache(): void {
  cached = null
}

async function computeStats(): Promise<BucketStats> {
  const store = getRunArtifactStore()
  if (store instanceof S3RunArtifactStore) {
    return computeS3Stats(store)
  }
  if (store instanceof DiskRunArtifactStore) {
    return computeDiskStats(store)
  }
  // Unknown store impl — return zeros so the admin UI degrades
  // visibly rather than crashing.
  return {
    objects: 0,
    totalBytes: 0,
    refreshedAt: new Date().toISOString(),
  }
}

/**
 * The backend writes artifact keys under two top-level prefixes in the
 * shared bucket: `runs/` (run artifacts, see `runArtifactKey.ts`) and
 * `sharedSets/` (shared-set file cells, see `sharedSetFileKey.ts`). The
 * stats must cover both to report the true bucket footprint. We list
 * each prefix explicitly rather than the bucket root because the EC2
 * role's `s3:ListBucket` grant is prefix-conditioned to exactly these
 * two prefixes (compute.tf `ArtifactBucketList`) — a bare bucket-root
 * list is denied by design. Keep this array in sync with the prefixes
 * those two key helpers emit (and with the IAM condition).
 */
const ARTIFACT_LIST_PREFIXES = ['runs/', 'sharedSets/'] as const

/** Running accumulators threaded across both prefix listings so the
 * final stats are a single combined view of the whole bucket. */
interface StatsAccumulator {
  objects: number
  totalBytes: number
  oldestMs?: number
  largestBytes?: number
}

async function computeS3Stats(store: S3RunArtifactStore): Promise<BucketStats> {
  // Reach inside the store the same way lifecycleManager does.
  const inner = store as unknown as { bucket: string; client: S3Client }
  const acc: StatsAccumulator = { objects: 0, totalBytes: 0 }

  for (const prefix of ARTIFACT_LIST_PREFIXES) {
    await accumulatePrefix(inner.client, inner.bucket, prefix, acc)
  }

  return {
    objects: acc.objects,
    totalBytes: acc.totalBytes,
    // `!== undefined`, not a truthiness check — a LastModified at the
    // Unix epoch (ms 0) is falsy but a legitimate timestamp.
    oldestObjectAt:
      acc.oldestMs !== undefined ? new Date(acc.oldestMs).toISOString() : undefined,
    largestObjectBytes: acc.largestBytes,
    refreshedAt: new Date().toISOString(),
  }
}

/** Paginate one prefix to exhaustion, folding every object into `acc`.
 * Extracted from the original single-prefix loop because the stats
 * now enumerate two prefixes (`runs/`, `sharedSets/`) with identical
 * per-object math — the only variation is which prefix to walk. */
async function accumulatePrefix(
  client: S3Client,
  bucket: string,
  prefix: string,
  acc: StatsAccumulator,
): Promise<void> {
  let continuationToken: string | undefined
  do {
    const out = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    )
    for (const obj of out.Contents ?? []) {
      acc.objects++
      const size = obj.Size ?? 0
      acc.totalBytes += size
      if (acc.largestBytes === undefined || size > acc.largestBytes) {
        acc.largestBytes = size
      }
      const lastModifiedMs = obj.LastModified?.getTime()
      if (
        lastModifiedMs !== undefined &&
        (acc.oldestMs === undefined || lastModifiedMs < acc.oldestMs)
      ) {
        acc.oldestMs = lastModifiedMs
      }
    }
    // Guard the token on IsTruncated to match the existing paging
    // pattern in s3RunArtifactStore.ts — a non-truncated response
    // should never carry a continuation token, but keying off the
    // flag is the codebase convention and is robust to S3-compatible
    // stores that return a stale token on the final page.
    continuationToken = out.IsTruncated ? out.NextContinuationToken : undefined
  } while (continuationToken)
}

async function computeDiskStats(store: DiskRunArtifactStore): Promise<BucketStats> {
  // Walking the store's folder gives the same fields S3 surfaces.
  const root = store.baseDir
  if (!fs.existsSync(root)) {
    return {
      objects: 0,
      totalBytes: 0,
      refreshedAt: new Date().toISOString(),
    }
  }

  let objects = 0
  let totalBytes = 0
  let oldestMs: number | undefined
  let largestBytes: number | undefined

  // The daily cleanup can delete a run folder while this walk is in
  // it. A file or folder that vanished between being listed and being
  // read is simply skipped. Any other error (no permission, a disk
  // fault) still fails the walk, so a broken disk is not reported as
  // an empty one.
  async function walk(dir: string): Promise<void> {
    const entries = await ignoreVanished(fsp.readdir(dir, { withFileTypes: true }))
    if (!entries) return
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        const stat = await ignoreVanished(fsp.stat(full))
        if (!stat) continue
        objects++
        totalBytes += stat.size
        if (largestBytes === undefined || stat.size > largestBytes) {
          largestBytes = stat.size
        }
        const mtimeMs = stat.mtime.getTime()
        if (oldestMs === undefined || mtimeMs < oldestMs) {
          oldestMs = mtimeMs
        }
      }
    }
  }

  await walk(root)

  return {
    objects,
    totalBytes,
    oldestObjectAt: oldestMs !== undefined ? new Date(oldestMs).toISOString() : undefined,
    largestObjectBytes: largestBytes,
    refreshedAt: new Date().toISOString(),
  }
}

/** Resolve to `undefined` when the path is gone (ENOENT), and rethrow
 * every other error. */
async function ignoreVanished<T>(pending: Promise<T>): Promise<T | undefined> {
  try {
    return await pending
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw err
  }
}

/** Test-only: drop both the cache and any pending state. */
export function _resetBucketStatsCacheForTests(): void {
  cached = null
}
