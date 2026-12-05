/**
 * Text-extraction primitive tests. Covers the format-dispatch +
 * error-throw contract:
 *
 *   - `.txt` / `.md` plain decode (UTF-8 in → string out)
 *   - `.docx` extraction via mammoth (smoke test against a tiny
 *     fixture; the goal is to verify the wiring, not exhaustively
 *     test mammoth)
 *   - `.xlsx` extraction via read-excel-file: sheets as Markdown
 *     tables, cell formatting, and the size / row / password refusals
 *   - `.pdf` extraction via unpdf: native-text, multi-page,
 *     image-only (→ `EmptyExtractionError`), page-cap, corrupt
 *     input, MIME validation
 *   - Encrypted-PDF predicate unit-tested directly with
 *     mock error shapes — no clean way to construct an encrypted
 *     PDF from pure JS in tests, so we test the detection logic in
 *     isolation rather than skipping coverage
 *   - Unsupported extensions throw `UnsupportedFormatError`
 *   - Mismatched MIME / extension throws `UnsupportedFormatError`
 *   - Empty / whitespace-only input throws `EmptyExtractionError`
 *
 * The `.docx`, `.xlsx` and `.pdf` fixtures are built at test setup time
 * (`_officeFiles.ts` for the Office formats, `pdf-lib` for pdf) —
 * no precompiled binary fixtures committed, keeps the repo lean
 * and the tests self-contained.
 */
import { describe, it, expect } from 'vitest'
import {
  extractText,
  UnsupportedFormatError,
  EmptyExtractionError,
  EncryptedPdfError,
  PdfTooManyPagesError,
  EncryptedSpreadsheetError,
  SpreadsheetTooLargeError,
  isPdfPasswordError,
} from '../index.js'
import { compoundFileBytes, makeDocx, makeWorkbook, XLSX_MIME } from './_officeFiles.js'

describe('extractText — plain-text formats', () => {
  it('decodes a .txt file as UTF-8', async () => {
    const result = await extractText({
      filename: 'spec.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello world', 'utf8'),
    })
    expect(result.text).toBe('hello world')
    expect(result.extractorVersion).toBe('passthrough@1')
  })

  it('decodes a .md file as UTF-8 (markdown is passed through verbatim)', async () => {
    const md = '# Heading\n\n- bullet 1\n- bullet 2'
    const result = await extractText({
      filename: 'README.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(md, 'utf8'),
    })
    expect(result.text).toBe(md)
  })

  it('preserves Unicode characters', async () => {
    const text = 'café résumé · 你好 · 🚀'
    const result = await extractText({
      filename: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(text, 'utf8'),
    })
    expect(result.text).toBe(text)
  })

  it('decodes a .feature file (Cucumber / Gherkin) as UTF-8 passthrough', async () => {
    // `.feature` files are extremely high-value input to the candidate
    // proposer — each `Scenario:` block maps almost
    // 1:1 to a candidate. They're plain UTF-8 text with structured
    // Gherkin syntax; the LLM proposer reads the structure directly,
    // no parser needed.
    const gherkin = [
      'Feature: User authentication',
      '',
      '  Scenario: User logs in with valid credentials',
      '    Given the login page is open',
      '    When I enter "alice@example.com" and "secret"',
      '    Then I am redirected to the dashboard',
    ].join('\n')
    const result = await extractText({
      filename: 'auth.feature',
      mimeType: 'text/plain',
      buffer: Buffer.from(gherkin, 'utf8'),
    })
    expect(result.text).toBe(gherkin)
    expect(result.extractorVersion).toBe('passthrough@1')
  })

  it('accepts application/octet-stream as a fallback MIME for .feature (curl-style upload)', async () => {
    // Browsers don't recognize a standard MIME for .feature files,
    // so they typically arrive as octet-stream from the OS picker.
    // The extension is the authoritative signal.
    const result = await extractText({
      filename: 'login.feature',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('Feature: x\n  Scenario: y\n    Given z', 'utf8'),
    })
    expect(result.text).toContain('Scenario: y')
  })

  it('accepts application/octet-stream as a fallback MIME for .txt / .md', async () => {
    // Some clients (curl, older browsers) send octet-stream by
    // default rather than text/plain. The extractor's extension
    // check is the authoritative signal; the MIME allowlist
    // includes octet-stream so these uploads aren't rejected.
    const result = await extractText({
      filename: 'spec.txt',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('content', 'utf8'),
    })
    expect(result.text).toBe('content')
  })

  it('throws EmptyExtractionError on whitespace-only input', async () => {
    await expect(
      extractText({
        filename: 'empty.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('   \n\t  \n', 'utf8'),
      }),
    ).rejects.toThrow(EmptyExtractionError)
  })

  it('throws EmptyExtractionError on a 0-byte buffer', async () => {
    await expect(
      extractText({
        filename: 'empty.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from([]),
      }),
    ).rejects.toThrow(EmptyExtractionError)
  })

  it('rejects a .txt file with an HTML mime type as unsupported', async () => {
    // Defensive: the route layer cross-checks extension vs MIME;
    // the extractor enforces the same rule so a route bug doesn't
    // silently accept the wrong content type.
    await expect(
      extractText({
        filename: 'oops.txt',
        mimeType: 'text/html',
        buffer: Buffer.from('<p>html</p>', 'utf8'),
      }),
    ).rejects.toThrow(UnsupportedFormatError)
  })
})

