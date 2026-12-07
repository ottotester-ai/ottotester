/**
 * Tests for `createRunFileCellMaterializer`.
 *
 * Covers six scenarios:
 *   1. happy path → file lands in worktree, sha verified, runtime
 *      ref returned, success log event emitted
 *   2. sha cache hit → second materialize for the same sha does NOT
 *      re-read the store
 *   3. sha mismatch → throws `FileChecksumMismatchError`, leaves no
 *      file on disk, emits sha-mismatch log event
 *   4. cross-org access denied → throws `FileCellAccessDeniedError`
 *      when the spec's (setId, columnId, sha) isn't in the allow set
 *   5. stale-reference denied → same error code; access-control is
 *      one gate, both failures route through it
 *   6. storage read error → throws `FileCellStorageError`, wraps the
 *      underlying error as `.cause`, emits storage-error log event
 *
 * Plus the worktree-cleanup verification: materialized files live
 * under `<runDir>/.shared-set-files/...`. The test creates one,
 * then `rm -rf`s the runDir (simulating what the appRepo's
 * worktreeRemove does at finalize/abandon time) and confirms the
 * materialized files are gone. The materializer itself adds no
 * cleanup hook — the test exists so a future contributor who breaks
 * the assumption (e.g. by writing outside the worktree) sees the
 * red light before the worktree-leak hits production.
 *
 * Uses `DiskSharedSetFileStore` against a tmp dir for the store
 * dependency — no S3 fakery needed, matches the existing
 * `sharedSetFileStore.test.ts` pattern. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DiskSharedSetFileStore } from '@server/infrastructure/runArtifacts/index.js'
import type { IFileRef } from '@server/domain/testDataSets/index.js'

import {
  createRunFileCellMaterializer,
  FileCellAccessDeniedError,
  FileChecksumMismatchError,
  FileCellStorageError,
  __MATERIALIZED_SUBDIR_FOR_TESTING,
  type AllowedFileSpec,
  type FileCellMaterializeSpec,
  type FileCellMaterializeEvent,
} from '../fileCellMaterializer.js'

const ORG = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const SET = 'e593b467-64de-4362-9627-fde53c662a8e'
const COL_PDF = 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f'

let tmpRoot: string
let storeDir: string
let runDir: string

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fileCellMaterializer-'))
  storeDir = path.join(tmpRoot, 'store')
  runDir = path.join(tmpRoot, 'run')
  await fsp.mkdir(storeDir, { recursive: true })
  await fsp.mkdir(runDir, { recursive: true })
})

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true })
})

/** Seed a file into the disk store under (org, set, col, sha) and
 * return the matching IFileRef + AllowedFileSpec the materializer
 * will accept. Shared fixture builder — every test starts from
 * here so the "bytes were uploaded properly" precondition is one
 * implementation we trust. */
async function seedFile(opts: {
  orgId?: string
  setId?: string
  columnId?: string
  rowId?: string
  columnName?: string
  bytes: Buffer
  originalName?: string
  detectedMime?: string
  uploadedMime?: string
}): Promise<{
  store: DiskSharedSetFileStore
  spec: FileCellMaterializeSpec
  allowed: AllowedFileSpec
}> {
  const orgId = opts.orgId ?? ORG
  const setId = opts.setId ?? SET
  const columnId = opts.columnId ?? COL_PDF
  const rowId = opts.rowId ?? 'row-1'
  const columnName = opts.columnName ?? 'Document'
  const sha = createHash('sha256').update(opts.bytes).digest('hex')
  const detectedMime = opts.detectedMime ?? 'application/pdf'
  const ref: IFileRef = {
    sha256: sha,
    size: opts.bytes.length,
    originalName: opts.originalName ?? 'evidence.pdf',
    detectedMime,
    uploadedMime: opts.uploadedMime ?? detectedMime,
    scanResult: 'clean',
    scanProvider: 'mock',
    uploadedAt: new Date('2026-05-29T00:00:00Z'),
  }
  const store = new DiskSharedSetFileStore(storeDir)
  await store.put(orgId, setId, columnId, sha, detectedMime, opts.bytes)
  return {
    store,
    spec: { setId, rowId, columnId, columnName, ref },
    allowed: { setId, columnId, sha256: sha },
  }
}

