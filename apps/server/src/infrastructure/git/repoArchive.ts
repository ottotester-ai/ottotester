/**
 * repoArchive — build a per-app mirror repo's `.zip` for download, and
 * the variant export Export Tests builds on it.
 *
 * Both downloads first save the whole app (`saveApplicationHistory`) and
 * read every repository file at the version that save returns, not from
 * the working folder. The saves to an app's repository take turns, and a
 * version never changes, so the zip can't catch a save halfway through.
 *
 * What each download holds:
 *
 * - The application download: every tracked file at that version, plus the
 *   full `.git` directory (history), plus `export.json`. Building the list
 *   from git rather than walking the folder is the load-bearing safety
 *   choice: `getRepoPath(slug)` is ALSO the parent of `.worktrees/<runId>/`
 *   and `runs/<variant>/<runId>/` (traces, reports, screenshots, page
 *   data), which must never leak into a download.
 * - The variant export: that variant's test files, scripts and write-ups at
 *   that version, with no history. Its Test Data comes from one read of
 *   each Set its tests' links name, made now, through
 *   `serializeTestDataSet`, with each uploaded file's bytes from storage.
 *   Then `logins.yaml`, `suites.yaml` and `export.json`, made for this
 *   export. Secrets
 *   come along: the values, defaults and files of secret columns, and each
 *   login's password, token, one-time-code secret and client secret.
 *
 * Everything a variant export holds is read before the zip is returned, so
 * a failed read refuses it rather than sending a cut-off zip. The
 * application download streams its files at that version instead, so a
 * large repository is never held in memory; a git read failing midway ends
 * that download with an error.
 *
 * Every file in either zip is locked with the passphrase the person picked,
 * AES-256, the standard 7-Zip and other zip tools open. File names stay
 * readable; what's in each file is locked. {@link openExport} opens one.
 */
import * as path from 'path'
import { promises as fsp } from 'fs'
import { spawn } from 'child_process'
import { createReadStream } from 'fs'
import { PassThrough, Readable } from 'stream'
import { buffer } from 'stream/consumers'
import { createHash } from 'crypto'
import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
  configure as configureZip,
} from '@zip.js/zip.js'
import type { IApplication } from '@server/db/models/index.js'
import { findById as findTestDataSetById } from '@server/domain/testDataSets/index.js'
import { getCredentialsEachRead } from '@server/domain/credentials/index.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { getSharedSetFileStore } from '@server/infrastructure/runArtifacts/index.js'
import { getRepoPath } from './stateLayout.js'
import { git } from './gitClient.js'
import { resolveSlug, saveApplicationHistory } from './appRepo.js'
import {
  parseTestCase,
  serializeExportManifest,
  serializeLogins,
  serializeSuites,
  suiteFileOf,
  serializeTestDataSet,
  type ExportManifest,
} from './serializers.js'

/** The Application row exists but its mirror repo is absent or unusable
 * (`getRepoPath(slug)/.git` missing) even after saving it. The route maps
 * this to 409. */
export class RepoNotReadyError extends Error {
  constructor(readonly slug: string) {
    super(`Git repo for '${slug}' is not ready (no .git directory)`)
    this.name = 'RepoNotReadyError'
  }
}

/** A variant export matched no files: the variant has no tests in the
 * repo yet. Refused before any byte streams so the route can answer 409
 * with a reason, rather than sending an empty zip. */
export class NothingToExportError extends Error {
  constructor(readonly slug: string, readonly variantId: string) {
    super(`No tracked files for variant '${variantId}' in '${slug}'`)
    this.name = 'NothingToExportError'
  }
}

/** Something the export holds couldn't be read: an uploaded file missing
 * or changed in storage, a test file that doesn't read back, or a login
 * that can't be decrypted. The export is refused rather than sent without
 * it. The message is plain and whole, for the person exporting. */
export class ExportReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExportReadError'
  }
}

// zip.js would use web workers, which a server doesn't run it in.
configureZip({ useWebWorkers: false })

