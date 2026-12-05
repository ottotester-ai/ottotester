/**
 * Script provenance header — a two-line banner prepended to every generated
 * Playwright test file so the linter/healer can map a file-on-disk back to
 * its canonical TestScript record without relying on brittle source parsing.
 *
 * Format (current — vendor-neutral):
 *
 *   // testCaseId=<uuid>
 *   // DO NOT EDIT ABOVE THIS LINE — auto-managed test provenance for heal/lint persistence.
 *
 *   <rest of the test file>
 *
 * Legacy format (still parsed for back-compat with on-disk files from
 * older generator runs):
 *
 *   // asta-gen: testCaseId=<uuid>
 *   // DO NOT EDIT ABOVE THIS LINE — asta-gen writes provenance here for heal/lint persistence.
 *
 * Files in the legacy format keep parsing correctly via
 * `extractTestCaseIdFromHeader`'s fallback; the first time `ensureProvenanceHeader`
 * runs on a legacy file (e.g. after a healer save) it rewrites the header
 * to the current format. No migration script needed — files convert
 * organically as they're edited.
 *
 * Primary matching path for write-back flows (linter persist, replay
 * backfill) uses `extractTestCaseIdFromHeader`. When the header is missing
 * or corrupt (e.g. a human edit stripped it), callers fall back to
 * name-based regex matching — strictly a safety net, not the default path.
 *
 * The header does NOT affect Playwright execution (comments are ignored)
 * or the TestScript hash index (hash is computed from name + steps +
 * expected, not from scriptCode).
 *
 * Lives under `domain/testScripts/` (not `application/scriptProcessing/`)
 * because it's a script-persistence concern: the header glues a file on
 * disk to its TestScript record. The other helpers in `scriptProcessing/`
 * are script-quality concerns (linter, validation, step-structure) —
 * those stay where they are.
 */

/** Current (vendor-neutral) prefix — what new headers are written with. */
export const PROVENANCE_PREFIX = '// testCaseId='

/** Current guard-line. Generic phrasing — no vendor name. */
export const PROVENANCE_GUARD_LINE =
  '// DO NOT EDIT ABOVE THIS LINE — auto-managed test provenance for heal/lint persistence.'

/** Legacy prefix from older generator runs — parsed for back-compat
 * only; never written. Any file still carrying this header gets
 * rewritten to `PROVENANCE_PREFIX` the next time
 * `ensureProvenanceHeader` runs on it. */
export const LEGACY_PROVENANCE_PREFIX = '// asta-gen: testCaseId='

/**
 * Prepend the provenance header (or replace an existing one) so the file
 * carries `testCaseId`. Idempotent: running this twice on the same
 * (code, testCaseId) pair yields identical output. Replaces a legacy
 * header (`LEGACY_PROVENANCE_PREFIX`) with the current format on first
 * touch.
 */
export function ensureProvenanceHeader(scriptCode: string, testCaseId: string): string {
  if (!testCaseId) return scriptCode // defensive; should not happen in practice
  const header = `${PROVENANCE_PREFIX}${testCaseId}\n${PROVENANCE_GUARD_LINE}\n\n`
  // An existing header, current or legacy, is replaced rather than having
  // a second one stacked on top of it.
  return header + withoutProvenanceHeader(scriptCode)
}

/**
 * A script's code without its provenance header: the two header lines,
 * current or legacy, and one blank line after them if there is one. Code
 * with no complete header comes back as it is. What `ensureProvenanceHeader`
 * replaces.
 */
export function withoutProvenanceHeader(scriptCode: string): string {
  if (!scriptCode.startsWith(PROVENANCE_PREFIX) && !scriptCode.startsWith(LEGACY_PROVENANCE_PREFIX)) return scriptCode
  const firstNewline = scriptCode.indexOf('\n')
  const secondNewline = firstNewline >= 0 ? scriptCode.indexOf('\n', firstNewline + 1) : -1
  if (secondNewline < 0) return scriptCode
  const rest = scriptCode.slice(secondNewline + 1)
  return rest.startsWith('\n') ? rest.slice(1) : rest
}

/**
 * Parse the first line of a script for its provenance testCaseId.
 * Accepts both the current and legacy header prefixes. Returns null
 * when the header is missing or malformed.
 */
export function extractTestCaseIdFromHeader(scriptCode: string): string | null {
  const firstNewline = scriptCode.indexOf('\n')
  const firstLine = firstNewline >= 0 ? scriptCode.slice(0, firstNewline) : scriptCode
  for (const prefix of [PROVENANCE_PREFIX, LEGACY_PROVENANCE_PREFIX]) {
    if (firstLine.startsWith(prefix)) {
      const id = firstLine.slice(prefix.length).trim()
      return id.length > 0 ? id : null
    }
  }
  return null
}

/**
 * Point a script at another test: the one it was copied onto, on another
 * variant of the same app. Sets the first-line test id and every
 * `readData('<id>')` call to the new test's id.
 *
 * Both matter at run time. The first line is how a heal or lint finds the
 * test a file belongs to, and `readData` is how the script asks for its
 * Test Data, looked up by test id. A copy that kept the source test's id
 * in either place would heal the wrong test, or read the source variant's
 * data. Only string-literal ids are rewritten, which is the one form the
 * generator writes; the quote style is kept.
 */
export function retargetScript(scriptCode: string, testCaseId: string): string {
  const withData = scriptCode.replace(
    /\breadData\(\s*(['"`])([^'"`\n]*)\1\s*\)/g,
    (_match, quote: string) => `readData(${quote}${testCaseId}${quote})`,
  )
  return ensureProvenanceHeader(withData, testCaseId)
}
