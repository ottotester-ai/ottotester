/**
 * Text extraction — `Buffer → string` for the formats the reference-
 * docs upload accepts. This is a horizontal
 * infrastructure primitive: any project that wanted to feed user-
 * uploaded docs into an LLM prompt would have something like this. Per
 * the project's layering rule it lives under `infrastructure/` so the
 * application-layer code (the routes that handle uploads) imports
 * downward, never the other way.
 *
 * Format dispatch:
 *
 *   - `.txt` / `text/plain`, `.md` / `text/markdown`, and `.feature`
 *     (Cucumber / Gherkin scenario files) — passthrough decode
 *     (UTF-8). No special handling; we trust the bytes as-is. `.feature`
 *     files are extremely high-value input to the candidate proposer:
 *     each `Scenario:` block maps almost 1:1 to a
 *     candidate test case, so users with BDD-style specs get directly
 *     usable candidates out the other side. They're plain UTF-8 text;
 *     no parser needed — the LLM proposer is fluent in Gherkin.
 *   - `.csv` — the same passthrough. A spreadsheet's rows saved as text
 *     read fine to the proposer as they are, so no parser either. Excel
 *     and others often start the file with a byte order mark (an
 *     invisible marker), which is removed. Text in an encoding other
 *     than UTF-8 is decoded as UTF-8 anyway, so accented letters in it
 *     can come out wrong; reading other encodings is not handled.
 *
 *   - `.docx` (Word ".docx" — NOT legacy ".doc") — `mammoth.convertToMarkdown`.
 *     Markdown output preserves headings, lists, and tables, which read
 *     better in the planner prompt than mammoth's plain-text output
 *     would. Mammoth's default behavior strips embedded images
 *     (binary, useless to the LLM), comments, track-changes markers,
 *     hidden text, and font metadata — all of which we want gone for
 *     security + token-economy reasons.
 *
 *   - `.pdf` (machine-readable / text-embedded only) — `unpdf`
 *     (a thin ESM wrapper over Mozilla's `pdfjs-dist`). Iterates pages,
 *     concatenates the embedded text layer, returns it as flat UTF-8.
 *     No structural inference (headings, tables) — pdfjs's text layer
 *     loses that information by the time it reaches us, and the LLM
 *     downstream is robust to flat prose. Image-only / scanned PDFs
 *     yield no text on this path and surface as `EmptyExtractionError`;
 *     OCR fallback is a deferred follow-up.
 *     Encrypted / password-protected PDFs surface as `EncryptedPdfError`
 *     (route layer maps to 400 with a "remove the password and re-
 *     upload" message). A `PDF_MAX_PAGES` cap rejects pathological
 *     inputs (1000-page documents) with `PdfTooManyPagesError` rather
 *     than spending real time extracting them.
 *
 *   - `.xlsx` (Excel 2007+ — NOT legacy `.xls` or macro-enabled `.xlsm`)
 *     — `read-excel-file`, through `./spreadsheet.ts`. Each sheet becomes
 *     a `## <sheet name>` heading and a Markdown table, one sheet row per
 *     line. A workbook that unpacks past 50 MB or holds more than 10,000
 *     filled rows surfaces as `SpreadsheetTooLargeError`; a password-
 *     protected one as `EncryptedSpreadsheetError`.
 *
 * NOT in v1:
 *   - OCR fallback for scanned / image-only PDFs (a separate
 *     follow-up; would call into a new `infrastructure/ocr/`
 *     primitive)
 *   - YAML / JSON (structured spec files — different category, deferred)
 *   - Legacy `.doc` (Word 97 binary format; nobody uses this anymore
 *     and the libraries are awful)
 *
 * Output contract:
 *   - `text` — the extracted text. Markdown for .docx and .xlsx, raw
 *     decoded content for .txt / .md / .feature, flat UTF-8 for .pdf.
 *     UTF-8 throughout.
 *   - `extractorVersion` — tag identifying the extractor used. Format
 *     `<lib>@<version>` so a future re-extraction (mammoth bump, etc.)
 *     can compare against what produced the persisted text. The
 *     version segment is intentionally coarse (`mammoth@1.x`,
 *     `unpdf@2.x`) rather than exact (`1.11.0`) — patch bumps don't
 *     change extraction output in practice, and we don't want to
 *     invalidate stored hashes on every dependency refresh.
 *
 * Throws:
 *   - `UnsupportedFormatError` — extension/MIME doesn't match any
 *     supported format. The route layer maps to 400.
 *   - `EmptyExtractionError` — extraction succeeded but produced no
 *     usable text (a .docx that's entirely images, a 0-byte text
 *     file, an image-only PDF). The route layer maps to 400 with a
 *     clear message rather than persisting a useless empty doc.
 *   - `EncryptedPdfError` — PDF is password-protected. The
 *     route layer maps to 400 with a "remove the password" hint.
 *   - `PdfTooManyPagesError` — PDF exceeds the page-count guard.
 *     The route layer maps to 400 with the actual + cap page
 *     counts surfaced.
 *   - `EncryptedSpreadsheetError` / `SpreadsheetTooLargeError` — the
 *     `.xlsx` counterparts of the two PDF errors above, also mapped to
 *     400.
 */