/** The fewest characters a passphrase may have. The dialog asks for the
 * same; the server checks again. */
export const MIN_PASSPHRASE_LENGTH = 12

/** A passphrase shorter than {@link MIN_PASSPHRASE_LENGTH}. */
export class PassphraseTooShortError extends Error {
  constructor() {
    super(`Use a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters.`)
    this.name = 'PassphraseTooShortError'
  }
}

/** An export opened with the wrong passphrase. Nothing inside is read. */
export class WrongPassphraseError extends Error {
  constructor() {
    super('Wrong passphrase.')
    this.name = 'WrongPassphraseError'
  }
}

/** A locked zip opened without a passphrase. Nothing inside is read. */
export class LockedZipError extends Error {
  constructor() {
    super('This zip is locked. Type its passphrase to open it.')
    this.name = 'LockedZipError'
  }
}

/** A file that isn't a zip at all, so it can't be an export. */
export class NotAnExportError extends Error {
  constructor() {
    super("This file isn't an OttoTester export.")
    this.name = 'NotAnExportError'
  }
}

/** An export that would unpack to more than the reader may hold. */
export class ExportTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`This export unpacks to more than ${Math.round(maxBytes / (1024 * 1024))} MB, more than this install takes.`)
    this.name = 'ExportTooLargeError'
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p)
    return true
  } catch {
    return false
  }
}

/** The git executable: `git.exe` on Windows, where a program started
 * without a shell isn't found by its bare name. */
const GIT = process.platform === 'win32' ? 'git.exe' : 'git'

/** Every file path in the repository at a version, relative to its root.
 * `-z` (NUL separated) so paths with spaces or other characters survive
 * without git's quoting. */
async function listFilesAt(repoPath: string, version: string): Promise<string[]> {
  const out = await git(repoPath).raw(['ls-tree', '-r', '-z', '--name-only', version])
  return out.split('\0').filter((f) => f.length > 0)
}

/**
 * Stream files at a version from one `git cat-file --batch`, rather than
 * one git process per file, as one stream per file in `paths` order.
 * Every path must exist at that version.
 *
 * Memory stays near one file, however big the repository: the zip reads
 * the streams one after another, and when the stream next in line holds
 * more than its buffer, git's output is paused until the zip drains it.
 * A read that fails ends the streams it hadn't finished with that error.
 */
function streamFilesAt(repoPath: string, version: string, paths: readonly string[]): Array<{ path: string; stream: PassThrough }> {
  const out = paths.map((p) => ({ path: p, stream: new PassThrough() }))
  if (out.length === 0) return out
  const child = spawn(GIT, ['cat-file', '--batch'], { cwd: repoPath })
  let stderr = ''
  let index = 0
  let header: Buffer[] = []
  // Bytes of the current file still to come; -1 while reading its header.
  let remaining = -1
  let failed = false
  const fail = (err: Error) => {
    if (failed) return
    failed = true
    for (let i = index; i < out.length; i++) out[i].stream.destroy(err)
    child.kill()
  }
  // After a file's bytes, git writes one newline before the next header.
  let skipNewline = false
  child.stdout.on('data', (chunk: Buffer) => {
    let at = 0
    while (at < chunk.length && index < out.length && !failed) {
      if (skipNewline) {
        at += 1
        skipNewline = false
        index += 1
        remaining = -1
        header = []
        continue
      }
      if (remaining < 0) {
        const nl = chunk.indexOf(0x0a, at)
        if (nl < 0) {
          header.push(chunk.subarray(at))
          break
        }
        header.push(chunk.subarray(at, nl))
        at = nl + 1
        const line = Buffer.concat(header).toString()
        const size = /^\S+ blob (\d+)$/.exec(line)?.[1]
        if (size === undefined) return fail(new Error(`${out[index].path} is not a file at ${version.slice(0, 7)}: ${line}`))
        remaining = Number(size)
      } else {
        const take = Math.min(remaining, chunk.length - at)
        out[index].stream.write(chunk.subarray(at, at + take))
        at += take
        remaining -= take
      }
      if (remaining === 0) {
        out[index].stream.end()
        skipNewline = true
      }
    }
    const next = out[index]?.stream
    if (next && next.writableNeedDrain) {
      child.stdout.pause()
      next.once('drain', () => child.stdout.resume())
    }
  })
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
  child.stdin.on('error', () => { /* git ended early; 'close' reports why */ })
  child.on('error', (err) => fail(err))
  child.on('close', (code) => {
    if (code !== 0) return fail(new Error(`git cat-file failed (${code}): ${stderr.trim()}`))
    if (index < out.length && !(index === out.length - 1 && skipNewline)) fail(new Error('git cat-file ended before every file was read'))
  })
  child.stdin.end(paths.map((p) => `${version}:${p}\n`).join(''))
  return out
}

