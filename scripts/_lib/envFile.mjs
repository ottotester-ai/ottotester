/**
 * envFile.mjs — shared .env / .env.example parsing primitives.
 *
 * Used by sync-local-env.mjs (`pnpm env:sync`), which merges
 * .env.example into the local .env. It once had a second user, a
 * generator for the hosted servers' settings; that was removed, and
 * those settings are now kept in step with .env.example by hand.
 */

/**
 * Patterns that mark a value as "placeholder, not real default."
 * sync-local-env appends them with a `# TODO: fill in` marker so the
 * operator notices they need configuration.
 */
export const PLACEHOLDER_PATTERNS = [
  /^sk-[a-z0-9-]/i,
  /^replace-with-/i,
  /^<.*>$/,
  /your-api-key/i,
]

/**
 * Parse a `.env` file (an operator-edited file with KEY=VALUE lines
 * and `#` comments). Returns Map<key, value>.
 *
 * - Strips wrapping `"..."` / `'...'` from values.
 * - Strips trailing ` #comment` from unquoted values; quoted values
 *   can legally contain `#`.
 * - Skips blank lines and `#`-prefixed lines (treats them as full
 *   comments, never as commented-out keys).
 */
export function parseDotEnv(text) {
  const out = new Map()
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim()
    if (stripped === '' || stripped.startsWith('#')) continue
    const m = stripped.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (!m) continue
    let val = m[2]
    if (!val.startsWith('"') && !val.startsWith("'")) {
      const hashIdx = val.indexOf(' #')
      if (hashIdx !== -1) val = val.slice(0, hashIdx).trim()
    }
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    out.set(m[1], val)
  }
  return out
}

/**
 * Section header detector for `.env.example`. Matches the
 * `# ── Section Name ──────────────` style headers that group the
 * example file into logical blocks (auditor, RAG, pricing, etc.).
 *
 * The exact glyph used is the box-drawing horizontal `─` (U+2500); we
 * match a run of two or more so an accidental three-dash `# ---`
 * comment doesn't get misread as a section divider.
 */
const SECTION_HEADER_PATTERN = /^#\s*─{2,}\s*(.+?)\s*─{2,}\s*$/

/**
 * Parse `.env.example` and return a list of key records, each with:
 *   - key:         the env var name
 *   - rawValue:    the value as written (no quote stripping, no
 *                  placeholder collapse — sync-local-env appends it
 *                  verbatim)
 *   - commented:   true if the line was `# KEY=VALUE` rather than
 *                  `KEY=VALUE`
 *   - comments:    string[] of contiguous comment lines preceding the
 *                  key (NOT including any intervening blank line). The
 *                  preceding section header, if any, is stripped out
 *                  of `comments` and surfaced separately as `section`.
 *   - section:     the section-header text (e.g. "Auth (Better Auth)")
 *                  the key falls under, or `null` if no header
 *                  precedes it. Section attribution is sticky — once a
 *                  section header is seen, every subsequent key
 *                  belongs to it until the next header.
 *
 * The parser keeps preceding comments + section info because the
 * downstream merge (sync-local-env) appends them verbatim above each
 * newly-added key — so an operator who runs `env:sync` sees the same
 * context they'd see if they were copy-pasting from .env.example by
 * hand.
 *
 * Returned in source order. Duplicate keys are kept (last wins on key
 * lookup but order is preserved — the .env.example file should not
 * have duplicates anyway).
 */
export function parseEnvExampleRecords(text) {
  const lines = text.split(/\r?\n/)
  const records = []
  let pendingComments = []
  let currentSection = null

  for (const line of lines) {
    const trimmed = line.trimEnd()

    // Blank line — flush pending comments (they're "above the blank,"
    // not associated with whatever key comes next).
    if (trimmed.trim() === '') {
      pendingComments = []
      continue
    }

    // Section header — note it and DON'T add to pendingComments; the
    // header is structural, not per-key context.
    const sectionMatch = trimmed.match(SECTION_HEADER_PATTERN)
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim()
      pendingComments = []
      continue
    }

    // KEY=VALUE (uncommented).
    const uncommented = trimmed.match(/^([A-Z_][A-Z0-9_]*)\s*=(.*)$/)
    if (uncommented) {
      records.push({
        key: uncommented[1],
        rawValue: uncommented[2],
        commented: false,
        comments: pendingComments,
        section: currentSection,
      })
      pendingComments = []
      continue
    }

    // # KEY=VALUE (commented-out — still documented, just not active).
    const commented = trimmed.match(/^#\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/)
    if (commented) {
      records.push({
        key: commented[1],
        rawValue: commented[2],
        commented: true,
        comments: pendingComments,
        section: currentSection,
      })
      pendingComments = []
      continue
    }

    // Plain comment line — accumulate.
    if (trimmed.startsWith('#')) {
      pendingComments.push(trimmed)
      continue
    }

    // Unrecognized — treat as a blank-equivalent break.
    pendingComments = []
  }

  return records
}

/**
 * True when `value` matches any of `PLACEHOLDER_PATTERNS` — i.e. the
 * value in `.env.example` is a documented placeholder, not a real
 * default the operator can leave alone.
 */
export function isPlaceholder(value) {
  if (typeof value !== 'string') return false
  return PLACEHOLDER_PATTERNS.some((p) => p.test(value))
}

/**
 * Scan an operator-edited `.env` (or any KEY=VALUE file with section
 * headers) for two things sync-local-env needs that `parseDotEnv`
 * deliberately doesn't surface:
 *
 *   - `keys`:           Set<string> of every key name that appears,
 *                       INCLUDING `# KEY=VALUE` commented-out lines.
 *                       `parseDotEnv` skips comments entirely (right
 *                       for value-resolution; wrong for idempotency).
 *                       Without this, a commented-out key we appended
 *                       on run #1 would be re-appended on run #2 and
 *                       duplicated forever. Found in review.
 *   - `sectionTitles`:  Set<string> of every `# ── Section Title ──`
 *                       header already present. Used by the appender
 *                       to skip emitting a duplicate header when the
 *                       operator's `.env` already has it.
 *
 * Returns trimmed section titles to match `parseEnvExampleRecords`.
 */
export function collectKeysAndSections(text) {
  const keys = new Set()
  const sectionTitles = new Set()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue

    const sectionMatch = trimmed.match(SECTION_HEADER_PATTERN)
    if (sectionMatch) {
      sectionTitles.add(sectionMatch[1].trim())
      continue
    }

    // Match KEY=VALUE whether commented-out or not. The leading `#`
    // (with optional whitespace) is the only part that distinguishes
    // "operator has not opted in yet" from "operator has set a value"
    // — for the purpose of "do we need to append this key again?",
    // both count as present.
    const m = trimmed.match(/^#?\s*([A-Z_][A-Z0-9_]*)\s*=/)
    if (m) keys.add(m[1])
  }
  return { keys, sectionTitles }
}