import mammoth from 'mammoth'
import path from 'node:path'
import { extractText as unpdfExtractText, getDocumentProxy } from 'unpdf'
import { Readability, isProbablyReaderable } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { sniffContent } from '@server/infrastructure/contentSniff/index.js'
import {
  readWorkbook,
  SPREADSHEET_MAX_ROWS,
  SPREADSHEET_MAX_UNPACKED_BYTES,
} from '@server/infrastructure/textExtraction/spreadsheet.js'

/** Tagged result. `text` is the extracted content; `extractorVersion`
 * is what produced it, persisted alongside so a future re-extraction
 * knows the comparison baseline. */
export interface ExtractionResult {
  text: string
  extractorVersion: string
}

/** Result of `extractHtml` — adds `title` (the page's `<title>` /
 * Readability-derived heading) on top of the base extraction shape, so
 * the link route can use it as the doc's display label. */
export interface HtmlExtractionResult extends ExtractionResult {
  title: string
}

/** Thrown when the input doesn't match any v1-supported format. Route
 * layer maps this to 400 with a clear filename-aware error. */
export class UnsupportedFormatError extends Error {
  readonly code = 'unsupported-format'
  constructor(filename: string, mimeType: string) {
    super(
      `Unsupported file type for "${filename}" (mime: ${mimeType}). ` +
      `Supported: .txt, .md, .csv, .docx, .xlsx, .pdf, .feature.`,
    )
    this.name = 'UnsupportedFormatError'
  }
}

/** Thrown when extraction produces no usable text (an image-only
 * .docx, a 0-byte text file, a .docx whose only content is embedded
 * images stripped by mammoth, a scanned PDF with no text layer). The
 * route layer maps this to 400 so the user knows their upload didn't
 * yield anything worth keeping. */
export class EmptyExtractionError extends Error {
  readonly code = 'empty-extraction'
  constructor(filename: string) {
    super(
      `No text could be extracted from "${filename}". The file may be ` +
      `empty, contain only images, or be corrupted.`,
    )
    this.name = 'EmptyExtractionError'
  }
}

/** Thrown when a PDF is password-protected. pdfjs surfaces this
 * via a `PasswordException` thrown from `getDocumentProxy`; we detect
 * and rethrow with the user-facing class so the route layer can map to
 * 400 with the right hint. We don't accept passwords through the upload
 * API — the surface is "remove the password locally and re-upload"
 * rather than building a password-entry UX for a v1 capability. */
export class EncryptedPdfError extends Error {
  readonly code = 'encrypted-pdf'
  constructor(filename: string) {
    super(
      `"${filename}" is password-protected. Remove the password (File → ` +
      `Save As without encryption in most PDF readers) and re-upload.`,
    )
    this.name = 'EncryptedPdfError'
  }
}

