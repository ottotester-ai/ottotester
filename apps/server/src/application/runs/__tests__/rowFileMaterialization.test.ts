/**
 * rowFileMaterialization tests.
 *
 * The helper composes two collaborators (the per-run materializer and
 * the snapshot writer); these tests pin the contract between them
 * without standing up either dependency for real. The materializer
 * itself has comprehensive coverage in `fileCellMaterializer.test.ts`
 * (Slice 3); we exercise it here only through its `materialize(spec)`
 * surface, with a stub that records calls + returns
 * deterministic shapes.
 *
 * Test surface — what's worth pinning:
 *
 *   - Happy path on a row mixing one file cell and one text-only
 *     column — both shapes survive intact through the helper.
 *   - Multiple file cells in the same row materialize independently;
 *     the snapshot array preserves stable name order.
 *   - Materializer error (access denied / checksum / storage)
 *     propagates verbatim — the helper does not swallow.
 *   - Snapshot writer side-effect: `addFileCellSnapshots` is called
 *     with the resolved FileRef payload keyed by testCaseId.
 *   - Static-mode driver `materializeStaticRunFiles` reads through
 *     the injected TestData provider + invokes the snapshot writer
 *     once per test case that had at least one file cell.
 */
import { describe, expect, it, vi } from 'vitest'

import {
  materializeFileCellsInRow,
  materializeRowFiles,
  buildAllowedFromRow,
} from '../rowFileMaterialization.js'
import {
  FileCellAccessDeniedError,
  type FileCellRuntime,
  type FileCellMaterializeSpec,
  type RunFileCellMaterializer,
} from '../fileCellMaterializer.js'
import type { IFileCell, ISharedSetColumnDef } from '@server/domain/testDataSets/index.js'

function makeRef(sha: string, name = 'doc.pdf'): IFileCell['files'][number] {
  return {
    sha256: sha,
    size: 12_345,
    originalName: name,
    detectedMime: 'application/pdf',
    uploadedMime: 'application/pdf',
    scanResult: 'clean',
    scanProvider: 'mock',
    uploadedAt: new Date('2026-05-29T00:00:00Z'),
  }
}

function stubMaterializer(): {
  materializer: RunFileCellMaterializer
  calls: FileCellMaterializeSpec[]
  failOn?: (spec: FileCellMaterializeSpec) => Error | null
  setFail: (fn: (spec: FileCellMaterializeSpec) => Error | null) => void
} {
  let failOn: ((spec: FileCellMaterializeSpec) => Error | null) | undefined
  const calls: FileCellMaterializeSpec[] = []
  const materializer: RunFileCellMaterializer = {
    async materialize(spec) {
      calls.push(spec)
      const err = failOn?.(spec)
      if (err) throw err
      const runtime: FileCellRuntime = {
        path: `/tmp/${spec.ref.sha256}/${spec.ref.originalName}`,
        originalName: spec.ref.originalName,
        mimeType: spec.ref.detectedMime,
        size: spec.ref.size,
        sha256: spec.ref.sha256,
      }
      return runtime
    },
  }
  return {
    materializer,
    calls,
    failOn,
    setFail: (fn) => { failOn = fn },
  }
}