describe('extractText — .csv as plain text', () => {
  const ROWS = 'Name,Expected\nSearch by mark,Results within two seconds\nCafé,Accented letters kept\n'

  it('saves a UTF-8 .csv as its text', async () => {
    const result = await extractText({ filename: 'cases.csv', mimeType: 'text/csv', buffer: Buffer.from(ROWS, 'utf8') })
    expect(result.text).toBe(ROWS)
    expect(result.extractorVersion).toBe('passthrough@1')
  })

  it('removes a leading byte order mark', async () => {
    const buffer = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ROWS, 'utf8')])
    const result = await extractText({ filename: 'cases.csv', mimeType: 'text/csv', buffer })
    expect(result.text).toBe(ROWS)
  })

  it.each(['text/csv', 'application/csv', 'application/vnd.ms-excel', 'application/octet-stream', 'text/plain'])(
    'accepts a .csv the browser reports as %s',
    async (mimeType) => {
      const result = await extractText({ filename: 'cases.csv', mimeType, buffer: Buffer.from(ROWS, 'utf8') })
      expect(result.text).toBe(ROWS)
    },
  )

  it('still refuses a .txt reported as a spreadsheet, since only .csv takes that type', async () => {
    await expect(
      extractText({ filename: 'notes.txt', mimeType: 'application/vnd.ms-excel', buffer: Buffer.from('x') }),
    ).rejects.toThrow(UnsupportedFormatError)
  })

  it('refuses an empty .csv, even one holding only a byte order mark', async () => {
    await expect(
      extractText({ filename: 'empty.csv', mimeType: 'text/csv', buffer: Buffer.from([0xef, 0xbb, 0xbf, 0x0a]) }),
    ).rejects.toThrow(EmptyExtractionError)
  })

  it('lists .csv in the unsupported-type message', async () => {
    await expect(
      extractText({ filename: 'old.doc', mimeType: 'application/msword', buffer: Buffer.from('x') }),
    ).rejects.toThrow(/Supported: \.txt, \.md, \.csv, \.docx, \.xlsx, \.pdf, \.feature\./)
  })
})

describe('extractText — unsupported formats', () => {
  // Note: `.pdf` was previously asserted as unsupported (deferred to
  // v2). Machine-readable PDF support has since been added; see the
  // `.pdf via unpdf` block below for the success-path tests.

  it('rejects a legacy .doc file (Word 97 binary format)', async () => {
    await expect(
      extractText({
        filename: 'old.doc',
        mimeType: 'application/msword',
        buffer: Buffer.from('old binary'),
      }),
    ).rejects.toThrow(UnsupportedFormatError)
  })

  it('rejects a file with no extension', async () => {
    await expect(
      extractText({
        filename: 'nodot',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('content'),
      }),
    ).rejects.toThrow(UnsupportedFormatError)
  })

  it("surfaces the filename in the UnsupportedFormatError message", async () => {
    // The error gets shown to the user verbatim — must name the
    // offending file so they know which upload failed.
    try {
      await extractText({
        filename: 'whoops.xls',
        mimeType: 'application/vnd.ms-excel',
        buffer: Buffer.from('x'),
      })
      expect.fail('Expected UnsupportedFormatError')
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedFormatError)
      expect((err as Error).message).toContain('whoops.xls')
    }
  })
})