/** Thrown when a PDF has more pages than `PDF_MAX_PAGES`. A defense
 * against pathological inputs (1000-page documents) that would spend
 * real CPU on extraction and yield text far beyond the per-app 500 KB
 * extracted-text cap anyway. The route layer maps to 400 with both
 * the actual and the cap surfaced so the user knows the limit. */
export class PdfTooManyPagesError extends Error {
  readonly code = 'pdf-too-many-pages'
  constructor(filename: string, pages: number, cap: number) {
    super(
      `"${filename}" has ${pages} pages, which exceeds the ${cap}-page ` +
      `cap for reference documents. Split the document into smaller ` +
      `sections and upload them separately.`,
    )
    this.name = 'PdfTooManyPagesError'
  }
}

/** Shared shape of the two spreadsheet refusals. Each keeps the problem
 * and the fix apart from the filename, so a link (whose filename is
 * synthesized, never the real one) can say "That spreadsheet …" with the
 * same words an upload gets. */
abstract class SpreadsheetRefusal extends Error {
  abstract readonly code: string
  constructor(
    filename: string,
    /** What is wrong, phrased to follow the file's name. */
    readonly problem: string,
    /** What to do about it. */
    readonly fix: string,
  ) {
    super(`"${filename}" ${problem}. ${fix}`)
  }
}

/** Thrown for a password-protected `.xlsx`. Such a file is an Office
 * compound file rather than a zip, the same container a legacy `.xls`
 * uses, so the message covers both. As with PDFs, no password is taken
 * through the upload API. */
export class EncryptedSpreadsheetError extends SpreadsheetRefusal {
  readonly code = 'encrypted-spreadsheet'
  constructor(filename: string) {
    super(
      filename,
      'is password-protected or saved in the older .xls format',
      'Remove the password, or save it as .xlsx, and upload it again.',
    )
    this.name = 'EncryptedSpreadsheetError'
  }
}

/** Thrown when a workbook unpacks past the size limit or holds more
 * filled rows than the row limit. Both limits are defenses against work
 * that can't produce a usable reference document, like the PDF page cap. */
export class SpreadsheetTooLargeError extends SpreadsheetRefusal {
  readonly code = 'spreadsheet-too-large'
  constructor(filename: string, size: { rows: number } | 'unpacks-too-large') {
    super(
      filename,
      size === 'unpacks-too-large'
        ? `is too large to read: its contents unpack to more than ${SPREADSHEET_MAX_UNPACKED_BYTES / (1024 * 1024)} MB`
        : `has ${size.rows.toLocaleString('en-US')} filled rows, which is more than the ` +
          `${SPREADSHEET_MAX_ROWS.toLocaleString('en-US')}-row limit for reference documents`,
      'Split the workbook into smaller files and upload them separately.',
    )
    this.name = 'SpreadsheetTooLargeError'
  }
}

interface ExtractInput {
  /** User-provided filename. Used for extension dispatch + error
   * messages. The route layer is responsible for sanitization
   * (strip path components, control chars, length cap) before this
   * function sees it; we trust whatever string we receive. */
  filename: string
  /** MIME type the upload reported (multipart `Content-Type` of the
   * part, populated by multer). Cross-checked against the extension
   * — a mismatch surfaces as `UnsupportedFormatError`. */
  mimeType: string
  /** File bytes. Caller is responsible for the size cap; we don't
   * re-check here (the cap is enforced upstream at multer's limits). */
  buffer: Buffer
}

/** Plain-text MIME types we accept for `.txt` / `.md` / `.feature`
 * files. Browsers and OSes are inconsistent on these — Chrome sends
 * `text/markdown` for `.md`, Safari sometimes sends `text/plain`,
 * command-line `curl` sends `application/octet-stream` by default,
 * and there's no registered MIME for Gherkin `.feature` files so
 * they almost always arrive as `text/plain` or `application/octet-
 * stream`. We accept all the common shapes plus a blanket
 * `application/octet-stream` fallback since the extension validation
 * is the authoritative signal. */
