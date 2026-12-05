/**
 * sharedSetFileStore — S3 storage for Shared Data Set file cells.
 *
 * Sibling to `s3RunArtifactStore` rather than an extension because the
 * two stores have different shape contracts:
 *   - The run-artifact store speaks in `RunArtifactRef` (run-shaped
 *     ids: org/workspace/app/variant/run + relPath).
 *   - The file-cell store speaks in `(orgId, setId, columnId, sha)`.
 * Coercing both into one interface would either force a fake "ref"
 * shape on the file store or weaken the run store's typed signature.
 * Per the "two unrelated concerns in one directory is a smell" rule
 * we keep them as parallel modules in the same directory — both
 * write to the same bucket, share key-safety primitives, and share
 * the S3 client construction code via the factory.
 *
 * The disk equivalent for local dev lives in `diskSharedSetFileStore.ts`.
 * The store factory in `sharedSetFileStoreFactory.ts` picks one based
 * on `RUN_ARTIFACT_STORE` (same selector — one knob keeps both
 * stores aligned to the same backing kind).
 *
 * Operations. The orchestrator only needs four:
 *   - `head(orgId, setId, columnId, sha)` — does this object exist?
 *     Cheap dedup probe before the put.
 *   - `put(orgId, setId, columnId, sha, contentType, buffer)` —
 *     write the bytes. Idempotent (S3 overwrites).
 *   - `openReadStream(orgId, setId, columnId, sha)` — Slice 3
 *     materializer pulls the bytes back into the run worktree.
 *   - `delete(orgId, setId, columnId, sha)` — remove one file.
 *   - `deleteSet(orgId, setId)` / `deleteOrg(orgId)` — remove every
 *     file of a set or an organization, for the deleted-data cleanup.
 *   - `listFiles()` — every stored file, for the daily unused-file
 *     cleanup.
 *
 * No `putTree`-like operations exist here — file cells are single
 * objects, not directory trees.
 */
import type { Readable } from 'node:stream'

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'

import { deleteS3Prefix } from './s3DeletePrefix.js'
import {
  parseSharedSetFileKey,
  SHARED_SET_FILES_PREFIX,
  sharedSetFileKey,
  sharedSetOrgPrefix,
  sharedSetPrefix,
  type SharedSetFileKeyParts,
} from './sharedSetFileKey.js'

export interface SharedSetFileStat {
  exists: boolean
  /** Byte size of the object. Absent when `exists` is false. */
  size?: number
  /** Last-modified timestamp. Absent when `exists` is false. */
  lastModified?: Date
}

/** One stored file, as a listing returns it. */
export interface StoredSharedSetFile extends SharedSetFileKeyParts {
  /** When the bytes were last written. Absent if the storage did not
   * say, in which case the file is treated as new and kept. */
  lastModified?: Date
}

export interface SharedSetFileStore {
  /** Every stored file, for the daily unused-file cleanup. Keys that are
   * not shaped like a shared-set file are skipped. */
  listFiles(): AsyncIterable<StoredSharedSetFile>
  head(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<SharedSetFileStat>
  put(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
    contentType: string,
    body: Buffer,
  ): Promise<void>
  openReadStream(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<Readable>
  delete(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<void>
  /** Remove every uploaded file of one data set. A set with no files
   * is a no-op, not an error. */
  deleteSet(orgId: string, setId: string): Promise<void>
  /** Remove every uploaded file of one organization. Called by the
   * deleted-data cleanup before it removes the organization's records. */
  deleteOrg(orgId: string): Promise<void>
}

/** True for the S3 "object not found" shapes — same predicate the
 * run-artifact store uses; copied here verbatim to avoid creating a
 * cross-store coupling for a 3-line helper. */
function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  return (
    e?.name === 'NotFound' ||
    e?.name === 'NoSuchKey' ||
    e?.$metadata?.httpStatusCode === 404
  )
}

export class S3SharedSetFileStore implements SharedSetFileStore {
  constructor(
    private readonly bucket: string,
    private readonly client: S3Client,
  ) {
    if (!bucket) {
      throw new Error('S3SharedSetFileStore requires a non-empty bucket name')
    }
  }

  async head(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<SharedSetFileStat> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: sharedSetFileKey(orgId, setId, columnId, sha),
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

  async put(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
    contentType: string,
    body: Buffer,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: sharedSetFileKey(orgId, setId, columnId, sha),
        Body: body,
        ContentType: contentType,
      }),
    )
  }

  async openReadStream(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: sharedSetFileKey(orgId, setId, columnId, sha),
      }),
    )
    if (!res.Body) {
      throw new Error(
        `Empty S3 body for shared-set file ${orgId}/${setId}/${columnId}/${sha}`,
      )
    }
    return res.Body as Readable
  }

  async delete(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: sharedSetFileKey(orgId, setId, columnId, sha),
      }),
    )
  }

  async deleteSet(orgId: string, setId: string): Promise<void> {
    await deleteS3Prefix(this.client, this.bucket, sharedSetPrefix(orgId, setId))
  }

  async *listFiles(): AsyncIterable<StoredSharedSetFile> {
    let continuationToken: string | undefined
    do {
      const listed = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: SHARED_SET_FILES_PREFIX,
          ContinuationToken: continuationToken,
        }),
      )
      for (const obj of listed.Contents ?? []) {
        const parts = obj.Key ? parseSharedSetFileKey(obj.Key) : null
        if (parts) yield { ...parts, ...(obj.LastModified ? { lastModified: obj.LastModified } : {}) }
      }
      continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined
    } while (continuationToken)
  }

  async deleteOrg(orgId: string): Promise<void> {
    await deleteS3Prefix(this.client, this.bucket, sharedSetOrgPrefix(orgId))
  }
}
