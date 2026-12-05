/**
 * diskSharedSetFileStore — filesystem-backed SharedSetFileStore for
 * local development.
 *
 * Mirrors the S3 layout one-for-one under a base directory:
 *
 *   <baseDir>/sharedSets/<orgId>/<setId>/<columnId>/<sha>
 *
 * Same key-derivation primitive (`sharedSetFileKey`) used by both
 * stores, so the two can't drift apart. Sibling of
 * `DiskRunArtifactStore` — same shape, different keyspace.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'

import {
  parseSharedSetFileKey,
  SHARED_SET_FILES_PREFIX,
  sharedSetFileKey,
  sharedSetOrgPrefix,
  sharedSetPrefix,
} from './sharedSetFileKey.js'
import type {
  SharedSetFileStat,
  SharedSetFileStore,
  StoredSharedSetFile,
} from './sharedSetFileStore.js'

export class DiskSharedSetFileStore implements SharedSetFileStore {
  constructor(private readonly baseDir: string) {
    if (!path.isAbsolute(baseDir)) {
      throw new Error(
        'DiskSharedSetFileStore baseDir must be an absolute path',
      )
    }
  }

  private fullPath(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): string {
    const key = sharedSetFileKey(orgId, setId, columnId, sha)
    const segments = key.split('/').filter(Boolean)
    const resolved = path.resolve(this.baseDir, ...segments)
    // Defense-in-depth containment check. The key segments are
    // pre-validated, but a future contributor changing the key
    // helper shouldn't be able to silently break containment here.
    if (!resolved.startsWith(this.baseDir + path.sep)) {
      throw new Error('Shared-set file path resolves outside baseDir')
    }
    return resolved
  }

  async head(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<SharedSetFileStat> {
    const p = this.fullPath(orgId, setId, columnId, sha)
    try {
      const st = await fsp.stat(p)
      if (!st.isFile()) return { exists: false }
      return { exists: true, size: st.size, lastModified: st.mtime }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
      throw err
    }
  }

  async put(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
    _contentType: string,
    body: Buffer,
  ): Promise<void> {
    const p = this.fullPath(orgId, setId, columnId, sha)
    await fsp.mkdir(path.dirname(p), { recursive: true })
    await fsp.writeFile(p, body)
  }

  async openReadStream(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<Readable> {
    const p = this.fullPath(orgId, setId, columnId, sha)
    // stat() rather than access() so a directory at the path
    // rejects synchronously instead of surfacing as an EISDIR event
    // on a half-built stream — same pattern as DiskRunArtifactStore.
    const st = await fsp.stat(p)
    if (!st.isFile()) {
      throw new Error(`Not a file: ${p}`)
    }
    return fs.createReadStream(p)
  }

  async delete(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
  ): Promise<void> {
    const p = this.fullPath(orgId, setId, columnId, sha)
    await fsp.rm(p, { force: true })
  }

  async deleteSet(orgId: string, setId: string): Promise<void> {
    await fsp.rm(this.prefixDir(sharedSetPrefix(orgId, setId)), { recursive: true, force: true })
  }

  async deleteOrg(orgId: string): Promise<void> {
    await fsp.rm(this.prefixDir(sharedSetOrgPrefix(orgId)), { recursive: true, force: true })
  }

  /** Walks `sharedSets/<org>/<set>/<column>/<sha>`. The cleanup deletes
   * while this walks, so a folder or file that vanished between being
   * listed and being read is skipped; any other error is thrown. */
  async *listFiles(): AsyncIterable<StoredSharedSetFile> {
    const root = this.prefixDir(SHARED_SET_FILES_PREFIX)
    for (const org of await readDirIfPresent(root)) {
      for (const set of await readDirIfPresent(path.join(root, org))) {
        for (const column of await readDirIfPresent(path.join(root, org, set))) {
          for (const sha of await readDirIfPresent(path.join(root, org, set, column))) {
            const parts = parseSharedSetFileKey(`${SHARED_SET_FILES_PREFIX}${org}/${set}/${column}/${sha}`)
            if (!parts) continue
            const st = await statIfPresent(path.join(root, org, set, column, sha))
            if (st?.isFile()) yield { ...parts, lastModified: st.mtime }
          }
        }
      }
    }
  }

  /** Absolute directory for a validated key prefix such as
   * `sharedSets/<org>/`. */
  private prefixDir(prefix: string): string {
    return path.join(this.baseDir, ...prefix.split('/').filter(Boolean))
  }
}

/** Entry names in `dir`, or none when it is gone or not a folder. */
async function readDirIfPresent(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }
}

/** `stat` of `p`, or undefined when it is gone. */
async function statIfPresent(p: string): Promise<fs.Stats | undefined> {
  try {
    return await fsp.stat(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw err
  }
}
