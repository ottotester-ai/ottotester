/**
 * Tests for `addFileCellSnapshots`.
 *
 * Snapshots are the persisted-shape `FileRef`s a run consumed at
 * claim/materialization time. The original Map-keyed-by-testCaseId
 * draft had two latent hazards:
 *   1. testCaseId in the path could carry Mongo path metacharacters
 *      (dots from `*.spec.ts`, leading `$`) that misroute the write.
 *   2. `$set` overwrote prior claims when a single test case claimed
 *      from multiple shared sets in the same run.
 *
 * Both dissolved by flipping to a flat array: testCaseId becomes a
 * value field on each entry; `$push` with `$each` appends without
 * overwriting. These tests pin the new shape so a future refactor
 * back to a keyed Map would fail loudly.
 *
 * The `TestRun` model is mocked so the filter + update document
 * can be inspected directly.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const modelState = vi.hoisted(() => ({
  updateOne: vi.fn(),
}))

vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    updateOne: modelState.updateOne,
  },
}))

import { addFileCellSnapshots, type FileCellSnapshotEntry } from '../runRepository.js'

beforeEach(() => {
  modelState.updateOne.mockReset()
})

const ENTRY: FileCellSnapshotEntry = {
  testCaseId: 'tc-abc',
  setId: 'set-customers',
  columnId: 'col-doc',
  columnName: 'Document',
  file: {
    sha256: 'a'.repeat(64),
    size: 1024,
    originalName: 'invoice.pdf',
    detectedMime: 'application/pdf',
    uploadedMime: 'application/pdf',
    scanResult: 'clean',
    scanProvider: 'mock',
    uploadedAt: new Date('2026-05-29T00:00:00Z'),
  },
}

describe('addFileCellSnapshots', () => {
  it('appends entries via $push so concurrent claims accumulate instead of overwriting', async () => {
    modelState.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    await addFileCellSnapshots('run-1', [ENTRY])
    expect(modelState.updateOne).toHaveBeenCalledTimes(1)
    const [filter, update] = modelState.updateOne.mock.calls[0]
    expect(filter).toEqual({ _id: 'run-1' })
    expect(update).toEqual({
      $push: { fileCellSnapshots: { $each: [ENTRY] } },
    })
    // Pinning: the write MUST NOT use a $set on a keyed sub-path
    // (the original draft) — that shape silently overwrote
    // prior claims and silently misrouted a testCaseId with dots.
    expect(update).not.toHaveProperty('$set')
  })

  it('is a no-op when entries is empty (no Mongo round-trip)', async () => {
    await addFileCellSnapshots('run-1', [])
    expect(modelState.updateOne).not.toHaveBeenCalled()
  })

  it('persists multiple entries in one $push per call', async () => {
    modelState.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const second: FileCellSnapshotEntry = { ...ENTRY, columnId: 'col-img', columnName: 'Avatar' }
    await addFileCellSnapshots('run-1', [ENTRY, second])
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$push.fileCellSnapshots.$each).toHaveLength(2)
  })

  it('handles a testCaseId with dots without re-encoding (the value-field design dissolves the hazard)', async () => {
    // `test.info().testId` can carry dots from `*.spec.ts` filenames
    // or test titles. With the prior `$set: { 'fileCellSnapshots.<testCaseId>': ... }`
    // shape, dots would have been interpreted as nested path
    // navigation and silently misrouted the write. With the flat
    // array shape testCaseId is just data and any string is fine.
    modelState.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const dotted: FileCellSnapshotEntry = {
      ...ENTRY,
      testCaseId: 'tests/foo.spec.ts > suite > case',
    }
    await addFileCellSnapshots('run-1', [dotted])
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$push.fileCellSnapshots.$each[0].testCaseId).toBe(
      'tests/foo.spec.ts > suite > case',
    )
  })

  it('accumulates entries from multiple shared-set claims by the same test case in one push', async () => {
    // The scenario the original $set-keyed-by-testCaseId draft
    // failed at: one test case claims from set A, then claims from
    // set B. With this single-call shape, the route batches both
    // claims into one push. Across two separate calls (the actual
    // production path), the Mongo $push semantics still accumulate
    // — see the next test for that contract.
    modelState.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const fromSetA: FileCellSnapshotEntry = { ...ENTRY, setId: 'set-A', columnId: 'col-A' }
    const fromSetB: FileCellSnapshotEntry = { ...ENTRY, setId: 'set-B', columnId: 'col-B' }
    await addFileCellSnapshots('run-1', [fromSetA, fromSetB])
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$push.fileCellSnapshots.$each.map((e: FileCellSnapshotEntry) => e.setId))
      .toEqual(['set-A', 'set-B'])
  })

  it('two sequential calls produce two independent pushes (Mongo handles the append)', async () => {
    modelState.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const fromSetA: FileCellSnapshotEntry = { ...ENTRY, setId: 'set-A', columnId: 'col-A' }
    const fromSetB: FileCellSnapshotEntry = { ...ENTRY, setId: 'set-B', columnId: 'col-B' }
    await addFileCellSnapshots('run-1', [fromSetA])
    await addFileCellSnapshots('run-1', [fromSetB])
    expect(modelState.updateOne).toHaveBeenCalledTimes(2)
    // Each call is its own $push — they don't overwrite. Mongo's
    // append-to-array semantics handle the accumulation server-side.
    expect(modelState.updateOne.mock.calls[0][1].$push.fileCellSnapshots.$each[0].setId).toBe('set-A')
    expect(modelState.updateOne.mock.calls[1][1].$push.fileCellSnapshots.$each[0].setId).toBe('set-B')
  })
})
