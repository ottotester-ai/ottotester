#!/usr/bin/env node
/**
 * sync-local-env.mjs — merge missing keys from `.env.example` into
 * the local `.env`.
 *
 * `.env.example` is the canonical knob catalog; the local `.env` is
 * operator-owned and tends to drift behind. When new env vars get
 * added to the example (e.g. `HEALER_*`, `ANALYZER_*`,
 * `HINT_SEMANTIC_DEDUP_*` blocks), this script appends the missing
 * keys to `.env` so the operator's local config picks them up — with
 * the preceding comment block carried over verbatim. Real-default
 * values land UNCOMMENTED in `.env` (active config), even when the
 * source line in `.env.example` was a commented default (the example
 * file uses `# KEY=default` as documentation; `.env` uses the same
 * key as live config). Placeholder values land commented with a
 * `# TODO: fill in` marker so they don't go to runtime as-is.
 *
 * Behavior locks:
 *   - Append-only. Never overwrites an existing value in `.env`.
 *     Operator's value always wins.
 *   - Never removes keys that disappear from `.env.example`. Two-way
 *     sync would risk losing operator-only entries.
 *   - New keys are appended at the END of `.env`, grouped by their
 *     `.env.example` section. The section header is emitted only when
 *     it isn't already present in `.env` (header dedup avoids
 *     visually-noisy duplicates across repeated runs). This
 *     intentionally avoids in-place insertion — a simpler shape with
 *     no risk of corrupting existing content.
 *
 * Usage:
 *   pnpm env:sync             # merge missing keys
 *   pnpm env:sync:dry-run     # print what would change, write nothing
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PLACEHOLDER_PATTERNS,
  parseDotEnv,
  parseEnvExampleRecords,
  isPlaceholder,
  collectKeysAndSections,
} from './_lib/envFile.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
// Path resolution: production code reads `.env` + `.env.example` from
// the repo root. Tests redirect both via OTTO_ENV_PATH /
// OTTO_ENV_EXAMPLE_PATH so they can drive the real `main()` against
// tmpdir fixtures without duplicating the orchestration logic.
const ENV_EXAMPLE_PATH =
  process.env.OTTO_ENV_EXAMPLE_PATH || path.join(REPO_ROOT, '.env.example')
const ENV_PATH = process.env.OTTO_ENV_PATH || path.join(REPO_ROOT, '.env')

const TODO_MARKER = '# TODO: fill in'

/**
 * Compute the set of keys present in `.env.example` but missing from
 * `.env`, preserving source order and section attribution.
 *
 * "Missing" means the key name is not in `.env` AT ALL — neither as
 * an active KEY=VALUE line nor as a commented-out `# KEY=VALUE`. The
 * commented-out form is what we emit for documented-but-off-by-default
 * keys; treating it as absent would re-append (and duplicate) the same
 * line on every run. See `collectKeysAndSections` for the parser that
 * surfaces both shapes. Found in review.
 *
 * Returns:
 *   - additions: Array<Record> — records to append
 *   - skippedExistingCount: number — how many keys were in both files
 *     (reported as a count, not a list, per the spec)
 *   - existingSectionTitles: Set<string> — section headers already
 *     present in `.env`; passed to `renderAppendBlock` so we don't
 *     emit duplicate headers when the operator's `.env` already has
 *     the section block.
 */
export function computeAdditions(envExampleText, envText) {
  const records = parseEnvExampleRecords(envExampleText)
  const { keys: existingKeys, sectionTitles: existingSectionTitles } =
    collectKeysAndSections(envText)
  const additions = []
  let skippedExistingCount = 0
  // Track keys we've already queued — `.env.example` shouldn't have
  // duplicates, but guard against double-emitting if it does.
  const queued = new Set()
  for (const rec of records) {
    if (existingKeys.has(rec.key) || queued.has(rec.key)) {
      if (existingKeys.has(rec.key)) skippedExistingCount++
      continue
    }
    additions.push(rec)
    queued.add(rec.key)
  }
  return { additions, skippedExistingCount, existingSectionTitles }
}

/**
 * Render the block to append to `.env`, grouped by section. Sections
 * appear in the order they're first encountered in `additions`. Each
 * section emits:
 *   - a blank line
 *   - the section header — UNLESS the operator's `.env` already has
 *     a header with the same title (passed in via
 *     `existingSectionTitles`). Re-emitting it would duplicate the
 *     visual divider on every run. Found in review.
 *     Skipped for the `null` section (keys before any header in
 *     `.env.example`) since there's no header to emit.
 *   - each addition's preceding comments + the KEY=VALUE line, with
 *     `# TODO: fill in` appended when the value is a placeholder.
 */
