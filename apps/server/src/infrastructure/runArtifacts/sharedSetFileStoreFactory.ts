/**
 * sharedSetFileStoreFactory — resolves the active SharedSetFileStore
 * from env.
 *
 * Selector matches `storeFactory.ts` for the run-artifact store
 * (`RUN_ARTIFACT_STORE`) — one env knob keeps both stores aligned to
 * the same backing kind. `s3` builds the S3 store against
 * `RUN_ARTIFACT_BUCKET`; anything else falls back to disk under
 * `<stateDir>/sharedSetFiles/` (or the `SHARED_SET_FILE_DIR` override
 * when set).
 *
 * Caching: one instance per process (the S3 client pools
 * connections; rebuilding per call would churn sockets).
 *
 * Why a separate factory and not a method on the run-artifact factory:
 * the two stores have different interfaces (different ref shapes,
 * different operations) — sharing the factory would just push the
 * branch from runtime to module shape with no real reuse benefit.
 * They DO share env-vars to keep deployment-config drift impossible
 * (running the run-artifact store on S3 but the file store on disk
 * would yield a confusing dev-prod split).
 */
import { s3ClientOptions } from './s3ClientOptions.js'
import path from 'node:path'

import { S3Client } from '@aws-sdk/client-s3'

import { getStateDir } from '../git/stateLayout.js'
import { DiskSharedSetFileStore } from './diskSharedSetFileStore.js'
import {
  S3SharedSetFileStore,
  type SharedSetFileStore,
} from './sharedSetFileStore.js'

let cached: SharedSetFileStore | undefined

/** The process-wide SharedSetFileStore. Built lazily on first use so
 * env vars (set after module load in some test setups) are honored. */
export function getSharedSetFileStore(): SharedSetFileStore {
  if (!cached) cached = buildFromEnv()
  return cached
}

/** Test-only: drop the cached instance so the next call re-reads env. */
export function resetSharedSetFileStoreForTests(): void {
  cached = undefined
}

function buildFromEnv(): SharedSetFileStore {
  const kind = (process.env.RUN_ARTIFACT_STORE ?? '').trim().toLowerCase()

  if (kind === 's3') {
    const bucket = process.env.RUN_ARTIFACT_BUCKET?.trim()
    if (!bucket) {
      throw new Error(
        'RUN_ARTIFACT_STORE=s3 requires RUN_ARTIFACT_BUCKET to be set ' +
          '(shared-set file store reuses the run-artifact bucket)',
      )
    }
    const region =
      process.env.RUN_ARTIFACT_REGION?.trim() ||
      process.env.AWS_REGION?.trim() ||
      undefined
    // The same helper the run-artifact factory uses. Shared so
    // the two stores cannot be configured to point at different storage,
    // which is what two copies of this parsing would eventually produce.
    const client = new S3Client(s3ClientOptions(region))
    return new S3SharedSetFileStore(bucket, client)
  }

  return new DiskSharedSetFileStore(diskSharedSetFileDir())
}

/** The disk store's folder. SHARED_SET_FILE_DIR is the named override; the
 * default lives under `<stateDir>/sharedSetFiles/` so dev artifacts sit
 * alongside the run-artifact tree in `apps/server/artifacts/…`. Also
 * closed to test code at startup, so it is named in one place. */
export function diskSharedSetFileDir(): string {
  const override = process.env.SHARED_SET_FILE_DIR?.trim()
  return override && override.length > 0
    ? path.resolve(override)
    : path.join(getStateDir(), 'sharedSetFiles')
}