const PLAINTEXT_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'application/octet-stream',
])

/** MIME types we accept for `.csv`: the plain-text ones, plus the CSV
 * types. `application/vnd.ms-excel` is what browsers on Windows report
 * for a `.csv` file when Excel is installed, because Excel claims the
 * extension. Kept apart from `PLAINTEXT_MIMES` so a `.txt` or `.md`
 * labeled as a spreadsheet is still refused. */
const CSV_MIMES = new Set([
  ...PLAINTEXT_MIMES,
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
])

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** PDF MIME types we accept. `application/pdf` is the IANA-
 * registered canonical value; `application/x-pdf` is a long-standing
 * legacy variant still emitted by some older tools. Both are treated
 * identically. As with `.docx`, we also accept `application/octet-
 * stream` since `curl` and some browsers fall back to it; the
 * extension is the authoritative signal. */
const PDF_MIMES = new Set([
  'application/pdf',
  'application/x-pdf',
  'application/octet-stream',
])

/** Page-count cap for PDF extraction. 50 pages comfortably
 * covers real help guides / training docs while rejecting pathological
 * inputs (1000-page documents) that would spend real CPU and produce
 * text well beyond the per-app 500 KB extracted-text cap anyway.
 * Hardcoded constant rather than env var to match the existing pattern
 * in `routes/applications.ts` (file-size + extracted-text caps are
 * also hardcoded). */
const PDF_MAX_PAGES = 50

/** Main dispatcher. Pure (no IO, no shared state); deterministic for
 * the same input. */
