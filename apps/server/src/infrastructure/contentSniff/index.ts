/**
 * contentSniff — magic-byte content sniffer.
 *
 * Thin wrapper around the `file-type` npm package so the orchestrator
 * (`domain/testDataSets/fileCell.ts`) depends on this module rather than
 * on `file-type` directly. Swapping detectors later (or adding a
 * fallback chain — e.g. text-content heuristics for `.txt`/`.csv`
 * which `file-type` can't reliably detect from headers) is a one-file
 * change here.
 *
 * Layer placement: infrastructure (mechanical primitive a different
 * project would replicate verbatim under a different name).
 *
 * Why magic-byte detection at all. Browsers and curl supply
 * `Content-Type` headers that are easily forged or simply wrong.
 * The security stack gates the MIME allowlist
 * on the magic-byte-detected value, NOT on the browser-supplied
 * value. The browser-supplied value is recorded separately for audit.
 *
 * Plain text limitation. `file-type` deliberately doesn't try to
 * detect `text/plain` / `text/csv` — there's no magic-byte signature
 * for them. When the sniff returns `undefined` we fall back to a
 * conservative "looks textual?" check: a buffer is treated as plain
 * text iff every byte is either printable ASCII (0x20-0x7E), or a
 * common control byte (CR, LF, tab). UTF-8 with BOM (`EF BB BF`) is
 * accepted. CSV is detected this way — it's the same shape as plain
 * text from a magic-byte perspective.
 */
import { fileTypeFromBuffer } from 'file-type'

export interface SniffResult {
  /** Magic-byte-detected MIME type. The authoritative gate input.
   * Always a non-empty string — when `file-type` returns nothing AND
   * the buffer doesn't look textual, this is the explicit
   * `'application/octet-stream'` sentinel, NOT `undefined`. */
  detectedMime: string
  /** Best-known canonical extension for the detected type (no dot,
   * e.g. `'pdf'`). Empty string when `file-type` can't suggest one.
   * Used for cross-checking against the operator-supplied filename
   * extension in the security stack. */
  extension: string
}

/** Sniff the content type of a buffer.
 *
 * Algorithm:
 *   1. Try the `file-type` magic-byte detector.
 *   2. If it returns a hit, return it verbatim.
 *   3. Otherwise, fall back to the plain-text heuristic. If the
 *      buffer looks textual, return `text/plain` (with no extension
 *      suggestion — the operator's filename extension drives the
 *      cross-check).
 *   4. Else return `application/octet-stream` — the explicit
 *      "couldn't detect, treat as opaque binary" sentinel.
 *
 * Pure function — no I/O outside the in-process `file-type` call.
 */
export async function sniffContent(buffer: Buffer): Promise<SniffResult> {
  const hit = await fileTypeFromBuffer(buffer)
  if (hit) {
    return { detectedMime: hit.mime, extension: hit.ext }
  }
  if (looksLikeText(buffer)) {
    return { detectedMime: 'text/plain', extension: '' }
  }
  return { detectedMime: 'application/octet-stream', extension: '' }
}

/** Heuristic for detecting plain-text content (CSV, TXT, JSON, etc.).
 *
 * A byte is "textual" iff it is one of:
 *   - 0x09 (tab), 0x0A (LF), 0x0D (CR)
 *   - 0x20–0x7E (printable ASCII)
 *
 * UTF-8 sequences (high-bit bytes) are NOT accepted under the same
 * predicate — a UTF-8-encoded txt file would fail this check.
 * That's deliberate for v1: the only textual format the security
 * stack accepts at allowlist level is ASCII-shaped CSV / TXT, the
 * common shape for tester-supplied test data. UTF-8 text uploads
 * fall through to `application/octet-stream`, get rejected by the
 * MIME allowlist (unless the operator explicitly extends it via
 * the env var), and surface a clear allowlist error to the user.
 * Accept UTF-8 explicitly when a customer signal asks for it.
 *
 * UTF-8 BOM (`EF BB BF`) at the head is stripped before the byte
 * check so an Excel-saved UTF-8 CSV (the most common cross-platform
 * shape) passes.
 *
 * Empty buffer is NOT textual (there's nothing to look at). */
function looksLikeText(buffer: Buffer): boolean {
  if (buffer.length === 0) return false

  let start = 0
  // Skip UTF-8 BOM if present so a BOM-prefixed CSV doesn't fail
  // the predicate on its three high-bit bytes.
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    start = 3
  }

  if (start === buffer.length) return false

  // Sample at most 8 KB — sufficient signal for plain-text detection,
  // bounded cost on a large CSV.
  const end = Math.min(buffer.length, start + 8 * 1024)
  for (let i = start; i < end; i++) {
    const b = buffer[i]!
    const printable = b >= 0x20 && b <= 0x7e
    const allowedControl = b === 0x09 || b === 0x0a || b === 0x0d
    if (!printable && !allowedControl) return false
  }
  return true
}