/** Files at a version, each read whole. For the variant export, which
 * reads its tests' files before it sends anything; one variant's tests
 * are small, unlike a whole repository. */
async function readFilesAt(repoPath: string, version: string, paths: readonly string[]): Promise<Map<string, Buffer>> {
  const entries = await Promise.all(
    streamFilesAt(repoPath, version, paths).map(async ({ path: p, stream }) => [p, await buffer(stream)] as const),
  )
  return new Map(entries)
}

/** The folders that belong to one variant in the repository: its tests
 * (YAML + spec) and their Markdown write-ups. Its Test Data isn't read from
 * the repository: the export writes it from the database. */
function variantFolders(variantId: string): string[] {
  return [`tests/_cases/${variantId}`, `tests/_docs/${variantId}`]
}

/** Where `export.json` sits in the zip: at the top, beside the folders. */
export const EXPORT_MANIFEST_NAME = 'export.json'

/** Where `logins.yaml` sits in a variant export. */
export const LOGINS_FILE_NAME = 'logins.yaml'

/** The variant's suites, in a variant export only. */
export const SUITES_FILE_NAME = 'suites.yaml'

/** The bytes of one stored file, checked against its fingerprint. */
async function readStoredFile(orgId: string, setId: string, columnId: string, sha256: string, name: string): Promise<Buffer> {
  try {
    const stream = await getSharedSetFileStore().openReadStream(orgId, setId, columnId, sha256)
    const chunks: Buffer[] = []
    for await (const c of stream) chunks.push(Buffer.from(c as Buffer))
    const body = Buffer.concat(chunks)
    if (createHash('sha256').update(body).digest('hex') !== sha256) {
      throw new Error('its bytes do not match the file that was uploaded')
    }
    return body
  } catch (err) {
    throw new ExportReadError(`The export wasn't made, because the uploaded file "${name}" couldn't be read (${err instanceof Error ? err.message : String(err)}). Try again.`)
  }
}

/**
 * The Test Data a variant export holds: each Set its test files' links
 * name, from one read of that Set now, secrets included, under
 * `tests/_sets/<variantId>/`, with each uploaded file's bytes beside it. A
 * link to a Set that no longer exists, or to no Set, adds nothing.
 */
