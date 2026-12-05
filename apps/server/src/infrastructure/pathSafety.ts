/**
 * pathSafety — shared validators for caller-controlled path inputs.
 *
 * Ids and relative paths that get joined into on-disk paths often
 * originate in caller-controlled storage (Mongo document fields, URL
 * params). Validating them in one place keeps the rules from drifting
 * between the modules that build filesystem paths — today the git
 * state-layout helpers and the run-artifact store.
 *
 * It also holds `openInsideFolder`, for reading a folder that someone
 * else could change while the server reads it: a run folder, where a
 * team's test code runs and can plant links.
 */
import fs from 'node:fs'
import { Transform } from 'node:stream'
import path from 'node:path'

/**
 * Throws unless `segment` is UUID-shape (hex digits + hyphens, 1-64
 * chars). Used for ids that flow into on-disk paths — applies a
 * strict allowlist so a separator or traversal sequence in a
 * corrupted record can't escape the intended directory.
 */
export function assertSafePathSegment(segment: string, label: string): void {
  if (typeof segment !== 'string' || segment.length === 0 || segment.length > 64) {
    throw new Error(`Invalid ${label}: must be a non-empty string ≤ 64 chars`)
  }
  if (!/^[a-f0-9-]+$/i.test(segment)) {
    throw new Error(`Invalid ${label}: must contain only hex digits and hyphens`)
  }
}

/**
 * Throws unless `relPath` is safe to join onto a base directory.
 * Rejects absolute paths, backslashes (Windows separator / escape),
 * and any empty / `.` / `..` segment.
 *
 * Empty segments matter beyond traversal: `a//b`, `/a`, and `a/` would
 * collapse on a filesystem (`.split('/').filter(Boolean)`) but NOT in
 * an S3 object key, so the same relPath could map to two different
 * physical locations across the disk and S3 stores. Rejecting empty
 * segments keeps the mapping identical on both backends. A post-join
 * containment check at the call site is still recommended as
 * defense-in-depth.
 */
export function assertSafeRelPath(relPath: string): void {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new Error('Invalid relPath: must be a non-empty string')
  }
  if (path.isAbsolute(relPath) || /[\\]/.test(relPath)) {
    throw new Error('Invalid relPath: must be a relative, forward-slash path')
  }
  if (relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(
      'Invalid relPath: must not contain empty, "." or ".." path segments',
    )
  }
}

/** What `openInsideFolder` opened: an open file handle, and what it is. The
 * caller closes `fd`. */
export interface OpenedInside {
  fd: number
  stats: fs.Stats
  /** Where the opened file or folder really is. */
  realPath: string
}

/** The real path of an open file handle. On Linux it is read from the
 * handle itself, so a name swapped for a link after the open can't change
 * the answer. Elsewhere it falls back to resolving the name, which is as
 * good as the platform allows: test code is only fenced off on Linux. */