describe('extractText — .docx via mammoth', () => {
  // Built at test time by the shared Office-file builder; see
  // `_officeFiles.ts`. (A review flagged the prior lack of a .docx
  // success-path test.)

  it('extracts Markdown text from a minimal valid .docx', async () => {
    const buffer = await makeDocx('Hello reference document')
    const result = await extractText({
      filename: 'spec.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer,
    })
    expect(result.text).toContain('Hello reference document')
    expect(result.extractorVersion).toBe('mammoth@2')
  })

  it('leaves out Word bookmark tags, which are not content', async () => {
    const buffer = await makeDocx('Purpose of this document', { bookmark: '_Toc452625173' })
    const result = await extractText({
      filename: 'spec.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer,
    })
    expect(result.text).toContain('Purpose of this document')
    expect(result.text).not.toContain('_Toc')
    expect(result.text).not.toContain('<a')
  })

  it('rejects a .docx with the wrong MIME type as unsupported', async () => {
    await expect(
      extractText({
        filename: 'spec.docx',
        mimeType: 'application/pdf',
        buffer: Buffer.from([0x50, 0x4b]), // ZIP magic, but irrelevant
      }),
    ).rejects.toThrow(UnsupportedFormatError)
  })

  it('routes .docx with octet-stream MIME to the mammoth path (curl-style upload)', async () => {
    // curl defaults to application/octet-stream for file uploads;
    // the extension is the authoritative signal. We pass a buffer
    // that mammoth will reject as malformed — the test verifies the
    // routing (we end up in the mammoth path), not that mammoth
    // accepts garbage as a .docx.
    await expect(
      extractText({
        filename: 'broken.docx',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('not a real docx'),
      }),
    ).rejects.toThrow() // mammoth itself throws on malformed input
  })
})

