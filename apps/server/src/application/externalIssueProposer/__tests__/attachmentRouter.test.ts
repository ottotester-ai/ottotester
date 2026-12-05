/**
 * Tests for the attachment content router.
 *
 * `extractText` is mocked; `loadBytes` is a per-attachment stub, so these
 * are pure classification + cap + assembly tests. The load-bearing rule:
 * route by FORMAT, not by extraction success — an encrypted/scanned PDF or
 * a zip becomes a categorized skip, never a bogus image block.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  extractText: vi.fn<(...a: unknown[]) => Promise<{ text: string }>>(),
}))

vi.mock('@server/infrastructure/textExtraction/index.js', () => ({
  extractText: (...a: unknown[]) => hoisted.extractText(...a),
}))

import {
  routeAttachments,
  assembleAttachmentPrompt,
  summarizeSkips,
  resolveAttachmentCaps,
  type RouteAttachmentsResult,
} from '@server/application/externalIssueProposer/attachmentRouter.js'
import type { ExternalAttachment } from '@server/infrastructure/issueTracking/inbound.js'
import {
  compoundFileBytes,
  DOCX_MIME,
  makeDocx,
  makeWorkbook,
  XLSX_MIME,
} from '@server/infrastructure/textExtraction/__tests__/_officeFiles.js'

function att(
  filename: string,
  mimeType: string,
  over: { sizeBytes?: number; bytes?: number[]; loadBytes?: () => Promise<Uint8Array> } = {},
): ExternalAttachment {
  return {
    filename,
    mimeType,
    ...(over.sizeBytes !== undefined ? { sizeBytes: over.sizeBytes } : {}),
    loadBytes: over.loadBytes ?? (async () => new Uint8Array(over.bytes ?? [1, 2, 3])),
  }
}

const BIG = { imageInputSupported: true, maxCount: 100, maxBytes: 100_000_000 }

beforeEach(() => {
  hoisted.extractText.mockReset()
})

describe('routeAttachments — classification', () => {
  it('extracts text from a PDF into a labeled text section', async () => {
    hoisted.extractText.mockResolvedValue({ text: 'the spec body' })
    const r = await routeAttachments([att('spec.pdf', 'application/pdf')], BIG)
    expect(r.textSections).toEqual([{ filename: 'spec.pdf', text: 'the spec body' }])
    expect(r.images).toEqual([])
    expect(r.skips).toEqual([])
  })

  it('extracts .docx as text', async () => {
    hoisted.extractText.mockResolvedValue({ text: 'word doc body' })
    const r = await routeAttachments(
      [att('a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')],
      BIG,
    )
    expect(r.textSections[0].text).toBe('word doc body')
  })

  it('skips a text doc that yields no usable text (empty or extractor error) — never an image', async () => {
    hoisted.extractText.mockResolvedValueOnce({ text: '   ' }) // whitespace only
    hoisted.extractText.mockRejectedValueOnce(new Error('EncryptedPdfError')) // throws
    const r = await routeAttachments(
      [att('scanned.pdf', 'application/pdf'), att('locked.pdf', 'application/pdf')],
      BIG,
    )
    expect(r.textSections).toEqual([])
    expect(r.images).toEqual([])
    expect(r.skips).toEqual([
      { filename: 'scanned.pdf', reason: 'no-extractable-text' },
      { filename: 'locked.pdf', reason: 'no-extractable-text' },
    ])
  })

  it('routes an image to an image part when the model reads images', async () => {
    const r = await routeAttachments([att('shot.png', 'image/png', { bytes: [9, 9] })], BIG)
    expect(r.images).toEqual([{ filename: 'shot.png', image: new Uint8Array([9, 9]), mediaType: 'image/png' }])
    expect(hoisted.extractText).not.toHaveBeenCalled()
  })

  it('skips an image (without downloading) when the model cannot read images', async () => {
    const loadBytes = vi.fn(async () => new Uint8Array([1]))
    const r = await routeAttachments([att('shot.png', 'image/png', { loadBytes })], { ...BIG, imageInputSupported: false })
    expect(r.images).toEqual([])
    expect(r.skips).toEqual([{ filename: 'shot.png', reason: 'no-image-capability' }])
    expect(loadBytes).not.toHaveBeenCalled()
  })

  it('skips a non-text, non-image format as unsupported (no download)', async () => {
    const loadBytes = vi.fn(async () => new Uint8Array([1]))
    const r = await routeAttachments([att('data.zip', 'application/zip', { loadBytes })], BIG)
    expect(r.skips).toEqual([{ filename: 'data.zip', reason: 'unsupported-format' }])
    expect(loadBytes).not.toHaveBeenCalled()
  })

  it('skips an attachment whose download throws (download-failed)', async () => {
    const r = await routeAttachments(
      [att('shot.png', 'image/png', { loadBytes: async () => { throw new Error('net') } })],
      BIG,
    )
    expect(r.skips).toEqual([{ filename: 'shot.png', reason: 'download-failed' }])
  })
})

describe('routeAttachments — MIME fallback to extension', () => {
  it('classifies a generic octet-stream by filename extension', async () => {
    hoisted.extractText.mockResolvedValue({ text: 'pdf body' })
    const r = await routeAttachments(
      [
        att('spec.pdf', 'application/octet-stream'),
        att('shot.png', 'application/octet-stream', { bytes: [7] }),
        att('data.zip', 'application/octet-stream'),
      ],
      BIG,
    )
    expect(r.textSections.map((t) => t.filename)).toEqual(['spec.pdf'])
    expect(r.images).toEqual([{ filename: 'shot.png', image: new Uint8Array([7]), mediaType: 'image/png' }])
    expect(r.skips).toEqual([{ filename: 'data.zip', reason: 'unsupported-format' }])
  })

  it('reads a .csv attachment whatever file type the tracker reports for it', async () => {
    hoisted.extractText.mockResolvedValue({ text: 'a,b' })
    const r = await routeAttachments(
      [
        att('cases.csv', 'text/csv'),
        att('export.csv', 'application/csv'),
        att('windows.csv', 'application/vnd.ms-excel'),
        att('generic.csv', 'application/octet-stream'),
      ],
      BIG,
    )
    expect(r.textSections.map((t) => t.filename)).toEqual(['cases.csv', 'export.csv', 'windows.csv', 'generic.csv'])
    expect(r.skips).toEqual([])
  })

  it('still skips a real .xls workbook reported as application/vnd.ms-excel', async () => {
    const loadBytes = vi.fn(async () => new Uint8Array([1]))
    const r = await routeAttachments([att('budget.xls', 'application/vnd.ms-excel', { loadBytes })], BIG)
    expect(r.skips).toEqual([{ filename: 'budget.xls', reason: 'unsupported-format' }])
    expect(loadBytes).not.toHaveBeenCalled()
  })

  it('skips legacy .doc as unsupported without downloading (extractText rejects it)', async () => {
    const loadBytes = vi.fn(async () => new Uint8Array([1]))
    const r = await routeAttachments([att('old.doc', 'application/msword', { loadBytes })], BIG)
    expect(r.skips).toEqual([{ filename: 'old.doc', reason: 'unsupported-format' }])
    expect(loadBytes).not.toHaveBeenCalled()
  })
})

describe('routeAttachments — Excel workbooks', () => {
  it('extracts .xlsx as text, by its type or by its extension', async () => {
    hoisted.extractText.mockResolvedValue({ text: '## Requirements' })
    const r = await routeAttachments(
      [att('a.xlsx', XLSX_MIME), att('b.xlsx', 'application/octet-stream')],
      BIG,
    )
    expect(r.textSections.map((t) => t.filename)).toEqual(['a.xlsx', 'b.xlsx'])
    expect(r.skips).toEqual([])
  })

  it('reads a real workbook, skips a password-protected one, and keeps the other attachments', async () => {
    // The real reader, so the workbook limits are the ones that run.
    const actual = await vi.importActual<typeof import('@server/infrastructure/textExtraction/index.js')>(
      '@server/infrastructure/textExtraction/index.js',
    )
    hoisted.extractText.mockImplementation(actual.extractText as (...a: unknown[]) => Promise<{ text: string }>)
    const workbook = await makeWorkbook([{ name: 'Requirements', rows: [['ID'], ['R1']] }])
    const docx = await makeDocx('Release notes')
    const r = await routeAttachments(
      [
        att('requirements.xlsx', XLSX_MIME, { loadBytes: async () => new Uint8Array(workbook) }),
        att('locked.xlsx', XLSX_MIME, { loadBytes: async () => new Uint8Array(compoundFileBytes()) }),
        att('notes.docx', DOCX_MIME, { loadBytes: async () => new Uint8Array(docx) }),
      ],
      BIG,
    )
    expect(r.textSections.map((t) => t.filename)).toEqual(['requirements.xlsx', 'notes.docx'])
    expect(r.textSections[0].text).toContain('| R1 |')
    expect(r.textSections[1].text).toContain('Release notes')
    expect(r.skips).toEqual([{ filename: 'locked.xlsx', reason: 'no-extractable-text' }])
  })
})

describe('routeAttachments — caps + order', () => {
  it('applies the count cap and preserves order', async () => {
    hoisted.extractText.mockResolvedValue({ text: 'x' })
    const r = await routeAttachments(
      [att('a.pdf', 'application/pdf'), att('b.pdf', 'application/pdf'), att('c.pdf', 'application/pdf')],
      { ...BIG, maxCount: 2 },
    )
    expect(r.textSections.map((t) => t.filename)).toEqual(['a.pdf', 'b.pdf'])
    expect(r.skips).toEqual([{ filename: 'c.pdf', reason: 'cap-count' }])
  })

  it('cap-bytes via the declared-size pre-check (no download)', async () => {
    const loadBytes = vi.fn(async () => new Uint8Array([1]))
    const r = await routeAttachments(
      [att('big.png', 'image/png', { sizeBytes: 999, loadBytes })],
      { ...BIG, maxBytes: 10 },
    )
    expect(r.skips).toEqual([{ filename: 'big.png', reason: 'cap-bytes' }])
    expect(loadBytes).not.toHaveBeenCalled()
  })

  it('cap-bytes via the post-download size when metadata was absent', async () => {
    const r = await routeAttachments(
      [att('big.png', 'image/png', { bytes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] })],
      { ...BIG, maxBytes: 4 },
    )
    expect(r.images).toEqual([])
    expect(r.skips).toEqual([{ filename: 'big.png', reason: 'cap-bytes' }])
  })

  it('stops downloading once an over-budget download has exhausted the budget', async () => {
    const load1 = vi.fn(async () => new Uint8Array(new Array(20).fill(1))) // 20 > cap 10
    const load2 = vi.fn(async () => new Uint8Array([1])) // small, no declared size
    const r = await routeAttachments(
      [
        att('big.png', 'image/png', { loadBytes: load1 }),
        att('small.png', 'image/png', { loadBytes: load2 }),
      ],
      { ...BIG, maxBytes: 10 },
    )
    expect(r.skips).toEqual([
      { filename: 'big.png', reason: 'cap-bytes' },
      { filename: 'small.png', reason: 'cap-bytes' },
    ])
    expect(load1).toHaveBeenCalled() // downloaded, found over-budget
    expect(load2).not.toHaveBeenCalled() // budget spent → never downloaded
  })
})

describe('assembleAttachmentPrompt', () => {
  it('labels text sections and lists screenshots in image order', () => {
    const routed: RouteAttachmentsResult = {
      textSections: [{ filename: 'spec.pdf', text: 'body one' }],
      images: [
        { filename: 'checkout.png', image: new Uint8Array([1]), mediaType: 'image/png' },
        { filename: 'error.jpg', image: new Uint8Array([2]), mediaType: 'image/jpeg' },
      ],
      skips: [],
    }
    const { appendedText, userImageAttachments } = assembleAttachmentPrompt(routed)
    expect(appendedText).toContain('## Attachment: spec.pdf')
    expect(appendedText).toContain('body one')
    expect(appendedText).toContain('## Attached screenshots (in order)')
    expect(appendedText).toContain('1. checkout.png')
    expect(appendedText).toContain('2. error.jpg')
    // Image parts in the same order as the labels.
    expect(userImageAttachments).toEqual([
      { image: new Uint8Array([1]), mediaType: 'image/png' },
      { image: new Uint8Array([2]), mediaType: 'image/jpeg' },
    ])
  })
})

describe('summarizeSkips', () => {
  it('groups skips by reason', () => {
    expect(
      summarizeSkips([
        { filename: 'a', reason: 'no-image-capability' },
        { filename: 'b', reason: 'no-image-capability' },
        { filename: 'c', reason: 'unsupported-format' },
      ]),
    ).toBe('2 no-image-capability, 1 unsupported-format')
  })
})

describe('resolveAttachmentCaps', () => {
  it('reads env overrides, falling back to the built-in defaults', () => {
    const prevCount = process.env.MAX_ISSUE_ATTACHMENTS
    const prevBytes = process.env.MAX_ISSUE_ATTACHMENT_BYTES
    try {
      delete process.env.MAX_ISSUE_ATTACHMENTS
      delete process.env.MAX_ISSUE_ATTACHMENT_BYTES
      expect(resolveAttachmentCaps()).toEqual({ maxCount: 10, maxBytes: 20 * 1024 * 1024 })
      process.env.MAX_ISSUE_ATTACHMENTS = '3'
      process.env.MAX_ISSUE_ATTACHMENT_BYTES = '4096'
      expect(resolveAttachmentCaps()).toEqual({ maxCount: 3, maxBytes: 4096 })
    } finally {
      if (prevCount === undefined) delete process.env.MAX_ISSUE_ATTACHMENTS
      else process.env.MAX_ISSUE_ATTACHMENTS = prevCount
      if (prevBytes === undefined) delete process.env.MAX_ISSUE_ATTACHMENT_BYTES
      else process.env.MAX_ISSUE_ATTACHMENT_BYTES = prevBytes
    }
  })
})