async function testDataFiles(
  app: Pick<IApplication, 'workspaceId'>,
  orgId: string,
  variantId: string,
  testFiles: ReadonlyMap<string, Buffer>,
): Promise<Array<{ name: string; body: Buffer | string }>> {
  const setIds = new Set<string>()
  for (const [name, body] of testFiles) {
    if (!name.startsWith(`tests/_cases/${variantId}/`) || !name.endsWith('.yaml')) continue
    let setId: string | null | undefined
    try {
      setId = parseTestCase(body.toString('utf8')).dataLink?.setId
    } catch (err) {
      throw new ExportReadError(`The export wasn't made, because the test file ${name} couldn't be read back (${err instanceof Error ? err.message : String(err)}).`)
    }
    if (setId) setIds.add(setId)
  }
  const out: Array<{ name: string; body: Buffer | string }> = []
  // A Set of rows a form should refuse travels with its main Set, so the
  // install it is imported into can find its own Set for that form.
  const queue = [...setIds]
  for (let i = 0; i < queue.length; i++) {
    const setId = queue[i]!
    const set = await findTestDataSetById(String(app.workspaceId), setId)
    if (!set) continue
    if (set.refusedRowsOf && !setIds.has(set.refusedRowsOf)) {
      setIds.add(set.refusedRowsOf)
      queue.push(set.refusedRowsOf)
    }
    const files = serializeTestDataSet(set, { secrets: 'keep' })
    const dir = `tests/_sets/${variantId}/${files.folder}`
    out.push({ name: `${dir}/data.csv`, body: files.csv })
    out.push({ name: `${dir}/settings.yaml`, body: files.settings })
    for (const f of files.formSchemaFiles) out.push({ name: `${dir}/${f.path}`, body: f.text })
    for (const f of files.files) {
      out.push({ name: `${dir}/${f.path}`, body: await readStoredFile(orgId, setId, f.columnId, f.ref.sha256, f.ref.originalName) })
    }
  }
  return out
}

/** One file in a zip: its path and its bytes, text, or a stream. */
interface ZipEntry {
  name: string
  body: Buffer | string | Readable
}

/** Every file under a folder, as paths relative to it. */
async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fsp.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(path.relative(dir, path.join(entry.parentPath, entry.name)))
  }
  return out.sort()
}

/**
 * Write a zip whose every file is locked with `passphrase` (AES-256), as a
 * stream the caller pipes on. Files are added one after another as the
 * reader takes the bytes, so a streamed file is never held whole. A
 * failure while writing ends the stream with that error.
 */
function lockedZip(passphrase: string, entries: () => AsyncIterable<ZipEntry> | Iterable<ZipEntry>): Readable {
  const out = new PassThrough()
  const sink = new WritableStream<Uint8Array>({
    write: (chunk) => new Promise<void>((resolve) => {
      if (out.write(chunk)) resolve()
      else out.once('drain', () => resolve())
    }),
    close: () => { out.end() },
    abort: (err) => { out.destroy(err instanceof Error ? err : new Error(String(err))) },
  })
  const writer = new ZipWriter(sink, { password: passphrase, encryptionStrength: 3 })
  void (async () => {
    try {
      for await (const { name, body } of entries()) {
        const reader = typeof body === 'string'
          ? new TextReader(body)
          : Buffer.isBuffer(body)
            ? new Uint8ArrayReader(new Uint8Array(body))
            : Readable.toWeb(body) as ReadableStream<Uint8Array>
        await writer.add(name, reader)
      }
      await writer.close()
    } catch (err) {
      out.destroy(err instanceof Error ? err : new Error(String(err)))
    }
  })()
  return out
}

/**
 * What a zip holds, read from its list of files alone: each file's name,
 * and whether any file is locked. Names stay readable in a locked zip, so
 * this needs no passphrase and reads nothing inside a file. Throws
 * {@link NotAnExportError} for a file that isn't a zip.
 */
export async function listZipEntries(zip: Uint8Array): Promise<{ names: string[]; locked: boolean }> {
  const reader = new ZipReader(new Uint8ArrayReader(zip))
  try {
    let entries: Awaited<ReturnType<typeof reader.getEntries>>
    try {
      entries = await reader.getEntries()
    } catch {
      throw new NotAnExportError()
    }
    const files = entries.filter((e) => !e.directory)
    return { names: files.map((e) => e.filename), locked: files.some((e) => e.encrypted) }
  } finally {
    await reader.close()
  }
}

/** What zip.js says when a locked file's bytes don't come out right. A
 * passphrase is checked against a short code first, which a wrong one
 * matches now and then (1 in 256 for the older ZipCrypto lock), and then
 * the file fails its checksum, its unpacking, or, for AES, its
 * authentication code. For a locked file, each of these means the
 * passphrase is wrong. */