export async function extractText(input: ExtractInput): Promise<ExtractionResult> {
  const ext = path.extname(input.filename).toLowerCase()

  if (ext === '.txt' || ext === '.md' || ext === '.feature') {
    if (!PLAINTEXT_MIMES.has(input.mimeType)) {
      throw new UnsupportedFormatError(input.filename, input.mimeType)
    }
    const text = input.buffer.toString('utf8')
    // Empty / whitespace-only payload is treated as failure — saving
    // an empty reference doc is pointless and clutters the per-app
    // list. The route layer also enforces a non-empty extracted-text
    // length, but checking here keeps the primitive's contract clean.
    if (text.trim().length === 0) {
      throw new EmptyExtractionError(input.filename)
    }
    return { text, extractorVersion: 'passthrough@1' }
  }

  if (ext === '.csv') {
    if (!CSV_MIMES.has(input.mimeType)) {
      throw new UnsupportedFormatError(input.filename, input.mimeType)
    }
    const text = input.buffer.toString('utf8').replace(/^\uFEFF/, '')
    if (text.trim().length === 0) {
      throw new EmptyExtractionError(input.filename)
    }
    return { text, extractorVersion: 'passthrough@1' }
  }

  if (ext === '.docx') {
    if (input.mimeType !== DOCX_MIME && input.mimeType !== 'application/octet-stream') {
      throw new UnsupportedFormatError(input.filename, input.mimeType)
    }
    // `convertToMarkdown` walks the .docx structure and emits
    // Markdown. The `messages` array on the result carries mammoth's
    // warnings (e.g. "image was ignored" for an embedded image) —
    // not surfaced to the user in v1; useful for debugging if a
    // future bug report blames the extraction.
    //
    // ts-expect-error: mammoth@1.12 exports `convertToMarkdown` at
    // runtime but the bundled `index.d.ts` only declares
    // `convertToHtml` / `extractRawText`. When upstream types catch
    // up this directive will fire an "unused @ts-expect-error" and we
    // can delete the cast.
    // @ts-expect-error — runtime export not in mammoth's bundled types
    const result = await mammoth.convertToMarkdown({ buffer: input.buffer }) as {
      value: string
      messages: Array<{ type: string; message: string }>
    }
    // Word bookmarks (table-of-contents targets such as `_Toc452625173`)
    // come out as empty `<a id="…"></a>` tags. They are not content, and
    // left in they garble headings and every passage quoted from them.
    const text = result.value.replace(/<a id="[^"]*"><\/a>/g, '').trim()
    if (text.length === 0) {
      throw new EmptyExtractionError(input.filename)
    }
    return { text, extractorVersion: 'mammoth@2' }
  }

  if (ext === '.pdf') {
    if (!PDF_MIMES.has(input.mimeType)) {
      throw new UnsupportedFormatError(input.filename, input.mimeType)
    }
    // pdfjs is destructive about its input buffer (transfers the
    // underlying ArrayBuffer to a worker thread, leaving the caller's
    // view detached). Copy into a fresh Uint8Array so a caller that
    // reuses the buffer afterwards isn't broken.
    const data = new Uint8Array(input.buffer)
    let proxy
    try {
      proxy = await getDocumentProxy(data)
    } catch (err) {
      // pdfjs throws a `PasswordException` (name + message both
      // mention "password") for encrypted PDFs. Detect defensively on
      // both `name` and `message` since pdfjs ships its exception
      // class behind an internal-build boundary that varies by ESM/
      // CJS / bundler — `instanceof` is unreliable from this side of
      // the unpdf wrapper. The same rationale applies to other
      // structured exceptions pdfjs throws; we only special-case the
      // password one because it's the only condition with a clear
      // user-actionable remediation.
      if (isPdfPasswordError(err)) {
        throw new EncryptedPdfError(input.filename)
      }
      throw err
    }
    if (proxy.numPages > PDF_MAX_PAGES) {
      throw new PdfTooManyPagesError(input.filename, proxy.numPages, PDF_MAX_PAGES)
    }
    const { text } = await unpdfExtractText(proxy, { mergePages: true })
    const trimmed = text.trim()
    if (trimmed.length === 0) {
      // No text layer at all — scanned PDF, image-only PDF, or a
      // .pdf whose only content is form widgets / annotations.
      // OCR fallback for this case is deferred to a later version.
      throw new EmptyExtractionError(input.filename)
    }
    return { text: trimmed, extractorVersion: 'unpdf@2.x' }
  }

  if (ext === '.xlsx') {
    if (input.mimeType !== XLSX_MIME && input.mimeType !== 'application/octet-stream') {
      throw new UnsupportedFormatError(input.filename, input.mimeType)
    }
    const outcome = await readWorkbook(input.buffer)
    if (outcome.kind === 'encrypted') throw new EncryptedSpreadsheetError(input.filename)
    if (outcome.kind === 'unpacks-too-large') throw new SpreadsheetTooLargeError(input.filename, 'unpacks-too-large')
    if (outcome.kind === 'too-many-rows') throw new SpreadsheetTooLargeError(input.filename, { rows: outcome.rows })
    // An empty, broken or mislabeled file gets the same refusal as an
    // empty one of any other type.
    if (outcome.kind === 'unreadable' || outcome.text.trim().length === 0) {
      throw new EmptyExtractionError(input.filename)
    }
    return { text: outcome.text, extractorVersion: 'read-excel-file@9' }
  }

  throw new UnsupportedFormatError(input.filename, input.mimeType)
}

/** DOCX MIME re-exported shape isn't needed, but the synthesized
 * filename/mime the link route feeds back into `extractText` must use
 * exactly the strings the dispatch above accepts. Kept here next to
 * the dispatcher so the two can't drift. */
const SYNTHESIZED_FILE: Record<
  'pdf' | 'docx' | 'xlsx' | 'md' | 'txt' | 'feature' | 'csv',
  { filename: string; mimeType: string }
> = {
  pdf: { filename: 'document.pdf', mimeType: 'application/pdf' },
  docx: { filename: 'document.docx', mimeType: DOCX_MIME },
  xlsx: { filename: 'document.xlsx', mimeType: XLSX_MIME },
  md: { filename: 'document.md', mimeType: 'text/markdown' },
  txt: { filename: 'document.txt', mimeType: 'text/plain' },
  // No registered MIME for Gherkin — the extension is the authoritative
  // signal and `text/plain` is on the plaintext allowlist.
  feature: { filename: 'document.feature', mimeType: 'text/plain' },
  csv: { filename: 'document.csv', mimeType: 'text/csv' },
}

