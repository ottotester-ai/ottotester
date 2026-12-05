/**
 * S3RunArtifactStore — S3-backed RunArtifactStore.
 *
 * The cloud implementation. Maps a `RunArtifactRef` to the object key
 * prefix `runs/<orgId>/<workspaceId>/<applicationId>/<variantId>/<runId>/`
 * (`orgId` leads) — the same logical layout
 * `DiskRunArtifactStore` uses on disk, so the two are interchangeable
 * behind the interface. The shared key structure lives in
 * `runArtifactKey.ts`.
 *
 * Decouples artifact durability from EC2 instance lifetime: a
 * container recreation or an instance replacement no longer loses
 * run artifacts. Objects are private; the reader
 * streams them through the authenticated backend route — no presigned
 * URLs, no public access.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { walkArtifactTree } from './artifactTree.js'
import { ARTIFACT_FILE_LIMIT_BYTES, readFdBounded } from '../pathSafety.js'

import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import type { S3ClientConfig } from '@aws-sdk/client-s3'

import {
  runArtifactContentType,
  runArtifactObjectKey,
  runArtifactOrgPrefix,
  runArtifactPrefix,
  runArtifactWorkspacePrefix,
  isTraceArtifactKey,
} from './runArtifactKey.js'
import { deleteS3Prefix } from './s3DeletePrefix.js'
import type {
  RunArtifactRef,
  RunArtifactStat,
  RunArtifactStore,
} from './runArtifactStore.js'

/** True for the S3 error shapes that mean "object does not exist".
 * HeadObject returns a bare `NotFound`; GetObject returns `NoSuchKey`;
 * both also carry a 404 status. Anything else is a real fault. */
function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  return (
    e?.name === 'NotFound' ||
    e?.name === 'NoSuchKey' ||
    e?.$metadata?.httpStatusCode === 404
  )
}

export class S3RunArtifactStore implements RunArtifactStore {
  /** The bucket's expiry rule deletes old runs, so the daily cleanup
   * leaves whole runs alone on S3. */
  readonly expiresRunsItself = true

  private readonly client: S3Client

  /**
   * @param bucket Per-env artifact bucket (e.g. `ottotester-dev-artifacts`).
   * @param region AWS region the bucket lives in. When undefined the
   *   SDK's standard region-resolution chain is used (env →
   *   shared config → EC2 IMDS) — correct on the EC2 instance even
   *   when no region env var is set.
   * @param client Optional injected client — tests pass a stub; in
   *   production the constructor builds a real `S3Client`.
   */
  constructor(
    private readonly bucket: string,
    region?: string,
    client?: S3Client,
    // Everything beyond the region: an endpoint for storage that
    // is not AWS, path-style addressing to go with it, and storage's own
    // credentials when it has them. Passed in rather than read here, so
    // this store reads no global state and a test can point it at a real
    // server without setting variables for the whole process.
    options?: S3ClientConfig,
  ) {
    if (!bucket) {
      throw new Error('S3RunArtifactStore requires a non-empty bucket name')
    }
    this.client = client ?? new S3Client({ ...(region ? { region } : {}), ...(options ?? {}) })
  }

  async putTree(ref: RunArtifactRef, localDir: string, keyPrefix = ''): Promise<void> {
    // A missing source is a no-op: a run with no artifacts of a given kind
    // shouldn't fail finalize. Only plain files really inside `localDir`
    // are sent (`walkArtifactTree`), read from the handle that was checked.
    await walkArtifactTree(localDir, keyPrefix, async (key, fd) => {
      let body: Buffer
      try {
        body = readFdBounded(fd, ARTIFACT_FILE_LIMIT_BYTES)
      } catch {
        return // grew past its limit while read: not uploaded
      }
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: runArtifactObjectKey(ref, key),
          Body: body,
          ContentType: runArtifactContentType(key),
        }),
      )
    })
  }

  async openReadStream(ref: RunArtifactRef, relPath: string): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: runArtifactObjectKey(ref, relPath),
      }),
    )
    if (!res.Body) {
      throw new Error(`Empty S3 body for ${relPath}`)
    }
    // In the Node runtime the GetObject Body is a Node Readable.
    return res.Body as Readable
  }

  async head(ref: RunArtifactRef, relPath: string): Promise<RunArtifactStat> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: runArtifactObjectKey(ref, relPath),
        }),
      )
      return {
        exists: true,
        size: res.ContentLength,
        lastModified: res.LastModified,
      }
    } catch (err) {
      if (isNotFound(err)) return { exists: false }
      throw err
    }
  }

  async deleteRun(ref: RunArtifactRef): Promise<void> {
    await deleteS3Prefix(this.client, this.bucket, runArtifactPrefix(ref))
  }

  async deleteTraces(ref: RunArtifactRef): Promise<void> {
    // Same list+batch-delete loop as deleteRun, but only the trace keys —
    // the html-report and other objects stay.
    await deleteS3Prefix(this.client, this.bucket, runArtifactPrefix(ref), isTraceArtifactKey)
  }

  async deleteWorkspace(orgId: string, workspaceId: string): Promise<void> {
    await deleteS3Prefix(this.client, this.bucket, runArtifactWorkspacePrefix(orgId, workspaceId))
  }

  async deleteOrg(orgId: string): Promise<void> {
    await deleteS3Prefix(this.client, this.bucket, runArtifactOrgPrefix(orgId))
  }
}