describe('createRunFileCellMaterializer', () => {
  describe('happy path', () => {
    it('downloads, verifies sha, writes into the run worktree, returns runtime ref', async () => {
      const bytes = Buffer.from('%PDF-1.4 sample evidence bytes here', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      const events: FileCellMaterializeEvent[] = []
      const m = createRunFileCellMaterializer({
        runId: 'run-1',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store,
        log: (e) => events.push(e),
      })

      const runtime = await m.materialize(spec)

      expect(runtime.path).toMatch(
        new RegExp(`${__MATERIALIZED_SUBDIR_FOR_TESTING}.${spec.ref.sha256}.evidence\\.pdf$`),
      )
      expect(runtime.originalName).toBe('evidence.pdf')
      expect(runtime.mimeType).toBe('application/pdf')
      expect(runtime.size).toBe(bytes.length)
      expect(runtime.sha256).toBe(spec.ref.sha256)

      // File is actually on disk inside the runDir
      const onDisk = await fsp.readFile(runtime.path)
      expect(onDisk.equals(bytes)).toBe(true)
      expect(runtime.path.startsWith(runDir)).toBe(true)

      // Log event
      expect(events).toHaveLength(1)
      expect(events[0]?.outcome).toBe('success')
      expect(events[0]?.setId).toBe(spec.setId)
      expect(events[0]?.columnName).toBe('Document')
      expect(events[0]?.sha256).toBe(spec.ref.sha256)
      expect(events[0]?.size).toBe(bytes.length)
      expect(typeof events[0]?.durationMs).toBe('number')
    })

    it('sanitizes traversal-y originalName into a safe local filename', async () => {
      const bytes = Buffer.from('csv,data\n1,2\n', 'utf8')
      const { store, spec, allowed } = await seedFile({
        bytes,
        detectedMime: 'text/csv',
        originalName: '../../escape.csv',
      })

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store,
      })
      const runtime = await m.materialize(spec)

      // Path must stay inside `<runDir>/<MATERIALIZED_SUBDIR>/<sha>/`.
      const expectedDir = path.join(runDir, __MATERIALIZED_SUBDIR_FOR_TESTING, spec.ref.sha256)
      expect(path.dirname(runtime.path)).toBe(expectedDir)
      // The dot prefix + slash characters in originalName got
      // sanitized rather than carried through to the local path.
      expect(path.basename(runtime.path)).not.toContain('/')
      expect(path.basename(runtime.path)).not.toContain('\\')
      expect(path.basename(runtime.path).startsWith('.')).toBe(false)
    })
  })

  describe('per-run sha cache', () => {
    it('returns the same path on a second materialize of the same sha without re-reading the store', async () => {
      const bytes = Buffer.from('repeated payload', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      // Wrap the store to count reads — same bytes / sha across two
      // materialize calls must produce one store read, not two.
      let reads = 0
      const countingStore = {
        ...store,
        openReadStream: async (
          orgId: string,
          setId: string,
          columnId: string,
          sha: string,
        ) => {
          reads += 1
          return store.openReadStream(orgId, setId, columnId, sha)
        },
        head: store.head.bind(store),
        put: store.put.bind(store),
        delete: store.delete.bind(store),

        deleteSet: store.deleteSet.bind(store),

        deleteOrg: store.deleteOrg.bind(store),


        listFiles: store.listFiles.bind(store),
      }

      const events: FileCellMaterializeEvent[] = []
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store: countingStore,
        log: (e) => events.push(e),
      })

      const a = await m.materialize(spec)
      const b = await m.materialize(spec)

      expect(a.path).toBe(b.path)
      expect(reads).toBe(1)
      expect(events.map((e) => e.outcome)).toEqual(['success', 'cacheHit'])
    })

    it('shares one in-flight download when two parallel calls hit the same sha', async () => {
      const bytes = Buffer.from('parallel payload', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      let reads = 0
      const countingStore = {
        head: store.head.bind(store),
        put: store.put.bind(store),
        delete: store.delete.bind(store),

        deleteSet: store.deleteSet.bind(store),

        deleteOrg: store.deleteOrg.bind(store),


        listFiles: store.listFiles.bind(store),
        openReadStream: async (
          orgId: string,
          setId: string,
          columnId: string,
          sha: string,
        ) => {
          reads += 1
          // Sleep so the second concurrent call lands during the
          // in-flight download — without the promise-keyed cache
          // shape, this would race a second store read.
          await new Promise((resolve) => setTimeout(resolve, 25))
          return store.openReadStream(orgId, setId, columnId, sha)
        },
      }

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store: countingStore,
      })

      const [a, b] = await Promise.all([m.materialize(spec), m.materialize(spec)])
      expect(a.path).toBe(b.path)
      expect(reads).toBe(1)
    })

    it('different cells claiming the same sha share one download (cross-test-case sharing)', async () => {
      const bytes = Buffer.from('cross-tc payload', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      // A second spec for a DIFFERENT (rowId, columnId) but the
      // SAME (setId, sha) — represents the same file referenced
      // from two different test cases in one run. The design calls
      // this out explicitly: "downloads each unique sha once into the
      // run worktree."
      const secondSpec: FileCellMaterializeSpec = {
        setId: spec.setId,
        rowId: 'row-2',
        columnId: spec.columnId,
        columnName: spec.columnName,
        ref: spec.ref,
      }

      let reads = 0
      const countingStore = {
        head: store.head.bind(store),
        put: store.put.bind(store),
        delete: store.delete.bind(store),

        deleteSet: store.deleteSet.bind(store),

        deleteOrg: store.deleteOrg.bind(store),


        listFiles: store.listFiles.bind(store),
        openReadStream: async (
          orgId: string,
          setId: string,
          columnId: string,
          sha: string,
        ) => {
          reads += 1
          return store.openReadStream(orgId, setId, columnId, sha)
        },
      }

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store: countingStore,
      })

      const a = await m.materialize(spec)
      const b = await m.materialize(secondSpec)
      expect(a.path).toBe(b.path)
      expect(reads).toBe(1)
    })
  })

  describe('a stored hash that is not a hash', () => {
    it('refuses it before making any folder from it', async () => {
      const bytes = Buffer.from('%PDF-1.4 sample', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })
      const bad = '../../outside'
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [{ ...allowed, sha256: bad }],
        store,
        log: () => undefined,
      })
      await expect(m.materialize({ ...spec, ref: { ...spec.ref, sha256: bad } })).rejects.toThrow()
      const outside = path.join(runDir, __MATERIALIZED_SUBDIR_FOR_TESTING, bad)
      await expect(fsp.access(outside)).rejects.toThrow()
    })
  })

  describe('sha mismatch', () => {
    it('throws FileChecksumMismatchError when storage bytes hash to a different value', async () => {
      const bytes = Buffer.from('truth', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      // Mutate the ref's recorded sha to a different value — the
      // bytes on disk don't change, so the materializer's
      // recomputed digest disagrees with the ref's claim.
      const wrongSha = createHash('sha256').update('lies').digest('hex')
      const tamperedSpec: FileCellMaterializeSpec = {
        ...spec,
        ref: { ...spec.ref, sha256: wrongSha },
      }
      const tamperedAllowed: AllowedFileSpec = {
        ...allowed,
        sha256: wrongSha,
      }
      // Re-seed under the wrong sha so the store actually returns
      // bytes (the materializer must read and THEN reject on hash
      // mismatch, not on a 404). Use the wrong-sha key with the
      // RIGHT bytes — the deliberate corruption shape.
      await store.put(ORG, spec.setId, spec.columnId, wrongSha, 'application/pdf', bytes)

      const events: FileCellMaterializeEvent[] = []
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [tamperedAllowed],
        store,
        log: (e) => events.push(e),
      })

      await expect(m.materialize(tamperedSpec)).rejects.toThrow(FileChecksumMismatchError)
      await expect(m.materialize(tamperedSpec)).rejects.toThrow(/Checksum mismatch/)

      // The half-written file MUST not survive — leaving it would
      // let a buggy caller bypass the check by reading the path
      // directly.
      const expectedPath = path.join(
        runDir,
        __MATERIALIZED_SUBDIR_FOR_TESTING,
        wrongSha,
        'evidence.pdf',
      )
      await expect(fsp.access(expectedPath)).rejects.toThrow()

      // Two events because we called materialize twice above.
      expect(events.every((e) => e.outcome === 'sha-mismatch')).toBe(true)
    })

    it('error message names the test (set / row / column / column display name)', async () => {
      const bytes = Buffer.from('a', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      // Same mutation as above — wrong sha in ref but real bytes
      // at that key.
      const wrong = createHash('sha256').update('z').digest('hex')
      await store.put(ORG, spec.setId, spec.columnId, wrong, 'application/pdf', bytes)

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [{ ...allowed, sha256: wrong }],
        store,
      })

      try {
        await m.materialize({ ...spec, ref: { ...spec.ref, sha256: wrong } })
        expect.unreachable('materialize should have thrown')
      } catch (err) {
        if (!(err instanceof FileChecksumMismatchError)) throw err
        // The message must name the operator-visible identifiers
        // so a debugging human can locate the cell without grep.
        expect(err.message).toContain(spec.setId)
        expect(err.message).toContain(spec.rowId)
        expect(err.message).toContain(spec.columnId)
        expect(err.message).toContain('"Document"')
      }
    })
  })

  describe('access-control gate', () => {
    it('throws FileCellAccessDeniedError when the spec is not in the allow set (cross-org)', async () => {
      const bytes = Buffer.from('cross-org payload', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      // Run was admitted with an allow set scoped to ANOTHER set
      // entirely — simulates the cross-org case (snapshots are
      // per-run, runs are per-org, so a spec from a different
      // org's set would never be in the allow set).
      const wrongOrgAllowed: AllowedFileSpec = {
        setId: 'someone-elses-set',
        columnId: 'someone-elses-column',
        sha256: allowed.sha256,
      }
      const events: FileCellMaterializeEvent[] = []
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [wrongOrgAllowed],
        store,
        log: (e) => events.push(e),
      })

      await expect(m.materialize(spec)).rejects.toThrow(FileCellAccessDeniedError)
      expect(events.map((e) => e.outcome)).toEqual(['access-denied'])
    })

    it('throws FileCellAccessDeniedError when the cell sha was replaced after admission (stale reference)', async () => {
      const bytes = Buffer.from('payload v1', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      // Operator replaces the cell with new bytes AFTER the run
      // was admitted; the run's allow set still names the OLD
      // sha. Generated spec at runtime requests the new sha →
      // denied.
      const newBytes = Buffer.from('payload v2', 'utf8')
      const newSha = createHash('sha256').update(newBytes).digest('hex')
      await store.put(ORG, spec.setId, spec.columnId, newSha, 'application/pdf', newBytes)

      const staleSpec: FileCellMaterializeSpec = {
        ...spec,
        ref: { ...spec.ref, sha256: newSha, size: newBytes.length },
      }

      const events: FileCellMaterializeEvent[] = []
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed], // still the OLD sha
        store,
        log: (e) => events.push(e),
      })

      await expect(m.materialize(staleSpec)).rejects.toThrow(FileCellAccessDeniedError)
      expect(events[0]?.outcome).toBe('access-denied')
    })

    it('does not read the store on a denied call', async () => {
      const bytes = Buffer.from('x', 'utf8')
      const { store, spec } = await seedFile({ bytes })

      let reads = 0
      const countingStore = {
        head: store.head.bind(store),
        put: store.put.bind(store),
        delete: store.delete.bind(store),

        deleteSet: store.deleteSet.bind(store),

        deleteOrg: store.deleteOrg.bind(store),


        listFiles: store.listFiles.bind(store),
        openReadStream: async () => {
          reads += 1
          throw new Error('should not be called')
        },
      }

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [], // empty — denies everything
        store: countingStore,
      })

      await expect(m.materialize(spec)).rejects.toThrow(FileCellAccessDeniedError)
      expect(reads).toBe(0)
    })
  })

  describe('storage error', () => {
    it('throws FileCellStorageError when the store openReadStream rejects', async () => {
      const bytes = Buffer.from('x', 'utf8')
      const { spec, allowed } = await seedFile({ bytes })

      const explodingStore = {
        head: async () => ({ exists: false }),
        put: async () => undefined,
        delete: async () => undefined,

        deleteSet: async () => undefined,

        deleteOrg: async () => undefined,


        listFiles: async function* () {},
        openReadStream: async () => {
          throw new Error('simulated S3 503')
        },
      }

      const events: FileCellMaterializeEvent[] = []
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store: explodingStore,
        log: (e) => events.push(e),
      })

      const err = await m.materialize(spec).then(
        () => {
          throw new Error('should have rejected')
        },
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(FileCellStorageError)
      expect((err as FileCellStorageError).cause).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('simulated S3 503')
      expect(events.map((e) => e.outcome)).toEqual(['storage-error'])
    })

    it('removes a failed sha from the cache so a retry can re-attempt', async () => {
      const bytes = Buffer.from('flaky payload', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      let calls = 0
      const flakyStore = {
        head: store.head.bind(store),
        put: store.put.bind(store),
        delete: store.delete.bind(store),

        deleteSet: store.deleteSet.bind(store),

        deleteOrg: store.deleteOrg.bind(store),


        listFiles: store.listFiles.bind(store),
        openReadStream: async (
          orgId: string,
          setId: string,
          columnId: string,
          sha: string,
        ) => {
          calls += 1
          if (calls === 1) throw new Error('flaky transient failure')
          return store.openReadStream(orgId, setId, columnId, sha)
        },
      }

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store: flakyStore,
      })

      await expect(m.materialize(spec)).rejects.toThrow(FileCellStorageError)
      // Retry succeeds — if the failed promise stayed in the cache
      // the second call would re-throw the cached failure.
      const runtime = await m.materialize(spec)
      expect(runtime.path).toBeTruthy()
      expect(calls).toBe(2)
    })

    it('throws FileCellStorageError when materialized size disagrees with ref.size (post-hash size mismatch)', async () => {
      // Construct a corrupt scenario where the store returns bytes
      // that match the ref's sha (no checksum mismatch) but the
      // ref.size field disagrees with the actual byte length —
      // would indicate a stale ref + a logical contradiction. The
      // materializer treats this as a storage error.
      const bytes = Buffer.from('honest bytes', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      const liarSpec: FileCellMaterializeSpec = {
        ...spec,
        ref: { ...spec.ref, size: 99999 }, // lying
      }
      // allowed entry matches the spec's sha — gate passes,
      // mismatch surfaces from the size check post-pipeline.
      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store,
      })

      await expect(m.materialize(liarSpec)).rejects.toThrow(FileCellStorageError)
      await expect(m.materialize(liarSpec)).rejects.toThrow(/size/i)
    })
  })

  describe('worktree cleanup', () => {
    it('writes materialized files under runDir so existing worktree teardown removes them', async () => {
      const bytes = Buffer.from('teardown payload', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store,
      })

      const runtime = await m.materialize(spec)
      // Sanity precondition — file is on disk inside runDir.
      await expect(fsp.access(runtime.path)).resolves.toBeUndefined()
      expect(runtime.path.startsWith(runDir)).toBe(true)

      // Simulate the worktree teardown the appRepo does at run
      // finalize/abandon time. This is `git worktree remove`'s
      // disk-effect: the entire worktree tree is removed. If the
      // materializer ever wrote outside `runDir`, this rm wouldn't
      // catch it and the test would fail when we verify below.
      await fsp.rm(runDir, { recursive: true, force: true })

      await expect(fsp.access(runtime.path)).rejects.toThrow()
    })
  })

  describe('configuration guards', () => {
    it('rejects a non-absolute runDir at construction (catches caller passing a relative worktree path)', () => {
      expect(() =>
        createRunFileCellMaterializer({
          runId: 'r',
          runDir: 'tmp/relative',
          orgId: ORG,
          allowed: [],
        }),
      ).toThrow(/absolute/i)
    })

    it('does not throw out of materialize when the log callback throws (broken sink must not break the run)', async () => {
      const bytes = Buffer.from('robust logging', 'utf8')
      const { store, spec, allowed } = await seedFile({ bytes })

      const m = createRunFileCellMaterializer({
        runId: 'r',
        runDir,
        orgId: ORG,
        allowed: [allowed],
        store,
        log: () => {
          throw new Error('sink broken')
        },
      })

      // Log throws on every event but materialize still resolves.
      await expect(m.materialize(spec)).resolves.toBeTruthy()
    })
  })
})