describe('extractText — .xlsx via read-excel-file', () => {
  const upload = (buffer: Buffer, filename = 'requirements.xlsx', mimeType = XLSX_MIME) =>
    extractText({ filename, mimeType, buffer })

  it('writes each sheet as a heading and a table, in workbook order', async () => {
    const buffer = await makeWorkbook([
      {
        name: 'Requirements',
        rows: [
          ['ID', 'Requirement'],
          ['R1', 'A user can search by title'],
          ['R2', 'A user can save a search'],
          ['R3', 'A user can sign out'],
        ],
      },
      { name: 'Notes', rows: [['Owner: search team']] },
    ])
    const result = await upload(buffer)
    expect(result.text).toBe(
      [
        '## Requirements',
        '',
        '| ID | Requirement |',
        '| --- | --- |',
        '| R1 | A user can search by title |',
        '| R2 | A user can save a search |',
        '| R3 | A user can sign out |',
        '',
        '## Notes',
        '',
        '| Owner: search team |',
        '| --- |',
      ].join('\n'),
    )
    expect(result.extractorVersion).toBe('read-excel-file@9')
  })

  it("writes a formula's saved result, never the formula", async () => {
    const buffer = await makeWorkbook([
      { name: 'Totals', rows: [['Item', 'Count'], ['Open defects', { formula: 'SUM(B5:B9)', result: 12 }]] },
    ])
    const { text } = await upload(buffer)
    expect(text).toContain('| Open defects | 12 |')
    expect(text).not.toContain('SUM')
  })

  it('writes dates as YYYY-MM-DD, adding the time only when it is not midnight', async () => {
    const buffer = await makeWorkbook([
      {
        name: 'Dates',
        rows: [
          ['Due', 'Review', 'Stand-up'],
          [
            { date: new Date(Date.UTC(2026, 2, 1)) },
            { date: new Date(Date.UTC(2026, 2, 1, 14, 30)) },
            // A time with no date sits on Excel's day zero.
            { date: new Date(Date.UTC(1899, 11, 30, 9, 15)) },
          ],
        ],
      },
    ])
    const { text } = await upload(buffer)
    expect(text).toContain('| 2026-03-01 | 2026-03-01 14:30 | 09:15 |')
  })

  it('writes true/false cells as TRUE and FALSE', async () => {
    const buffer = await makeWorkbook([{ name: 'Flags', rows: [['Required', 'Optional'], [true, false]] }])
    expect((await upload(buffer)).text).toContain('| TRUE | FALSE |')
  })

  it('keeps each row on one line: a | is escaped and a line break becomes a space', async () => {
    const buffer = await makeWorkbook([{ name: 'Text', rows: [['Note'], ['a|b\nc']] }])
    const lines = (await upload(buffer)).text.split('\n')
    expect(lines).toContain('| a\\|b c |')
  })

  it('drops empty rows and empty columns at the right edge, and pads short rows', async () => {
    const buffer = await makeWorkbook([
      {
        name: 'Sparse',
        rows: [
          ['ID', 'Text', null, null],
          [null, null, null, null],
          ['R1', null, 'extra', null],
          ['R2'],
        ],
      },
    ])
    expect((await upload(buffer)).text).toBe(
      ['## Sparse', '', '| ID | Text |  |', '| --- | --- | --- |', '| R1 |  | extra |', '| R2 |  |  |'].join('\n'),
    )
  })

  it('leaves out a sheet with no filled cells', async () => {
    const buffer = await makeWorkbook([
      { name: 'Blank', rows: [] },
      { name: 'Filled', rows: [['Only row']] },
    ])
    const { text } = await upload(buffer)
    expect(text).not.toContain('Blank')
    expect(text.startsWith('## Filled')).toBe(true)
  })

  it('refuses a workbook with no filled cells', async () => {
    const buffer = await makeWorkbook([{ name: 'Blank', rows: [[null, '  ']] }])
    await expect(upload(buffer)).rejects.toThrow(EmptyExtractionError)
  })

  it('refuses an empty, broken or mislabeled .xlsx the way it refuses any empty file', async () => {
    const files = [
      Buffer.alloc(0),
      Buffer.from('this is not a workbook at all'),
      // A zip cut off after its first header.
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]),
    ]
    for (const buffer of files) {
      await expect(upload(buffer)).rejects.toThrow(EmptyExtractionError)
    }
  })

  it('reads a workbook whose sheets are locked against edits but that has no password to open it', async () => {
    const buffer = await makeWorkbook([{ name: 'Locked', rows: [['ID'], ['R1']] }], { lockedSheets: true })
    expect((await upload(buffer)).text).toBe(['## Locked', '', '| ID |', '| --- |', '| R1 |'].join('\n'))
  })

  it('refuses a password-protected workbook and says how to fix it', async () => {
    const err = await upload(compoundFileBytes()).catch(e => e)
    expect(err).toBeInstanceOf(EncryptedSpreadsheetError)
    expect(err.code).toBe('encrypted-spreadsheet')
    expect(err.message).toBe(
      '"requirements.xlsx" is password-protected or saved in the older .xls format. ' +
        'Remove the password, or save it as .xlsx, and upload it again.',
    )
  })

  it('reads 10,000 filled rows and refuses 10,001, naming the count and the limit', async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => [`R${i + 1}`])
    const atLimit = await makeWorkbook([{ name: 'Rows', rows: rows(10_000) }])
    expect((await upload(atLimit)).text).toContain('| R10000 |')

    const overLimit = await makeWorkbook([
      { name: 'First', rows: rows(5_000) },
      { name: 'Second', rows: rows(5_001) },
    ])
    const err = await upload(overLimit).catch(e => e)
    expect(err).toBeInstanceOf(SpreadsheetTooLargeError)
    expect(err.code).toBe('spreadsheet-too-large')
    expect(err.message).toBe(
      '"requirements.xlsx" has 10,001 filled rows, which is more than the 10,000-row limit for ' +
        'reference documents. Split the workbook into smaller files and upload them separately.',
    )
  })

  it('refuses a workbook whose contents unpack to more than 50 MB', async () => {
    // Under 1 MB on disk; the padding is valid XML, so without the size
    // check the sheet would be read and saved.
    const buffer = await makeWorkbook([{ name: 'Padded', rows: [['ID']] }], { padding: 51 * 1024 * 1024 })
    expect(buffer.length).toBeLessThan(1024 * 1024)
    const err = await upload(buffer).catch(e => e)
    expect(err).toBeInstanceOf(SpreadsheetTooLargeError)
    expect(err.message).toBe(
      '"requirements.xlsx" is too large to read: its contents unpack to more than 50 MB. ' +
        'Split the workbook into smaller files and upload them separately.',
    )
  })

  it('accepts application/octet-stream as the upload type', async () => {
    const buffer = await makeWorkbook([{ name: 'S', rows: [['ok']] }])
    expect((await upload(buffer, 'spec.xlsx', 'application/octet-stream')).text).toContain('| ok |')
  })

  it('rejects an .xlsx with the wrong upload type as unsupported', async () => {
    const buffer = await makeWorkbook([{ name: 'S', rows: [['ok']] }])
    await expect(upload(buffer, 'spec.xlsx', 'text/plain')).rejects.toThrow(UnsupportedFormatError)
  })

  it('rejects an old .xls file, and the message lists .xlsx among the readable types', async () => {
    const err = await upload(compoundFileBytes(), 'legacy.xls', 'application/vnd.ms-excel').catch(e => e)
    expect(err).toBeInstanceOf(UnsupportedFormatError)
    expect(err.message).toContain('Supported: .txt, .md, .csv, .docx, .xlsx, .pdf, .feature.')
  })
})