function realPathOf(fd: number, name: string): string {
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/self/fd/${fd}`)
  return fs.realpathSync(name)
}

/**
 * Open `target` only if it is really inside the folder whose real path is
 * `folderReal`, and is of the `kind` asked for. Returns null otherwise, and
 * for anything that vanished or can't be opened.
 *
 * Built for folders that test code can change while the server reads them.
 * The last part of the name is never followed if it is a link, and the
 * check is made on the opened handle, not the name, so swapping a folder
 * on the way for a link can't send the server somewhere else. A file must
 * have no other names (hard links): a second name could be a server file
 * that test code linked in. Opened without waiting, so a named pipe can't
 * hang the server.
 */
export function openInsideFolder(folderReal: string, target: string, kind: 'file' | 'dir'): OpenedInside | null {
  const c = fs.constants
  const flags = c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0) | (kind === 'dir' ? c.O_DIRECTORY ?? 0 : 0)
  let fd: number
  try {
    fd = fs.openSync(target, flags)
  } catch {
    return null
  }
  try {
    const stats = fs.fstatSync(fd)
    const rightKind = kind === 'dir' ? stats.isDirectory() : stats.isFile() && stats.nlink === 1
    const realPath = realPathOf(fd, target)
    const inside = realPath === folderReal || realPath.startsWith(folderReal.endsWith(path.sep) ? folderReal : folderReal + path.sep)
    if (rightKind && inside) return { fd, stats, realPath }
  } catch {
    // fall through: close and refuse
  }
  fs.closeSync(fd)
  return null
}

/**
 * Write `content` to the file at `name` inside `folder`, never through a
 * link, and never into a file someone else left there.
 *
 * For a folder test code can add entries to (a run folder, whose sticky
 * bit lets the test user make and remove only its own entries): whatever
 * file or link is at the file's name is removed first (the folder's owner
 * may remove anything in it), then the file is made new. A folder at that
 * name is refused, never removed. Making it new never follows
 * a link at that name, so if test code puts one back in between, the
 * write fails rather than landing wherever the link points.
 *
 * `name` is one plain name, or a relative path such as `tests/a/b.spec.ts`.
 * The folders on the way are walked from `folder` one at a time, each
 * opened by its handle without following a link, and made when missing,
 * so a folder on the way swapped for a link stops the write instead of
 * sending it somewhere else. `folder` itself is the caller's, and trusted.
 * With `append`, the text is added to the end when the file there is the
 * server's own plain file, opened without following a link; anything else
 * there is replaced.
 */
export function writeFileInFolder(folder: string, name: string, content: string | Uint8Array, opts: { append?: boolean } = {}): void {
  // Split as the platform does, so the file lands where `path` says it
  // is: on Linux a backslash is part of a name, not a folder break.
  const parts = name.split(process.platform === 'win32' ? /[\\/]/ : /\//)
  if (path.isAbsolute(name) || /^[a-zA-Z]:/.test(name) || parts.some(p => p === '' || p === '.' || p === '..')) {
    throw new Error(`writeFileInFolder takes a plain file name or a relative path inside the folder, not "${name}"`)
  }
  const c = fs.constants
  const fileName = parts[parts.length - 1]
  let dirFd: number | null = null
  let dirPath = folder
  try {
    if (parts.length > 1) {
      dirFd = fs.openSync(folder, c.O_RDONLY | (c.O_DIRECTORY ?? 0))
      for (const part of parts.slice(0, -1)) {
        const base = process.platform === 'linux' ? `/proc/self/fd/${dirFd}` : dirPath
        // Made if missing; `mkdir` never follows a link at the name, and
        // the open below refuses one.
        try { fs.mkdirSync(path.join(base, part)) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
        const next = openPart(dirFd, dirPath, part, c.O_RDONLY | (c.O_DIRECTORY ?? 0))
        fs.closeSync(dirFd)
        dirFd = next
        dirPath = path.join(dirPath, part)
      }
    }
    const base = dirFd !== null && process.platform === 'linux' ? `/proc/self/fd/${dirFd}` : dirPath
    writeOneFile(path.join(base, fileName), content, opts)
  } finally {
    if (dirFd !== null) fs.closeSync(dirFd)
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p)
  } catch {
    return null
  }
}

/** The write itself, at a name whose folder has been checked: see
 * `writeFileInFolder`. */
function writeOneFile(target: string, content: string | Uint8Array, opts: { append?: boolean }): void {
  const c = fs.constants
  const bytes = typeof content === 'string' ? Buffer.from(content) : content
  if (opts.append) {
    // Add to the end of the server's own file, opened without following a
    // link. Anything else at that name is replaced below.
    let fd: number | null = null
    try {
      fd = fs.openSync(target, c.O_WRONLY | c.O_APPEND | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0))
      const st = fs.fstatSync(fd)
      const ownUid = typeof process.getuid === 'function' ? process.getuid() : st.uid
      if (st.isFile() && st.nlink === 1 && st.uid === ownUid) {
        fs.writeSync(fd, bytes)
        return
      }
    } catch {
      // missing, a link, or not a plain file: made new below
    } finally {
      if (fd !== null) fs.closeSync(fd)
    }
  }
  // A file or a link there is removed; a folder is refused, never
  // emptied, so a bad name can't erase one.
  const there = lstatOrNull(target)
  if (there?.isDirectory()) throw new Error(`writeFileInFolder won't replace the folder at "${path.basename(target)}" with a file`)
  fs.rmSync(target, { force: true })
  const fd = fs.openSync(target, c.O_WRONLY | c.O_CREAT | c.O_EXCL | (c.O_NOFOLLOW ?? 0), 0o644)
  try {
    fs.writeSync(fd, bytes)
  } finally {
    fs.closeSync(fd)
  }
}

