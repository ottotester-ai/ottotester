/**
 * Attachment content router. Provider-neutral: takes the
 * adapter's `ExternalAttachment`s and classifies each by FORMAT — not by
 * extraction success — into labeled text, an image part, or a categorized
 * skip. A separate module (not inline in the proposer transport) so a
 * future email / GitHub / ADO attachment source reuses the same
 * classification.
 *
 * Routing:
 *   - text document (`application/pdf`, `.docx`, `.xlsx`, `text/*`) → `extractText`
 *     → labeled text; empty / encrypted / too-many-pages / unsupported
 *     extraction → skip `no-extractable-text` (a PDF is not an image — a
 *     scanned/image-only PDF skips here, it is NOT sent as an image).
 *   - image (`image/png|jpeg|webp|gif`) → an image part, but only when the
 *     resolved proposer model reads images; else skip `no-image-capability`.
 *   - anything else (`.zip`, `.pptx`, octet-stream, …) → `unsupported-format`.
 *
 * Bounded: a per-issue count cap and a downloaded-byte cap; overflow →
 * `cap-count` / `cap-bytes`. A download failure → `download-failed`. Order
 * is preserved (the adapter's order), so caps are deterministic.
 *
 * Skips are DATA here; the caller decides how to surface them. Slice 2
 * logs them server-side; Slice 2b persists + shows them.
 */
import { extractText } from '@server/infrastructure/textExtraction/index.js'
import type { ExternalAttachment } from '@server/infrastructure/issueTracking/inbound.js'

export type AttachmentSkipReason =
  | 'no-image-capability'
  | 'unsupported-format'
  | 'no-extractable-text'
  | 'download-failed'
  | 'cap-count'
  | 'cap-bytes'

export interface RoutedTextAttachment {
  filename: string
  text: string
}
export interface RoutedImageAttachment {
  filename: string
  image: Uint8Array
  mediaType: string
}
export interface RoutedSkip {
  filename: string
  reason: AttachmentSkipReason
}

export interface RouteAttachmentsResult {
  textSections: RoutedTextAttachment[]
  images: RoutedImageAttachment[]
  skips: RoutedSkip[]
}

export interface RouteOpts {
  /** Whether the resolved proposer model accepts image input. */
  imageInputSupported: boolean
  maxCount: number
  maxBytes: number
}

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
// Only formats `extractText` actually handles — legacy `.doc`
// (application/msword) is deliberately absent: extractText rejects it, so
// routing it as text would only waste a download before skipping.
const TEXT_DOC_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const TEXT_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'txt', 'md', 'csv'])
/** File types a tracker may report for a .csv attachment besides
 * text/csv. application/vnd.ms-excel is what Windows reports when Excel
 * claims the extension; it also means a real .xls workbook, so it counts
 * as text only for a .csv name. */
const CSV_MIME_TYPES = new Set(['application/csv', 'application/vnd.ms-excel'])

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : ''
}

/** Classify by MIME, falling back to the filename extension when the MIME
 * is generic/absent — Jira reports `application/octet-stream` for some
 * attachments, so a real PDF/PNG would otherwise misclassify as `other`. */
function classify(filename: string, mimeType: string): 'text' | 'image' | 'other' {
  const m = (mimeType || '').toLowerCase()
  if (IMAGE_MIME_TYPES.has(m)) return 'image'
  if (m.startsWith('text/') || TEXT_DOC_MIME_TYPES.has(m)) return 'text'
  if (CSV_MIME_TYPES.has(m) && extensionOf(filename) === 'csv') return 'text'
  if (m === '' || m === 'application/octet-stream') {
    const ext = extensionOf(filename)
    if (IMAGE_EXTENSIONS.has(ext)) return 'image'
    if (TEXT_EXTENSIONS.has(ext)) return 'text'
  }
  return 'other'
}

/** The image media type to hand the model — the reported MIME when it's a
 * real image type, else derived from the extension (a generic
 * `octet-stream` isn't a usable image media type). */
function imageMediaType(filename: string, mimeType: string): string {
  const m = (mimeType || '').toLowerCase()
  if (IMAGE_MIME_TYPES.has(m)) return m
  const ext = extensionOf(filename)
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  return 'image/png'
}

const DEFAULT_MAX_COUNT = 10
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024 // 20 MB downloaded per issue

function envInt(name: string, def: number): number {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : def
}

