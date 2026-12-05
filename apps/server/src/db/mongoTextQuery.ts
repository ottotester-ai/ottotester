/**
 * Sanitize a free-text query before handing it to Mongo's `$text` operator.
 *
 * Why: `$text` interprets a handful of characters as operators rather than
 * literal text — `-token` is NOT, `"phrase"` is a required exact phrase,
 * `\` is escape. A query built from raw text the system didn't author
 * (Playwright error messages, accessibility-tree snapshots, JSON payloads,
 * agent prose) can trip these operators unintentionally and silently
 * collapse the result set to empty even when relevant documents exist.
 *
 * Concrete recurrence: a healer-side hint lookup containing
 * `class="oxd-text oxd-text--span"` was being parsed by Mongo as requiring
 * the exact phrase `oxd-text oxd-text--span` to be present across the
 * indexed fields of EVERY returned doc. No hint's fields contain that
 * literal string, so the whole result set dropped — even though the
 * unquoted tokens (`No Records Found`, `getByText`, `strict mode
 * violation`) would otherwise have surfaced the right hint.
 *
 * Strategy: whitelist instead of blacklist. Replacing the known landmines
 * one at a time was the historical approach (the previous hyphen-only
 * cleanup that lived inline in the Lexical retrievers); future landmines
 * we haven't named yet would slip through. A whitelist of
 * `[a-zA-Z0-9_ ]` closes them all — including ones not yet documented in
 * Mongo's text-operator surface — while keeping identifier-shaped tokens
 * intact (`getByText`, `oxd_text`, `data-v` becomes `data v`).
 *
 * Pre-pass: strip HTML tags. Real-world queries from Playwright errors
 * frequently embed DOM fragments. The tag bracketing and attribute hashes
 * (`<span data-v-7b563373="" class="...">`) contribute zero retrieval
 * signal and only consume tokenizer cost. Stripping `<[^>]*>` before the
 * whitelist pass removes them in one shot.
 *
 * Post-pass: token length bounds + total token cap. Mongo's tokenizer
 * doesn't reliably filter 1-character noise; UUIDs and base64 chunks past
 * MAX_TOKEN_LENGTH never match any indexed field but inflate query cost
 * and dilute BM25's term-frequency scoring. The total cap bounds query
 * cost regardless of input size.
 *
 * Companion logging happens at the call site (not here) so the helper
 * stays a pure function — easy to test, no log-shape coupling.
 */

const MIN_TOKEN_LENGTH = 2
const MAX_TOKEN_LENGTH = 40
const MAX_TOKEN_COUNT = 100

export interface SanitizeResult {
  /** The sanitized query string ready to hand to `$text: { $search: ... }`. */
  cleaned: string
  /** Whether sanitization actually changed anything. Callers use this to
   * decide whether to log — silent on already-clean queries. */
  changed: boolean
}

export function sanitizeMongoTextQuery(raw: string): SanitizeResult {
  const noTags = raw.replace(/<[^>]*>/g, ' ')
  const ascii = noTags.replace(/[^a-zA-Z0-9_ ]/g, ' ')
  const tokens = ascii
    .trim()
    .split(/\s+/)
    .filter(t => t.length >= MIN_TOKEN_LENGTH && t.length <= MAX_TOKEN_LENGTH)
  const capped = tokens.slice(0, MAX_TOKEN_COUNT)
  const cleaned = capped.join(' ')
  return {
    cleaned,
    changed: cleaned !== raw.trim(),
  }
}
