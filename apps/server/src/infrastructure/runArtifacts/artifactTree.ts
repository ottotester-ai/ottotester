/**
 * Walk a run's artifact folder for upload, reading only files that are
 * really inside it.
 *
 * A run folder is where a team's test code runs, so the code can leave
 * links in it, or point a report or output folder somewhere else. The
 * server reads more than the test user can, so following such a link would
 * let a test publish a server file (its settings, another run's folder) as
 * one of its run's artifacts. Each store used to walk the folder itself and
 * skip links only below the top; both now share this one walker so the
 * rule can't drift between them.
 *
 * Lives beside the stores rather than in `pathSafety` because it knows what
 * a store needs: a key per file and an open handle to read it from.
 */
import fs from 'node:fs'
import path from 'node:path'
import { ARTIFACT_FILE_LIMIT_BYTES, listFolderUnder, openFileUnder } from '../pathSafety.js'

/** How deep the walk goes. Real reports nest a few levels; this only
 * stops a runaway walk. */
const MAX_DEPTH = 32

/**
 * Call `visit` once for each plain file under `localDir`, with its key
 * (`keyPrefix/<path inside localDir>`) and an open handle to read it from.
 * The handle is closed after `visit` settles.
 *
 * `localDir` sits in the run's output folder, which test code writes, so
 * the walk starts from that folder (its parent, whose own parent is the
 * server's) and opens every folder on the way by handle, never through a
 * link (`listFolderUnder`, `openFileUnder`). Links, hard-linked files and
 * files over `ARTIFACT_FILE_LIMIT_BYTES` are skipped. A missing folder, or
 * one that is itself a link, is skipped whole.
 */
export async function walkArtifactTree(
  localDir: string,
  keyPrefix: string,
  visit: (key: string, fd: number, size: number) => Promise<void>,
): Promise<void> {
  const root = path.dirname(path.resolve(localDir))
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return
    for (const entry of listFolderUnder(root, dir)) {
      const child = path.join(dir, entry.name)
      const key = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await walk(child, key, depth + 1)
      } else if (entry.isFile()) {
        const opened = openFileUnder(root, child, ARTIFACT_FILE_LIMIT_BYTES)
        if (opened === null) continue
        try {
          await visit(key, opened.fd, opened.stats.size)
        } finally {
          fs.closeSync(opened.fd)
        }
      }
      // Links, sockets and the like are skipped: artifact trees are plain
      // files and folders.
    }
  }
  await walk(path.resolve(localDir), keyPrefix, 0)
}
