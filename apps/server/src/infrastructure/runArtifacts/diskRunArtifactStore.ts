/**
 * DiskRunArtifactStore — filesystem-backed RunArtifactStore.
 *
 * The local-development implementation, and the fallback the cloud
 * used before the S3 store landed. Maps a `RunArtifactRef` to a
 * directory tree:
 *
 *   <baseDir>/runs/<orgId>/<workspaceId>/<applicationId>/<variantId>/<runId>/<relPath>
 *
 * `orgId` leads the key so a future per-org retention
 * rule can filter on the `runs/<orgId>/` prefix. The layout mirrors the
 * S3 object-key scheme one-for-one so the two implementations are
 * interchangeable behind the interface — slice 3 swaps disk for S3
 * without any caller change. The shared key structure lives in
 * `runArtifactKey.ts`; both stores derive their physical location from
 * it, so the two can't drift apart.
 *
 * Path-segment hardening: ref ids and `relPath` both flow in from
 * caller-controlled storage (Mongo fields, URL params). Every ref
 * segment is validated UUID-shape; every `relPath` is rejected if it
 * is absolute or contains a `..` traversal or a backslash. A resolved
 * path that escapes the run directory throws rather than reading or
 * writing outside the tree.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { walkArtifactTree } from './artifactTree.js'
import { ARTIFACT_FILE_LIMIT_BYTES, boundedReadStream } from '../pathSafety.js'

import {
  runArtifactObjectKey,
  runArtifactOrgPrefix,
  runArtifactPrefix,
  runArtifactWorkspacePrefix,
  isTraceArtifactKey,
} from './runArtifactKey.js'
import type {
  RunArtifactRef,
  RunArtifactStat,
  RunArtifactStore,
} from './runArtifactStore.js'

export class DiskRunArtifactStore implements RunArtifactStore {
  /** A disk has no expiry rule, so the daily cleanup deletes old runs. */
  readonly expiresRunsItself = false

  /**
   * @param baseDir Absolute directory under which all run artifacts
   *   are stored. The caller resolves this (typically `<stateDir>/
   *   artifacts`); the store stays free of state-layout coupling so
   *   tests can point it at a temp dir. Readable so the Artifacts page
   *   can show where files are kept and the disk-use count can walk it.
   */
  constructor(readonly baseDir: string) {
    if (!path.isAbsolute(baseDir)) {
      throw new Error('DiskRunArtifactStore baseDir must be an absolute path')
    }
  }

  /** Absolute directory holding one run's artifacts. The forward-slash
   * key from runArtifactPrefix (which validates every ref segment) is
   * split into OS path components. */
  private runDir(ref: RunArtifactRef): string {
    return this.prefixDir(runArtifactPrefix(ref))
  }

  /** Absolute path of one artifact file. runArtifactObjectKey validates
   * the ref segments + relPath; the post-resolution containment check
   * here is defense-in-depth so a crafted `relPath` can't escape the
   * run directory even if a syntactic check missed an encoding. */
  private filePath(ref: RunArtifactRef, relPath: string): string {
    const segments = runArtifactObjectKey(ref, relPath).split('/').filter(Boolean)
    const resolved = path.resolve(this.baseDir, ...segments)
    const runDir = this.runDir(ref)
    if (resolved !== runDir && !resolved.startsWith(runDir + path.sep)) {
      throw new Error('Invalid relPath: resolves outside the run directory')
    }
    return resolved
  }

  async putTree(ref: RunArtifactRef, localDir: string, keyPrefix = ''): Promise<void> {
    // A missing source is a no-op: a run that produced no artifacts of a
    // given kind shouldn't fail finalize. Only plain files really inside
    // `localDir` are copied (`walkArtifactTree`), read from the handle
    // that was checked, never reopened by name.
    await walkArtifactTree(localDir, keyPrefix, async (key, fd) => {
      const dest = this.filePath(ref, key)
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      try {
        await pipeline(boundedReadStream(fd, ARTIFACT_FILE_LIMIT_BYTES), fs.createWriteStream(dest))
      } catch (err) {
        // Grew past its limit while copied: nothing of it is kept.
        await fsp.rm(dest, { force: true })
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    })
  }

  async openReadStream(ref: RunArtifactRef, relPath: string): Promise<Readable> {
    const full = this.filePath(ref, relPath)
    // stat() (not access()) so the promise rejects synchronously for a
    // missing path AND for a directory — access() succeeds on a dir,
    // which would then surface as an async EISDIR 'error' event on a
    // half-built stream instead of a clean rejection at this await.
    const st = await fsp.stat(full)
    if (!st.isFile()) {
      throw new Error(`Not a file: ${relPath}`)
    }
    return fs.createReadStream(full)
  }

  async head(ref: RunArtifactRef, relPath: string): Promise<RunArtifactStat> {
    const full = this.filePath(ref, relPath)
    try {
      const st = await fsp.stat(full)
      if (!st.isFile()) return { exists: false }
      return { exists: true, size: st.size, lastModified: st.mtime }
    } catch (err) {
      // Only a genuine "not found" maps to exists:false. ENOENT — no
      // such path; ENOTDIR — a path component is a file, so the target
      // can't exist. Anything else (EACCES, EIO, …) is a real I/O
      // fault and must propagate so the caller can surface a 500
      // rather than a misleading "missing".
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
      throw err
    }
  }

  async deleteRun(ref: RunArtifactRef): Promise<void> {
    await fsp.rm(this.runDir(ref), { recursive: true, force: true })
  }

  async deleteWorkspace(orgId: string, workspaceId: string): Promise<void> {
    await fsp.rm(this.prefixDir(runArtifactWorkspacePrefix(orgId, workspaceId)), {
      recursive: true,
      force: true,
    })
  }

  async deleteOrg(orgId: string): Promise<void> {
    await fsp.rm(this.prefixDir(runArtifactOrgPrefix(orgId)), { recursive: true, force: true })
  }

  /** Absolute directory for a validated key prefix such as `runs/<org>/`. */
  private prefixDir(prefix: string): string {
    return path.join(this.baseDir, ...prefix.split('/').filter(Boolean))
  }

  async deleteTraces(ref: RunArtifactRef): Promise<void> {
    await this.deleteTraceFilesUnder(this.runDir(ref), '')
  }

  /** Recursively unlink trace files under `dir`. `rel` is the run-relative
   * path so `isTraceArtifactKey` matches by segment. A whole `traces/`
   * directory is dropped wholesale; elsewhere only `trace*.zip` files go,
   * leaving the html-report + screenshots + error-context intact. A
   * missing directory is a no-op (idempotent). */
  private async deleteTraceFilesUnder(dir: string, rel: string): Promise<void> {
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return
      throw err
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const childPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'traces') {
          await fsp.rm(childPath, { recursive: true, force: true })
        } else {
          await this.deleteTraceFilesUnder(childPath, childRel)
        }
      } else if (entry.isFile() && isTraceArtifactKey(childRel)) {
        await fsp.rm(childPath, { force: true })
      }
    }
  }
}