/** The most the server reads of a file test code wrote that it parses:
 * results, attachments, evidence, handed-on values. */
export const PARSED_FILE_LIMIT_BYTES = 20 * 1024 * 1024

/** The most the server copies of one run artifact: a trace, a video. */
export const ARTIFACT_FILE_LIMIT_BYTES = 1024 * 1024 * 1024

/** Open one path part inside the folder open as `dirFd`, never following
 * a link at it. On Linux the folder's handle is part of the path, so the
 * part is looked up in that very folder, however its name has changed. */
function openPart(dirFd: number, dirPath: string, part: string, flags: number): number {
  const base = process.platform === 'linux' ? `/proc/self/fd/${dirFd}` : dirPath
  return fs.openSync(path.join(base, part), flags | (fs.constants.O_NOFOLLOW ?? 0))
}

/**
 * Open `target`, which must lie inside the folder `root`, walking from
 * `root` one path part at a time: no part may be a link, every folder on
 * the way is opened by handle, and the file must be a regular file with
 * one name (no hard link to someone else's file) and no bigger than
 * `maxBytes`. `root` itself is opened without following a link, so its
 * own path must be one the server trusts (its parent folder the
 * server's). Returns the open handle and the file's details, or null when
 * any check fails or the file is missing. The caller closes the handle.
 */
export function openFileUnder(root: string, target: string, maxBytes: number): { fd: number; stats: fs.Stats } | null {
  const c = fs.constants
  const rootPath = path.resolve(root)
  const rel = path.relative(rootPath, path.resolve(target))
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  const parts = rel.split(path.sep)
  let dirFd: number
  try {
    dirFd = fs.openSync(rootPath, c.O_RDONLY | (c.O_DIRECTORY ?? 0) | (c.O_NOFOLLOW ?? 0))
  } catch {
    return null
  }
  let dirPath = rootPath
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openPart(dirFd, dirPath, part, c.O_RDONLY | (c.O_DIRECTORY ?? 0))
      fs.closeSync(dirFd)
      dirFd = next
      dirPath = path.join(dirPath, part)
    }
    const fd = openPart(dirFd, dirPath, parts[parts.length - 1], c.O_RDONLY | (c.O_NONBLOCK ?? 0))
    const stats = fs.fstatSync(fd)
    if (stats.isFile() && stats.nlink === 1 && stats.size <= maxBytes) return { fd, stats }
    fs.closeSync(fd)
    return null
  } catch {
    return null
  } finally {
    fs.closeSync(dirFd)
  }
}

/**
 * Read a file test code wrote, through `openFileUnder`, from the same
 * handle that was checked. Throws an `ENOENT` error, as for a missing
 * file, when the file is missing or refused, so callers' "not there"
 * handling covers both.
 */
export function readFileUnder(root: string, target: string, maxBytes: number): Buffer
export function readFileUnder(root: string, target: string, maxBytes: number, encoding: BufferEncoding): string
export function readFileUnder(root: string, target: string, maxBytes: number, encoding?: BufferEncoding): Buffer | string {
  const opened = openFileUnder(root, target, maxBytes)
  if (opened === null) {
    throw Object.assign(new Error(`ENOENT: no readable file of test output at '${target}'`), { code: 'ENOENT' })
  }
  try {
    const buf = readFdBounded(opened.fd, maxBytes)
    return encoding ? buf.toString(encoding) : buf
  } finally {
    fs.closeSync(opened.fd)
  }
}