/** How a fetched link's bytes should be read. Either the HTML
 * main-content reader, or the existing file extractor via a synthesized
 * filename + mime, or refused. */
export type ResolvedRemoteType =
  | { kind: 'html' }
  | { kind: 'file'; filename: string; mimeType: string }
  | { kind: 'unsupported' }

/** Resolve what a fetched link actually is, by a fixed precedence: the
 * response `Content-Type` header first, then the URL's file extension,
 * then a magic-byte sniff. This
 * tolerates servers that mislabel — a PDF served as
 * `application/octet-stream`, Markdown as `text/plain`, an HTML page
 * with a generic type. `text/html` (and XHTML) route to the HTML
 * reader; every other supported type routes to `extractText` via a
 * synthesized filename/mime; anything else is refused so no garbage
 * doc is saved. No IO + exported for direct unit testing.
 *
 * Async because a zip file with no telling type or extension is opened
 * by `sniffContent` to read its own list of content types. Word and
 * Excel are both zips, and so are `.xlsm`, `.docm` and `.pptx`; a
 * folder name inside can't tell `.xlsx` from `.xlsm`, the content type
 * can. */
export async function resolveRemoteDocumentType(input: {
  contentType: string
  url: string
  bytes: Buffer
}): Promise<ResolvedRemoteType> {
  // 1. Content-Type header (strip charset/boundary params).
  const ct = input.contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (ct === 'text/html' || ct === 'application/xhtml+xml') return { kind: 'html' }
  if (ct === 'application/pdf' || ct === 'application/x-pdf') {
    return { kind: 'file', ...SYNTHESIZED_FILE.pdf }
  }
  if (ct === DOCX_MIME) return { kind: 'file', ...SYNTHESIZED_FILE.docx }
  if (ct === XLSX_MIME) return { kind: 'file', ...SYNTHESIZED_FILE.xlsx }
  if (ct === 'text/markdown' || ct === 'text/x-markdown') {
    return { kind: 'file', ...SYNTHESIZED_FILE.md }
  }
  if (ct === 'text/csv' || ct === 'application/csv') return { kind: 'file', ...SYNTHESIZED_FILE.csv }
  // `text/plain` is a WEAK signal — servers routinely serve Markdown
  // and `.feature` files as plain text. Rather than short-circuit to
  // `.txt`, fall through so the URL extension can pick the more precise
  // text-family type; if nothing else resolves, we default to `.txt`
  // at the end (all three passthrough to the same UTF-8 extraction, so
  // this only affects the doc's synthesized filename/label, never the
  // saved text). `application/octet-stream` and unknown/empty types
  // fall through the same way.
  const ctIsPlainText = ct === 'text/plain'

  // 2. URL file extension.
  let ext = ''
  try {
    ext = path.extname(new URL(input.url).pathname).toLowerCase()
  } catch {
    ext = ''
  }
  if (ext === '.html' || ext === '.htm') return { kind: 'html' }
  if (ext === '.pdf') return { kind: 'file', ...SYNTHESIZED_FILE.pdf }
  if (ext === '.docx') return { kind: 'file', ...SYNTHESIZED_FILE.docx }
  if (ext === '.xlsx') return { kind: 'file', ...SYNTHESIZED_FILE.xlsx }
  if (ext === '.md' || ext === '.markdown') return { kind: 'file', ...SYNTHESIZED_FILE.md }
  if (ext === '.txt') return { kind: 'file', ...SYNTHESIZED_FILE.txt }
  if (ext === '.feature') return { kind: 'file', ...SYNTHESIZED_FILE.feature }
  if (ext === '.csv') return { kind: 'file', ...SYNTHESIZED_FILE.csv }

  // 3. Magic-byte sniff on the leading bytes.
  const head = input.bytes.subarray(0, 512)
  // PDF: `%PDF`
  if (head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
    return { kind: 'file', ...SYNTHESIZED_FILE.pdf }
  }
  // ZIP local-file-header `PK\x03\x04`: read as Word or Excel only when
  // the zip's own content types say `.docx` or `.xlsx`. Any other zip
  // (`.pptx`, `.xlsm`, `.docm`, a plain archive) is refused here rather
  // than handed to a reader that would fail on it.
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    const { extension } = await sniffContent(input.bytes)
    if (extension === 'docx') return { kind: 'file', ...SYNTHESIZED_FILE.docx }
    if (extension === 'xlsx') return { kind: 'file', ...SYNTHESIZED_FILE.xlsx }
    return { kind: 'unsupported' }
  }
  // HTML: a `<!doctype html>` or `<html` start (skip a UTF-8 BOM +
  // leading whitespace first).
  const sniff = head.toString('utf8').replace(/^﻿/, '').trimStart().toLowerCase()
  if (sniff.startsWith('<!doctype html') || sniff.startsWith('<html')) return { kind: 'html' }

  // A `text/plain` response that didn't resolve to a more precise type
  // by extension or magic byte is saved as plain text (the weak-signal
  // default deferred from the Content-Type step above).
  if (ctIsPlainText) return { kind: 'file', ...SYNTHESIZED_FILE.txt }

  return { kind: 'unsupported' }
}

