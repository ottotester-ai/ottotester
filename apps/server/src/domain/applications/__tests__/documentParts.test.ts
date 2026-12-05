/**
 * Where a read takes a document's parts from: the saved ones, while the
 * text is the one they came from and every one has its quote; otherwise
 * they are found again. No layout rule decides a part. Pure, so no
 * database or model.
 */
import { describe, it, expect } from 'vitest'
import { resolveDocumentParts } from '../documentParts.js'

const quoted = [
  { id: 'p1', title: 'Log in', quote: 'Users can log in.' },
  { id: 'p2', title: 'Gone', quote: 'Old text.', missingFromSourceAt: new Date() },
]

describe('resolveDocumentParts', () => {
  it('reuses the saved quoted parts still in the document while the text is the one they came from', () => {
    expect(resolveDocumentParts({ contentHash: 'v1', partsContentHash: 'v1', parts: quoted }))
      .toEqual({ kind: 'saved', parts: [quoted[0]] })
  })

  it('finds the parts again when the text changed, or the parts predate the text check', () => {
    expect(resolveDocumentParts({ contentHash: 'v2', partsContentHash: 'v1', parts: quoted })).toEqual({ kind: 'find' })
    expect(resolveDocumentParts({ contentHash: 'v1', parts: quoted })).toEqual({ kind: 'find' })
  })

  it('finds the parts again when a saved part has no quote, since it could not be confirmed', () => {
    const parts = [{ id: 'p1', title: 'Log in', quote: 'Users can log in.' }, { id: 'p3', title: 'Log out' }]
    expect(resolveDocumentParts({ contentHash: 'v1', partsContentHash: 'v1', parts })).toEqual({ kind: 'find' })
  })

  it('finds the parts of a document never read, or read with none found', () => {
    expect(resolveDocumentParts({ contentHash: 'v1' })).toEqual({ kind: 'find' })
    expect(resolveDocumentParts({ contentHash: 'v1', partsContentHash: 'v1', parts: [] })).toEqual({ kind: 'find' })
  })
})

describe('the parts of a document of existing tests', () => {
  it("are its saved tests, without a quote, less those whose file can't be read; one the proposer couldn't read is tried again", () => {
    const parts = [
      { id: 'a', title: 'signs in' },
      { id: 'b', title: 'e2e/broken.spec.ts', unreadReason: "It can't be read.", unreadBy: 'reader' as const },
      { id: 'c', title: 'finds a grant', unreadReason: 'It builds its steps when it runs.', unreadBy: 'proposer' as const },
    ]
    expect(resolveDocumentParts({ contentHash: 'v1', partsContentHash: 'v1', contents: 'existing-tests', parts }))
      .toEqual({ kind: 'tests', parts: [parts[0], parts[2]] })
  })
})
