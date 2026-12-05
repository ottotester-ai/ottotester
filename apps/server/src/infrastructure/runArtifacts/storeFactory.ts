/**
 * storeFactory — resolves the active RunArtifactStore from env.
 *
 * One process-wide instance (the S3 client pools connections, so it
 * must be reused). Selected by `RUN_ARTIFACT_STORE`:
 *   - `s3`   → S3RunArtifactStore (cloud; bucket from RUN_ARTIFACT_BUCKET)
 *   - unset / anything else → DiskRunArtifactStore (local dev)
 *
 * In cloud the deploy config sets `RUN_ARTIFACT_STORE=s3` and
 * `RUN_ARTIFACT_BUCKET=ottotester-<env>-artifacts` as computed keys, in
 * our hosted servers' settings. No operator action.
 * Local `pnpm dev` leaves them unset and falls back to the disk store.
 */
import { s3ClientOptions } from './s3ClientOptions.js'
import path from 'node:path'

import { getStateDir } from '../git/stateLayout.js'
import { DiskRunArtifactStore } from './diskRunArtifactStore.js'
import { S3RunArtifactStore } from './s3RunArtifactStore.js'
import type { RunArtifactStore } from './runArtifactStore.js'

let cached: RunArtifactStore | undefined

/** The process-wide RunArtifactStore. Built lazily on first use so
 * env vars (set after module load in some test setups) are honored. */
export function getRunArtifactStore(): RunArtifactStore {
  if (!cached) cached = buildFromEnv()
  return cached
}

/** The folder run files are kept in when they live on this server's
 * disk, or null on S3. The Artifacts page shows it to the operator. */
export function getRunArtifactDiskFolder(): string | null {
  const store = getRunArtifactStore()
  return store instanceof DiskRunArtifactStore ? store.baseDir : null
}

/** Test-only: drop the cached instance so the next `getRunArtifactStore`
 * re-reads env. Not used in production code. */
export function resetRunArtifactStoreForTests(): void {
  cached = undefined
}

function buildFromEnv(): RunArtifactStore {
  const kind = (process.env.RUN_ARTIFACT_STORE ?? '').trim().toLowerCase()

  if (kind === 's3') {
    const bucket = process.env.RUN_ARTIFACT_BUCKET?.trim()
    if (!bucket) {
      throw new Error(
        'RUN_ARTIFACT_STORE=s3 requires RUN_ARTIFACT_BUCKET to be set',
      )
    }
    // RUN_ARTIFACT_REGION is a computed deploy-config key (= the infra
    // region the bucket was provisioned in). When absent, leave region
    // undefined — S3RunArtifactStore then lets the AWS SDK's standard
    // resolver chain (env → shared config → EC2 IMDS) pick it, rather
    // than hardcoding a default that could silently point at the wrong
    // region if the infra region ever changes.
    const region =
      process.env.RUN_ARTIFACT_REGION?.trim() ||
      process.env.AWS_REGION?.trim() ||
      undefined
    // Endpoint, path style and storage's own credentials, read
    // here beside the settings they belong with rather than inside the
    // store. Empty when none are set, so the client is built exactly as
    // it was before this existed.
    return new S3RunArtifactStore(bucket, region, undefined, s3ClientOptions(region))
  }

  return new DiskRunArtifactStore(diskRunArtifactDir())
}

/** The disk store's folder. RUN_ARTIFACT_DIR overrides it; otherwise
 * artifacts live under `<stateDir>/artifacts`. Also closed to test code
 * at startup, so it is named in one place. */
export function diskRunArtifactDir(): string {
  const override = process.env.RUN_ARTIFACT_DIR?.trim()
  return override && override.length > 0
    ? path.resolve(override)
    : path.join(getStateDir(), 'artifacts')
}