describe('extractText — .pdf via unpdf', () => {
  // Fixtures are built at test time via `pdf-lib` rather than committing
  // binary blobs — same pattern as the docx fixtures above. Keeps the
  // repo lean and the inputs auditable from the test code itself.
  // pdf-lib is pulled in as a dev-dep (apps/server/package.json) just
  // for these tests; it is not used at runtime.

  async function makePdf(pages: string[]): Promise<Buffer> {
    const { PDFDocument, StandardFonts } = await import('pdf-lib')
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const text of pages) {
      const page = pdf.addPage([612, 792])
      page.drawText(text, { x: 72, y: 720, size: 12, font })
    }
    return Buffer.from(await pdf.save())
  }

  /** A PDF with a page but no text content — emulates a scanned /
   * image-only PDF for the extraction-empty case. `drawText` is
   * simply never called, so pdfjs's text layer is empty. */
  async function makeBlankPdf(numPages: number): Promise<Buffer> {
    const { PDFDocument } = await import('pdf-lib')
    const pdf = await PDFDocument.create()
    for (let i = 0; i < numPages; i++) {
      pdf.addPage([612, 792])
    }
    return Buffer.from(await pdf.save())
  }

  it('extracts text from a single-page machine-readable PDF', async () => {
    const buffer = await makePdf(['Hello PDF World — reference document content.'])
    const result = await extractText({
      filename: 'help.pdf',
      mimeType: 'application/pdf',
      buffer,
    })
    expect(result.text).toContain('Hello PDF World')
    expect(result.text).toContain('reference document content')
    expect(result.extractorVersion).toBe('unpdf@2.x')
  })

  it('concatenates text across multiple pages', async () => {
    const buffer = await makePdf([
      'Page one — chapter introduction.',
      'Page two — chapter body.',
      'Page three — chapter conclusion.',
    ])
    const result = await extractText({
      filename: 'guide.pdf',
      mimeType: 'application/pdf',
      buffer,
    })
    expect(result.text).toContain('Page one')
    expect(result.text).toContain('Page two')
    expect(result.text).toContain('Page three')
  })

  it('throws EmptyExtractionError on an image-only / no-text-layer PDF', async () => {
    // Pages added with no `drawText` calls — pdfjs's text layer is
    // empty, exactly as it is for a scanned or photographic PDF. The
    // OCR fallback for this case is a deferred follow-up.
    const buffer = await makeBlankPdf(2)
    await expect(
      extractText({
        filename: 'scanned.pdf',
        mimeType: 'application/pdf',
        buffer,
      }),
    ).rejects.toThrow(EmptyExtractionError)
  })

  it('throws PdfTooManyPagesError when the page count exceeds the cap', async () => {
    // Cap is 50. 51-page PDF — enough to trip the guard. Each page is
    // blank since we don't need text to count pages; pdfjs reads
    // `numPages` from the catalog before any text extraction runs.
    const buffer = await makeBlankPdf(51)
    try {
      await extractText({
        filename: 'huge.pdf',
        mimeType: 'application/pdf',
        buffer,
      })
      expect.fail('Expected PdfTooManyPagesError')
    } catch (err) {
      expect(err).toBeInstanceOf(PdfTooManyPagesError)
      expect((err as Error).message).toContain('51')
      expect((err as Error).message).toContain('50')
      expect((err as Error).message).toContain('huge.pdf')
    }
  })

  it('rejects a .pdf with a non-PDF MIME type as unsupported', async () => {
    const buffer = await makePdf(['Body'])
    await expect(
      extractText({
        filename: 'doc.pdf',
        mimeType: 'text/plain',
        buffer,
      }),
    ).rejects.toThrow(UnsupportedFormatError)
  })

  it('routes .pdf with octet-stream MIME to the unpdf path (curl-style upload)', async () => {
    // curl defaults to application/octet-stream; the extension is the
    // authoritative signal, mirroring the docx octet-stream handling.
    const buffer = await makePdf(['Routed via octet-stream'])
    const result = await extractText({
      filename: 'curled.pdf',
      mimeType: 'application/octet-stream',
      buffer,
    })
    expect(result.text).toContain('Routed via octet-stream')
  })

  it('accepts the legacy application/x-pdf MIME', async () => {
    // application/x-pdf is a long-standing pre-IANA variant; some
    // older tools still emit it. Treat identically to application/pdf.
    const buffer = await makePdf(['Legacy MIME path'])
    const result = await extractText({
      filename: 'legacy.pdf',
      mimeType: 'application/x-pdf',
      buffer,
    })
    expect(result.text).toContain('Legacy MIME path')
  })

  it('throws on a malformed / corrupt PDF buffer', async () => {
    // pdfjs surfaces this as an `InvalidPDFException` or similar from
    // `getDocumentProxy` — not one of our user-facing error classes,
    // so the route layer's catch-all 500 path applies. The test
    // verifies that the bytes are at least rejected (not silently
    // accepted as empty content).
    await expect(
      extractText({
        filename: 'corrupt.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 not actually a valid pdf at all'),
      }),
    ).rejects.toThrow()
  })

  it('does not throw EncryptedPdfError on an unencrypted PDF', async () => {
    // Sanity: the password-detection predicate doesn't fire on
    // ordinary unencrypted PDFs. Catches a future regression where
    // the detection becomes over-eager and routes a legit PDF
    // through the encrypted path.
    const buffer = await makePdf(['no encryption here'])
    const result = await extractText({
      filename: 'plain.pdf',
      mimeType: 'application/pdf',
      buffer,
    })
    expect(result.text).toContain('no encryption here')
  })
})