const WRONG_PASSPHRASE = /invalid password|encrypted entry|invalid crc32|invalid compressed data|invalid authentication code/i

/**
 * Open an export: every file in it, read with `passphrase`. The format's
 * reader for a zip Export Tests or the application download made, and for
 * a team's own zip of tests. Throws {@link LockedZipError} for a locked zip
 * with no passphrase, and {@link WrongPassphraseError} when the passphrase
 * doesn't open it, for the AES lock and the older ZipCrypto lock alike;
 * then nothing inside is returned. An unlocked zip needs no passphrase.
 * Throws {@link NotAnExportError} for a file that isn't a zip.
 *
 * With `maxUnpackedBytes`, throws {@link ExportTooLargeError} before
 * reading anything when the sizes the zip gives for its files add up to
 * more, and while reading if the files turn out larger than they said.
 */
/** A place for one unpacked file that keeps its chunks and adds their size
 * to the running total for the whole zip, failing the moment the total
 * passes the limit, so the rest of the file is never unpacked. Exported
 * for its test: zip.js's own size check stops a real zip first, so only a
 * stream written by hand reaches this one. */
export function cappedWriter(chunks: Uint8Array[], budget: { unpacked: number; max: number | undefined }): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      budget.unpacked += chunk.length
      if (budget.max !== undefined && budget.unpacked > budget.max) throw new ExportTooLargeError(budget.max)
      chunks.push(chunk)
    },
  })
}

export async function openExport(
  zip: Uint8Array,
  passphrase: string | undefined,
  opts: { maxUnpackedBytes?: number } = {},
): Promise<Map<string, Buffer>> {
  const reader = new ZipReader(new Uint8ArrayReader(zip))
  try {
    let entries: Awaited<ReturnType<typeof reader.getEntries>>
    try {
      entries = await reader.getEntries()
    } catch {
      throw new NotAnExportError()
    }
    if (!passphrase && entries.some((e) => !e.directory && e.encrypted)) throw new LockedZipError()
    const max = opts.maxUnpackedBytes
    if (max !== undefined && entries.reduce((n, e) => n + (e.directory ? 0 : e.uncompressedSize), 0) > max) {
      throw new ExportTooLargeError(max)
    }
    const files = new Map<string, Buffer>()
    // Counted chunk by chunk as each file unpacks, so the limit holds even
    // when a zip's stated sizes are false, and a file is never held whole
    // before the check. zip.js also stops a file that runs past its stated
    // size; this does not rely on that.
    const budget = { unpacked: 0, max }
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue
      const chunks: Uint8Array[] = []
      try {
        // The checksum is checked for a locked file, where a wrong
        // passphrase can pass the first check and then unlock nothing but
        // noise. An unlocked file is read as before.
        await entry.getData(cappedWriter(chunks, budget), {
          ...(passphrase ? { password: passphrase } : {}),
          ...(entry.encrypted ? { checkCrc32: true } : {}),
        })
        files.set(entry.filename, Buffer.concat(chunks))
      } catch (err) {
        if (budget.max !== undefined && budget.unpacked > budget.max) throw new ExportTooLargeError(budget.max)
        if (entry.encrypted && err instanceof Error && WRONG_PASSPHRASE.test(err.message)) throw new WrongPassphraseError()
        throw err
      }
    }
    return files
  } finally {
    await reader.close()
  }
}

/**
 * Build a locked zip of the app's mirror repo, or of one variant's export.
 *
 * Without `variantId`: the whole application, every tracked file plus
 * `.git` history, and `export.json` saying it holds no secrets beyond what
 * history keeps. With `variantId`: that variant's tests at the saved
 * version, its Test Data and logins with their secrets, `export.json`, and
 * no `.git`. History is left out because it carries every variant and
 * every earlier version of every test, which is exactly what a person
 * exporting one variant did not ask to hand over.
 *
 * Every file is locked with `passphrase`, which must have at least
 * {@link MIN_PASSPHRASE_LENGTH} characters. `orgId` keys the uploaded
 * files in storage. Returns the zip as a stream to pipe on. Throws
 * {@link PassphraseTooShortError}, {@link NothingToExportError} when a
 * variant export holds no test, {@link ExportReadError} when something it
 * holds can't be read, and {@link RepoNotReadyError} when saving left no
 * repo, all before any byte is sent.
 */