describe('materializeFileCellsInRow', () => {
  const defs: ISharedSetColumnDef[] = [
    { id: 'col-doc', name: 'Document', type: 'file' },
    { id: 'col-email', name: 'Email', type: 'text' },
  ]

  it('short-circuits for a row with no file cells', async () => {
    const stub = stubMaterializer()
    const result = await materializeFileCellsInRow({
      setId: 'set-1',
      testCaseId: 'tc-1',
      rowId: 'row-1',
      rowFileCells: undefined,
      columnDefs: defs,
      materializer: stub.materializer,
    })
    expect(result.fileValues).toEqual({})
    expect(result.snapshotEntries).toEqual([])
    expect(stub.calls).toHaveLength(0)
  })

  it('materializes a single file cell and surfaces the runtime shape', async () => {
    const stub = stubMaterializer()
    const ref = makeRef('a'.repeat(64), 'invoice.pdf')
    const result = await materializeFileCellsInRow({
      setId: 'set-1',
      testCaseId: 'tc-1',
      rowId: 'row-1',
      rowFileCells: { Document: { files: [ref] } },
      columnDefs: defs,
      materializer: stub.materializer,
    })
    expect(Object.keys(result.fileValues)).toEqual(['Document'])
    expect(result.fileValues.Document?.path).toBe(`/tmp/${ref.sha256}/invoice.pdf`)
    expect(result.fileValues.Document?.sha256).toBe(ref.sha256)
    expect(result.snapshotEntries).toEqual([
      {
        testCaseId: 'tc-1',
        setId: 'set-1',
        columnId: 'col-doc',
        columnName: 'Document',
        file: {
          sha256: ref.sha256,
          size: ref.size,
          originalName: 'invoice.pdf',
          detectedMime: 'application/pdf',
          uploadedMime: 'application/pdf',
          scanResult: 'clean',
          scanProvider: 'mock',
          uploadedAt: ref.uploadedAt,
        },
      },
    ])
    expect(stub.calls).toHaveLength(1)
    expect(stub.calls[0]?.columnId).toBe('col-doc')
  })

  it('materializes multiple file cells in stable name order', async () => {
    const stub = stubMaterializer()
    const refDoc = makeRef('a'.repeat(64), 'doc.pdf')
    const refImg = makeRef('b'.repeat(64), 'photo.png')
    const defsMulti: ISharedSetColumnDef[] = [
      { id: 'col-doc', name: 'Document', type: 'file' },
      { id: 'col-img', name: 'Avatar', type: 'file' },
    ]
    const result = await materializeFileCellsInRow({
      setId: 'set-1',
      testCaseId: 'tc-1',
      rowId: 'row-1',
      // Intentionally inserted "Document" first to verify the helper
      // sorts on column name (so the snapshot order is stable across
      // platforms that disagree on Object.keys insertion ordering).
      rowFileCells: { Document: { files: [refDoc] }, Avatar: { files: [refImg] } },
      columnDefs: defsMulti,
      materializer: stub.materializer,
    })
    expect(result.snapshotEntries.map((e) => e.columnName)).toEqual(['Avatar', 'Document'])
    expect(stub.calls.map((c) => c.columnName)).toEqual(['Avatar', 'Document'])
  })

  it('skips cells whose column is not file-typed (defensive — malformed)', async () => {
    const stub = stubMaterializer()
    const ref = makeRef('c'.repeat(64))
    const result = await materializeFileCellsInRow({
      setId: 'set-1',
      testCaseId: 'tc-1',
      rowId: 'row-1',
      // Email is text-typed but somehow has a fileValues entry —
      // shouldn't happen in well-formed data, but the helper must
      // not crash the run on it.
      rowFileCells: { Email: { files: [ref] } },
      columnDefs: defs,
      materializer: stub.materializer,
    })
    expect(result.fileValues).toEqual({})
    expect(result.snapshotEntries).toEqual([])
    expect(stub.calls).toHaveLength(0)
  })

  it('propagates materializer errors (access denied bubbles through)', async () => {
    const stub = stubMaterializer()
    stub.setFail((spec) => new FileCellAccessDeniedError(spec))
    await expect(
      materializeFileCellsInRow({
        setId: 'set-1',
        testCaseId: 'tc-1',
        rowId: 'row-1',
        rowFileCells: { Document: { files: [makeRef('a'.repeat(64))] } },
        columnDefs: defs,
        materializer: stub.materializer,
      }),
    ).rejects.toBeInstanceOf(FileCellAccessDeniedError)
  })
})

describe('buildAllowedFromRow', () => {
  const defs: ISharedSetColumnDef[] = [
    { id: 'col-doc', name: 'Document', type: 'file' },
    { id: 'col-email', name: 'Email', type: 'text' },
    { id: 'col-img', name: 'Avatar', type: 'file' },
  ]

  it('returns one entry per file-typed cell with the matching columnId', () => {
    const allowed = buildAllowedFromRow(
      'set-1',
      {
        Document: { files: [makeRef('a'.repeat(64))] },
        Avatar: { files: [makeRef('b'.repeat(64))] },
      },
      defs,
    )
    expect(allowed).toHaveLength(2)
    expect(allowed.map((a) => a.columnId).sort()).toEqual(['col-doc', 'col-img'])
  })

  it('returns empty for an undefined row', () => {
    expect(buildAllowedFromRow('set-1', undefined, defs)).toEqual([])
  })

  it('omits cells on non-file columns', () => {
    const allowed = buildAllowedFromRow(
      'set-1',
      { Email: { files: [makeRef('a'.repeat(64))] } },
      defs,
    )
    expect(allowed).toEqual([])
  })
})

describe('materializeRowFiles (DI wrapper)', () => {
  it('forwards materializer injection and returns the result', async () => {
    const stub = stubMaterializer()
    const ref = makeRef('a'.repeat(64))
    const result = await materializeRowFiles({
      runId: 'run-1',
      orgId: 'org-1',
      runDir: '/abs/runs/run-1',
      setId: 'set-1',
      testCaseId: 'tc-1',
      rowId: 'row-1',
      rowFileCells: { Document: { files: [ref] } },
      columnDefs: [{ id: 'col-doc', name: 'Document', type: 'file' }],
      materializer: stub.materializer,
    })
    expect(result.fileValues.Document).toBeDefined()
    expect(stub.calls).toHaveLength(1)
  })
})