/**
 * Read an open file to its end, but never more than `maxBytes`: a file
 * test code keeps writing while the server reads it can't grow past the
 * limit checked when it was opened. Throws an `ENOENT` error, as for a
 * refused file, when it does.
 */
export function readFdBounded(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = []
  let total = 0
  const chunk = Buffer.alloc(64 * 1024)
  for (;;) {
    const n = fs.readSync(fd, chunk, 0, chunk.length, null)
    if (n === 0) break
    total += n
    if (total > maxBytes) throw Object.assign(new Error('ENOENT: test output grew past its size limit while being read'), { code: 'ENOENT' })
    chunks.push(Buffer.from(chunk.subarray(0, n)))
  }
  return Buffer.concat(chunks, total)
}

/** A stream of an open file that fails if more than `maxBytes` come out of
 * it, for copying a large artifact without holding it all in memory. The
 * caller closes `fd`. */
export function boundedReadStream(fd: number, maxBytes: number): NodeJS.ReadableStream {
  let total = 0
  const counter = new Transform({
    transform(data: Buffer, _enc, done) {
      total += data.length
      done(total > maxBytes ? Object.assign(new Error('test output grew past its size limit while being copied'), { code: 'ENOENT' }) : null, data)
    },
  })
  // One byte past the limit is enough to tell that it grew past it.
  return fs.createReadStream('', { fd, start: 0, end: maxBytes, autoClose: false }).pipe(counter)
}

/** The names in the folder `dir` inside `root`, opened as `openFileUnder`
 * opens a file's folders, so no link on the way is followed. [] when the
 * folder is missing or refused. */
export function listFolderUnder(root: string, dir: string): fs.Dirent[] {
  const c = fs.constants
  const rootPath = path.resolve(root)
  const rel = path.relative(rootPath, path.resolve(dir))
  if (rel.startsWith('..') || path.isAbsolute(rel)) return []
  let dirFd: number
  try {
    dirFd = fs.openSync(rootPath, c.O_RDONLY | (c.O_DIRECTORY ?? 0) | (c.O_NOFOLLOW ?? 0))
  } catch {
    return []
  }
  let dirPath = rootPath
  try {
    for (const part of rel === '' ? [] : rel.split(path.sep)) {
      const next = openPart(dirFd, dirPath, part, c.O_RDONLY | (c.O_DIRECTORY ?? 0))
      fs.closeSync(dirFd)
      dirFd = next
      dirPath = path.join(dirPath, part)
    }
    return fs.readdirSync(process.platform === 'linux' ? `/proc/self/fd/${dirFd}` : dirPath, { withFileTypes: true })
  } catch {
    return []
  } finally {
    fs.closeSync(dirFd)
  }
}

/**
 * Remove `target`, which must lie inside the folder `root`, reaching it as
 * `openFileUnder` does: every folder on the way opened by handle, none a
 * link. A folder test code can write could otherwise have a part of the
 * path swapped for a link, and the removal would land outside it. The
 * last part is removed itself (a link is removed, never followed), with
 * everything in it when it is a folder. Nothing happens when it is
 * missing or anything on the way is refused.
 */
export function removeUnder(root: string, target: string): void {
  const c = fs.constants
  const rootPath = path.resolve(root)
  const rel = path.relative(rootPath, path.resolve(target))
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return
  const parts = rel.split(path.sep)
  let dirFd: number
  try {
    dirFd = fs.openSync(rootPath, c.O_RDONLY | (c.O_DIRECTORY ?? 0) | (c.O_NOFOLLOW ?? 0))
  } catch {
    return
  }
  let dirPath = rootPath
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openPart(dirFd, dirPath, part, c.O_RDONLY | (c.O_DIRECTORY ?? 0))
      fs.closeSync(dirFd)
      dirFd = next
      dirPath = path.join(dirPath, part)
    }
    const base = process.platform === 'linux' ? `/proc/self/fd/${dirFd}` : dirPath
    fs.rmSync(path.join(base, parts[parts.length - 1]), { recursive: true, force: true })
  } catch {
    // refused on the way, or already gone
  } finally {
    fs.closeSync(dirFd)
  }
}