/** Extract the main textual content of an HTML page. Uses
 * Mozilla Readability (the same main-content algorithm Firefox Reader
 * View uses) over a linkedom-parsed DOM — a light, native-dep-free
 * server DOM. Best-effort by design: the page's article body is kept;
 * site navigation, sidebars, cookie banners, and footers are dropped,
 * giving the proposer clean signal.
 *
 * Readability is built for articles. On a page that isn't one, such as a
 * short help or index page, it picks the biggest block of text, which can
 * be the site's banner. So its text is kept only when its own check,
 * `isProbablyReaderable`, calls the page an article and the article
 * reaches Readability's usual 500 characters. Otherwise the reader takes
 * the page's own area (`pageOwnText`).
 *
 * `url` is passed as the document's base so `<title>` resolution and
 * any relative-URL handling are correct; it's best-effort — linkedom
 * doesn't take a base at parse time, so we set it defensively and use
 * the host as a last-resort label. Throws `EmptyExtractionError` when
 * neither path yields usable text (a truly empty or script-only page).
 */
export function extractHtml(
  html: string,
  opts: { url: string },
): HtmlExtractionResult {
  const { document } = parseHTML(html)
  // Capture the raw <title> BEFORE Readability runs — it mutates the
  // document in place, so this is the reliable pre-mutation read.
  const rawTitle = (document.title ?? '').trim()

  let text = ''
  let title = rawTitle
  try {
    // Asked before Readability runs, for the same reason as the title.
    const readerable = isProbablyReaderable(document as unknown as Document)
    const article = new Readability(document as unknown as Document).parse()
    if (article) {
      const articleText = (article.textContent ?? '').trim()
      if (readerable && articleText.length >= READABILITY_ARTICLE_MIN_CHARS) text = articleText
      if (article.title && article.title.trim()) title = article.title.trim()
    }
  } catch {
    // Readability can throw on pathological markup — fall through to
    // the page's own text below.
  }

  // Not an article: the page's own area. Re-parsed fresh, since
  // Readability mutated the first DOM. The saved tag names the reader
  // that made the text, so a later re-read knows which one it was.
  let extractorVersion = READABILITY_EXTRACTOR
  if (!text) {
    text = pageOwnText(html)
    extractorVersion = PAGE_TEXT_EXTRACTOR
  }

  if (text.trim().length === 0) {
    let host = opts.url
    try {
      host = new URL(opts.url).hostname
    } catch {
      /* keep raw */
    }
    throw new EmptyExtractionError(rawTitle || host || 'link')
  }

  if (!title) {
    try {
      title = new URL(opts.url).hostname
    } catch {
      title = 'Untitled page'
    }
  }
  return { text, title, extractorVersion }
}