export async function createRepoArchive(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  opts: {
    variantId?: string
    orgId: string
    passphrase: string
    manifest: Omit<ExportManifest, 'formatVersion' | 'secretsIncluded'>
  },
): Promise<Readable> {
  if (opts.passphrase.length < MIN_PASSPHRASE_LENGTH) throw new PassphraseTooShortError()
  const slug = await resolveSlug(app)
  const { variantId } = opts
  // The id becomes part of a path; refuse anything that could climb out
  // of the variant folders. Callers pass a database id, so this never
  // fires in practice.
  if (variantId !== undefined && !/^[A-Za-z0-9_-]+$/.test(variantId)) {
    throw new NothingToExportError(slug, variantId)
  }

  // Every login with its secrets, or no export: one that can't be
  // decrypted is named, so the person can save it again. Checked before
  // the save, which reads the same logins to keep their secrets out of
  // the test files and would otherwise fail first, without the name.
  const logins = variantId === undefined ? null : await getCredentialsEachRead(variantId)
  if (logins && logins.unreadable.length > 0) {
    const where = opts.manifest.variant?.name ?? 'this variant'
    throw new ExportReadError(
      `The login for ${logins.unreadable[0]} on ${where} can't be read, so its password can't be exported. Save it again on the Credentials tab, then export.`,
    )
  }

  const { version } = await saveApplicationHistory(app, 'export: save before downloading', 'system')
  const repoPath = getRepoPath(slug)
  const gitDir = path.join(repoPath, '.git')
  if (!(await exists(gitDir))) throw new RepoNotReadyError(slug)

  const all = await listFilesAt(repoPath, version)
  const picked = variantId === undefined
    ? all
    : all.filter((f) => variantFolders(variantId).some((dir) => f.startsWith(`${dir}/`)))
  if (variantId !== undefined && picked.length === 0) {
    throw new NothingToExportError(slug, variantId)
  }
  const manifest = serializeExportManifest({ ...opts.manifest, secretsIncluded: variantId !== undefined })

  if (variantId !== undefined && logins) {
    // A variant export reads everything it holds before sending a byte: it
    // reads its tests' links first, and a file it can't read refuses it.
    const files = await readFilesAt(repoPath, version, picked)
    const entries: ZipEntry[] = [...files].map(([name, body]) => ({ name, body }))
    entries.push(...await testDataFiles(app, opts.orgId, variantId, files))
    entries.push({ name: LOGINS_FILE_NAME, body: serializeLogins(logins.credentials, { secrets: 'keep' }) })
    const suites = await suiteRepo.listByWorkspace({ workspaceId: app.workspaceId, variantId })
    entries.push({ name: SUITES_FILE_NAME, body: serializeSuites(suites.map((s) => suiteFileOf(s))) })
    entries.push({ name: EXPORT_MANIFEST_NAME, body: manifest })
    return lockedZip(opts.passphrase, () => entries)
  }

  // The application download streams its files, so a large repository is
  // never held in memory. Its history comes from `.git` as it is on disk.
  const gitFiles = await filesUnder(gitDir)
  return lockedZip(opts.passphrase, function* () {
    for (const rel of gitFiles) {
      yield { name: `.git/${rel.split(path.sep).join('/')}`, body: createReadStream(path.join(gitDir, rel)) }
    }
    for (const { path: name, stream } of streamFilesAt(repoPath, version, picked)) yield { name, body: stream }
    yield { name: EXPORT_MANIFEST_NAME, body: manifest }
  })
}