export function renderAppendBlock(additions, existingSectionTitles = new Set()) {
  if (additions.length === 0) return ''

  // Group by section while preserving section-first-seen order.
  const sectionOrder = []
  const sectionGroups = new Map()
  for (const rec of additions) {
    const key = rec.section ?? '__no_section__'
    if (!sectionGroups.has(key)) {
      sectionOrder.push(key)
      sectionGroups.set(key, [])
    }
    sectionGroups.get(key).push(rec)
  }

  const out = []
  for (const sectionKey of sectionOrder) {
    const recs = sectionGroups.get(sectionKey)
    out.push('') // blank separator before each section block
    if (
      sectionKey !== '__no_section__' &&
      !existingSectionTitles.has(sectionKey)
    ) {
      // Reconstruct the header in the same style .env.example uses.
      // Length 60 of `─` matches the dominant existing style.
      const title = sectionKey
      const dashes = '─'.repeat(Math.max(2, 70 - title.length - 4))
      out.push(`# ── ${title} ${dashes}`)
    }
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i]
      // Blank line between successive keys within the section, so the
      // appended block reads as cleanly as .env.example itself (where
      // each key + its comment block is visually separated). No blank
      // before the first key — the section header (or the leading
      // blank between sections) already provides the separation.
      if (i > 0) out.push('')
      for (const c of rec.comments) out.push(c)
      const line = renderKeyLine(rec)
      out.push(line)
    }
  }
  // Final newline so the appended block doesn't fuse with whatever
  // sits at the end of `.env` and so the file ends cleanly.
  out.push('')
  return out.join('\n')
}

/**
 * Render a single KEY=VALUE line. Output comment state is driven by
 * the value, NOT by the source's comment state:
 *
 *   - Placeholder value → emit `# KEY=value  # TODO: fill in` so the
 *     env var stays unset until the operator opens `.env` to fill it
 *     in. (A placeholder set as-is would be a wrong value at runtime.)
 *   - Real value → emit `KEY=value` UNCOMMENTED, even when the
 *     `.env.example` source line was `# KEY=default`. The example file
 *     uses commented defaults as documentation ("here's the default,
 *     uncomment to override"); in `.env` the same key as active config
 *     is the cleaner shape — operators edit a value rather than
 *     uncomment-then-edit, and the line is no longer dead clutter that
 *     just mirrors `.env.example`.
 *
 * The previous design preserved comment state verbatim, which produced
 * `.env` files cluttered with commented duplicates of `.env.example`
 * documentation. The active-by-default rule keeps `.env` as live config.
 */
function renderKeyLine(rec) {
  if (isPlaceholder(rec.rawValue.trim())) {
    return `# ${rec.key}=${rec.rawValue}  ${TODO_MARKER}`
  }
  return `${rec.key}=${rec.rawValue}`
}

/**
 * Append `block` to `text`, normalizing the join so we don't emit
 * `\n\n\n` runs even if `text` already ends with one or more blank
 * lines.
 */
export function joinAppend(text, block) {
  if (block === '') return text
  const trimmed = text.replace(/\s*$/, '')
  // The block always begins with a `\n` (the blank separator); pair it
  // with one terminal newline on the existing content.
  return trimmed + '\n' + block.replace(/^\n+/, '\n')
}

function printSummary({ additions, skippedExistingCount, dryRun }) {
  const placeholders = additions.filter((r) =>
    isPlaceholder(r.rawValue.trim()),
  )

  const verb = dryRun ? 'Would add' : 'Added'
  console.log(`${verb} ${additions.length} key(s) to .env.`)
  if (additions.length > 0) {
    for (const rec of additions) console.log(`  + ${rec.key}`)
  }
  console.log(
    `Skipped ${skippedExistingCount} key(s) already present in .env.`,
  )
  if (placeholders.length > 0) {
    const verbP = dryRun ? 'would be marked' : 'marked'
    console.log(
      `${placeholders.length} key(s) ${verbP} with ${TODO_MARKER}:`,
    )
    for (const rec of placeholders) console.log(`  ! ${rec.key}`)
  }
  if (dryRun) {
    console.log('')
    console.log('Dry run — no changes written.')
  }
}

function main() {
  const dryRun = process.argv.includes('--dry-run')

  if (!existsSync(ENV_EXAMPLE_PATH)) {
    console.error(`.env.example not found at ${ENV_EXAMPLE_PATH}.`)
    process.exit(1)
  }
  if (!existsSync(ENV_PATH)) {
    console.error(`.env not found at ${ENV_PATH}.`)
    console.error('Copy .env.example to .env first.')
    process.exit(1)
  }

  const envExampleText = readFileSync(ENV_EXAMPLE_PATH, 'utf8')
  const envText = readFileSync(ENV_PATH, 'utf8')

  const { additions, skippedExistingCount, existingSectionTitles } =
    computeAdditions(envExampleText, envText)

  if (additions.length === 0) {
    console.log('.env is up to date — no missing keys.')
    console.log(`Skipped ${skippedExistingCount} key(s) already present.`)
    return
  }

  const block = renderAppendBlock(additions, existingSectionTitles)
  if (!dryRun) {
    const next = joinAppend(envText, block)
    writeFileSync(ENV_PATH, next)
  }

  printSummary({ additions, skippedExistingCount, dryRun })
}

// Only run main when invoked directly. The tests import the helpers
// above; importing this file for those mustn't trigger the CLI side
// effects.
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()

// Re-export the shared lib's primitives so tests can pin them through
// one import path.
export {
  PLACEHOLDER_PATTERNS,
  parseDotEnv,
  parseEnvExampleRecords,
  isPlaceholder,
  collectKeysAndSections,
}