/** The `extractorVersion` a web page's saved text carries: Readability's
 * article, or the page's own text from `pageOwnText`. */
export const READABILITY_EXTRACTOR = 'readability@0.x'
export const PAGE_TEXT_EXTRACTOR = 'page-text@1'

/** Readability's own default for the shortest text it calls an article
 * (its `charThreshold`). A shorter "article" from a page that isn't one is
 * usually a banner or a notice. */
const READABILITY_ARTICLE_MIN_CHARS = 500

/** The parts of a page that belong to the site, not the page: its
 * banner, menus and footer. A `header` or `footer` counts only at page
 * level, as the HTML rules give it the banner or footer role; one inside
 * an article or section is that part's own heading or closing line. */
const SITE_PARTS = 'header, footer, nav, [role="banner"], [role="navigation"], [role="contentinfo"]'
const PAGE_LEVEL_ONLY = new Set(['header', 'footer'])
const SECTIONING = 'article, aside, main, nav, section'

/** Elements that start on a line of their own, so text from neighboring
 * blocks and list items doesn't run together. */
const BLOCK_ELEMENTS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav',
  'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul',
])

/** The text of a page that isn't an article, in this order: its main
 * area (`<main>` or `role="main"`); if that is missing or empty, the body
 * without the site's banner, menus and footer; if that is empty too, the
 * whole body, so the reader never saves less than it did before. Every
 * step leaves out scripts, styles and `<noscript>`. An empty string means
 * the page has no text at all, which the caller reports. */
function pageOwnText(html: string): string {
  const { document } = parseHTML(html)
  for (const el of document.querySelectorAll('script, style, noscript')) el.remove()
  const main = document.querySelector('main, [role="main"]')
  const fromMain = main ? blockText(main) : ''
  if (fromMain) return fromMain
  const body = (document.body ?? document.documentElement) as unknown as Element
  const whole = blockText(body)
  for (const el of [...body.querySelectorAll(SITE_PARTS)]) {
    if (PAGE_LEVEL_ONLY.has(el.localName) && el.parentElement?.closest(SECTIONING)) continue
    el.remove()
  }
  return blockText(body) || whole
}

/** An element's text with each block element and list item on its own
 * line, spaces inside a line collapsed, and blank lines dropped. Walks
 * with its own stack rather than by recursion, so a deeply nested page
 * can't run out of call stack. */
function blockText(root: Element): string {
  const LINE = Symbol('line')
  const parts: string[] = []
  const stack: Array<Node | typeof LINE> = [...root.childNodes].reverse()
  while (stack.length > 0) {
    const item = stack.pop()!
    if (item === LINE) { parts.push('\n'); continue }
    if (item.nodeType === 3) { parts.push(item.textContent ?? ''); continue }
    if (item.nodeType !== 1) continue
    const element = item as Element
    if (BLOCK_ELEMENTS.has(element.localName)) {
      parts.push('\n')
      stack.push(LINE)
    }
    // Read once: linkedom builds a new list on every read of childNodes,
    // so reading it per child made a long list take seconds.
    const children = element.childNodes
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i])
  }
  return parts
    .join('')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

/** Defensive password-exception detection. pdfjs's `PasswordException`
 * carries `name === 'PasswordException'` and a message containing
 * "password"; the class itself is ESM-internal to pdfjs and isn't
 * reachable for `instanceof` checks from this side of unpdf. We match
 * on both axes so a future pdfjs rewording or a renamed class still
 * routes to the right user-facing error. Exported only for direct
 * unit testing — production callers go through `extractText`. */
export function isPdfPasswordError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  const message = (err as { message?: unknown }).message
  const nameMatch = typeof name === 'string' && name === 'PasswordException'
  const messageMatch = typeof message === 'string' && /password/i.test(message)
  return nameMatch || messageMatch
}