/** Read the per-issue attachment caps from env, with defaults. */
export function resolveAttachmentCaps(): { maxCount: number; maxBytes: number } {
  return {
    maxCount: envInt('MAX_ISSUE_ATTACHMENTS', DEFAULT_MAX_COUNT),
    maxBytes: envInt('MAX_ISSUE_ATTACHMENT_BYTES', DEFAULT_MAX_BYTES),
  }
}

/** Route an issue's attachments into text sections + image parts + skips.
 * Never throws — a single attachment's failure becomes a skip, so one bad
 * file can't fail the whole import. */
export async function routeAttachments(
  attachments: readonly ExternalAttachment[],
  opts: RouteOpts,
): Promise<RouteAttachmentsResult> {
  const textSections: RoutedTextAttachment[] = []
  const images: RoutedImageAttachment[] = []
  const skips: RoutedSkip[] = []
  let usedBytes = 0

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]
    if (i >= opts.maxCount) {
      skips.push({ filename: att.filename, reason: 'cap-count' })
      continue
    }
    const kind = classify(att.filename, att.mimeType)
    if (kind === 'other') {
      skips.push({ filename: att.filename, reason: 'unsupported-format' })
      continue
    }
    if (kind === 'image' && !opts.imageInputSupported) {
      skips.push({ filename: att.filename, reason: 'no-image-capability' })
      continue
    }

    // Byte budget. Once exhausted, skip the rest WITHOUT downloading (a
    // prior over-budget download marks the budget spent, so `remaining`
    // never goes usefully negative and no further bytes are fetched).
    const remaining = opts.maxBytes - usedBytes
    if (remaining <= 0) {
      skips.push({ filename: att.filename, reason: 'cap-bytes' })
      continue
    }
    // Pre-check on the declared size — avoids downloading an over-budget
    // file at all when the metadata already tells us.
    if (att.sizeBytes !== undefined && att.sizeBytes > remaining) {
      skips.push({ filename: att.filename, reason: 'cap-bytes' })
      continue
    }

    let bytes: Uint8Array
    try {
      bytes = await att.loadBytes()
    } catch {
      skips.push({ filename: att.filename, reason: 'download-failed' })
      continue
    }

    // Post-download cap (declared size may have been absent or wrong). Mark
    // the budget spent so subsequent attachments skip without downloading.
    if (bytes.length > remaining) {
      usedBytes = opts.maxBytes
      skips.push({ filename: att.filename, reason: 'cap-bytes' })
      continue
    }
    usedBytes += bytes.length

    if (kind === 'image') {
      images.push({ filename: att.filename, image: bytes, mediaType: imageMediaType(att.filename, att.mimeType) })
      continue
    }

    // text document → extract
    try {
      const { text } = await extractText({
        filename: att.filename,
        mimeType: att.mimeType,
        buffer: Buffer.from(bytes),
      })
      if (text && text.trim().length > 0) {
        textSections.push({ filename: att.filename, text })
      } else {
        skips.push({ filename: att.filename, reason: 'no-extractable-text' })
      }
    } catch {
      // extractText throws typed errors for empty / encrypted / too-many-
      // pages / unsupported input — all mean "no usable text" here — and an
      // unexpected extractor error must not crash the import either.
      skips.push({ filename: att.filename, reason: 'no-extractable-text' })
    }
  }

  return { textSections, images, skips }
}

/** Assemble the router's output into the proposer's inputs: text sections
 * appended (labeled), image parts collected, and a labeled screenshot list
 * in the SAME order as the image parts so the model can tie an image to its
 * filename. */
export function assembleAttachmentPrompt(result: RouteAttachmentsResult): {
  appendedText: string
  userImageAttachments: Array<{ image: Uint8Array; mediaType?: string }>
} {
  const parts: string[] = []
  for (const t of result.textSections) {
    parts.push(`\n\n## Attachment: ${t.filename}\n\n${t.text}`)
  }
  if (result.images.length > 0) {
    const labels = result.images.map((im, i) => `${i + 1}. ${im.filename}`).join('\n')
    parts.push(`\n\n## Attached screenshots (in order)\n\n${labels}`)
  }
  return {
    appendedText: parts.join(''),
    userImageAttachments: result.images.map((im) => ({ image: im.image, mediaType: im.mediaType })),
  }
}

/** Group skips by reason into a short "2 no-image-capability, 1 cap-bytes"
 * summary — the server log (Slice 2) and the operator note (Slice 2b) both
 * use it. */
export function summarizeSkips(skips: readonly RoutedSkip[]): string {
  const counts = new Map<AttachmentSkipReason, number>()
  for (const s of skips) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1)
  return [...counts.entries()].map(([reason, n]) => `${n} ${reason}`).join(', ')
}