describe('isPdfPasswordError predicate', () => {
  // pdfjs's PasswordException is ESM-internal — not reachable for
  // `instanceof` from this side of the unpdf wrapper. The predicate
  // matches on `name` and on a "password" substring in the message,
  // either of which is enough to route to `EncryptedPdfError`. We
  // exercise that contract directly here because constructing a real
  // encrypted PDF from pure JS in a unit test isn't tractable (pdf-
  // lib doesn't implement encryption, and a hand-crafted byte stream
  // with `/Encrypt` would be brittle across pdfjs versions).

  it('matches a real-shape PasswordException by name', () => {
    const err = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
      code: 1,
    })
    expect(isPdfPasswordError(err)).toBe(true)
  })

  it('matches by "password" substring in the message even if name is generic', () => {
    // Defensive: a future pdfjs version that renames the class but
    // keeps the message wording should still route correctly.
    const err = new Error('Incorrect Password')
    expect(isPdfPasswordError(err)).toBe(true)
  })

  it('matches case-insensitively on the message ("Password" vs "password")', () => {
    const err = new Error('PASSWORD required to decrypt this document')
    expect(isPdfPasswordError(err)).toBe(true)
  })

  it('does not match on an unrelated error', () => {
    const err = new Error('InvalidPDFException: missing xref')
    expect(isPdfPasswordError(err)).toBe(false)
  })

  it('does not match on null / undefined / non-object inputs', () => {
    expect(isPdfPasswordError(null)).toBe(false)
    expect(isPdfPasswordError(undefined)).toBe(false)
    expect(isPdfPasswordError('password' as unknown)).toBe(false)
    expect(isPdfPasswordError(42 as unknown)).toBe(false)
  })

  it('does not match on an object whose name happens to contain other text', () => {
    // The name check is strict equality on 'PasswordException' — a
    // tangentially-named class doesn't fire it. (Message-substring
    // can still match if the message itself contains "password".)
    const err = Object.assign(new Error('something else'), {
      name: 'PasswordFooException',
    })
    expect(isPdfPasswordError(err)).toBe(false)
  })
})

describe('EncryptedPdfError', () => {
  // The construction-side contract — the route layer maps this error
  // to a 400 with `error.code` and `error.message` surfaced verbatim,
  // so the message + code must be stable.
  it('exposes a stable error code and surfaces the filename', () => {
    const err = new EncryptedPdfError('locked-doc.pdf')
    expect(err.code).toBe('encrypted-pdf')
    expect(err.message).toContain('locked-doc.pdf')
    expect(err.message).toMatch(/remove the password/i)
  })
})
