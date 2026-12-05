/**
 * Vocabulary scan-gate for the Test Data UI.
 *
 * The convergence onto one canonical Test Data Set retired a pile of
 * internal vocabulary (pool, iteration, the raw `$CONSUMED` cell, the
 * "binding"/"matrix" framing). The operator-facing surfaces were
 * rewritten in plain language — "Test Data Set", "Status: Ready/Used",
 * "use / stop using" — but an LLM-heavy codebase signals conventions to
 * future contributors through CODE, so a single leaked dev word in a
 * label invites the next slice to add more. This gate is the structural
 * backstop: it fails CI if a banned token reappears in a user-facing
 * string on the unified Test Data screens.
 *
 * What it scans: only USER-FACING fragments — JSX text children, the
 * common user-facing attributes (title / aria-label / placeholder /
 * label), and toast/confirm titles+descriptions. Code identifiers
 * (`DataBinding`, `binding.consumption`, `dataBindingsAPI`) live in
 * expressions/attributes the extractor ignores, so they don't trip it.
 *
 * Taught-inline technical terms are exempt: a token wrapped in backticks
 * or a <code> span (e.g. the CSV's literal `$CONSUMED` column, explained
 * where it appears) is allowed per the project's plain-language rule.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const pagesDir = resolve(here, '..')

// The unified Test Data operator surfaces. New Test Data screens get
// added here so the gate keeps pace with the feature.
const FILES = [
  'TestDataSetEditor.tsx',
  'TestDataSetsCatalog.tsx',
  'TestDataFormSchemaDialog.tsx',
  'TestDataBoundTestsPanel.tsx',
  'TestDataBindingDetail.tsx',
  'TestDataBindingPending.tsx',
  'Tests/components/TestDataBanner.tsx',
]

// Banned tokens (case-insensitive). Word-bounded so plurals are caught
// but unrelated longer words are not. `binding` is banned as a rendered
// NOUN — the customer-facing framing is "use / stop using a Set", never
// "binding"; code identifiers keep `DataBinding` and are not scanned.
const BANNED: Array<{ label: string; re: RegExp }> = [
  { label: 'binding (rendered noun)', re: /\bbindings?\b/i },
  { label: 'matrix', re: /\bmatrix\b/i },
  { label: 'raw $CONSUMED', re: /\$CONSUMED/ },
  { label: 'dispatcher', re: /\bdispatchers?\b/i },
  { label: 'fan out', re: /\bfan[\s-]?out\b/i },
]

/** Strip comments — contributor-facing, not scanned. */
function stripComments(src: string): string {
  return src
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, ' ') // {/* jsx comment */}
    .replace(/\/\*[\s\S]*?\*\//g, ' ') //            /* block */
    .replace(/^\s*\/\/.*$/gm, ' ') //                // line
}

/** Strip the JSX inline-code ELEMENT used for taught technical terms
 * (`<code>$CONSUMED</code>`) from the whole source. Backtick handling is
 * per-fragment (see `cleanFragment`) — stripping all backticks globally
 * here would also remove template-literal user-facing strings (toast /
 * confirm / aria-label copy is often authored with backticks), which the
 * gate must still scan. */
function stripCodeElements(s: string): string {
  return s.replace(/<code>[\s\S]*?<\/code>/g, ' ')
}

/** Clean one extracted fragment for scanning: drop `${…}` template
 * interpolations (the code half of a template literal) and inline
 * `` `code` `` spans (a taught technical term sitting inside prose, e.g.
 * "Use `readData`…"). What remains is the human-readable copy — the prose
 * around an inline-code span is still scanned, rather than the whole
 * fragment being discarded. */
function cleanFragment(s: string): string {
  return s.replace(/\$\{[^}]*\}/g, ' ').replace(/`[^`]*`/g, ' ').trim()
}

/** A fragment is "prose" — safe to scan — only if it contains none of
 * the strong code signals (`= { } [ ] < >`). TSX is dense with generics,
 * JSX expressions, and assignments whose `>…<` spans the naive extractor
 * would otherwise capture; this filter keeps real labels and tooltips
 * while dropping code. `$` IS allowed so a raw `$CONSUMED` left in prose
 * is still caught. Misses (a prose string that happens to contain `=`/`;`)
 * are acceptable — the gate is a backstop, not a parser; false positives
 * on code are not. */
const PROSE = /^[\sA-Za-z0-9,.'’"!?:;%·…—–()/$&-]+$/

/** Pull the user-facing fragments out of a source file: JSX text nodes,
 * plus user-facing attributes / toast / confirm copy authored as quoted
 * OR backtick (template-literal) strings. */
function userFacingFragments(src: string): string[] {
  const out: string[] = []
  // JSX text children: between `>` and `<`, with no tag/brace inside.
  for (const m of src.matchAll(/>([^<>{}]+)</g)) out.push(m[1])
  // User-facing string attributes + toast/confirm copy — quoted (' ")
  // and backtick (template-literal) delimiters both captured.
  for (const m of src.matchAll(/(?:title|aria-label|placeholder|label|confirmLabel|description)\s*[:=]\s*[`"']([^`"']*)[`"']/g)) {
    out.push(m[1])
  }
  return out
    .map(cleanFragment)
    .filter((s) => s.length > 0 && /[a-zA-Z]/.test(s) && PROSE.test(s))
}

describe('Test Data UI vocabulary scan-gate', () => {
  for (const rel of FILES) {
    it(`${rel} has no banned vocabulary in user-facing strings`, () => {
      // Strip contributor-facing comments AND the taught-term <code>
      // element from the whole source BEFORE extracting fragments —
      // otherwise the JSX-text extractor would split a
      // `<code>$CONSUMED</code>` into a bare `$CONSUMED` text node.
      const src = stripCodeElements(stripComments(readFileSync(resolve(pagesDir, rel), 'utf8')))
      const fragments = userFacingFragments(src)
      const violations: string[] = []
      for (const frag of fragments) {
        for (const { label, re } of BANNED) {
          if (re.test(frag)) violations.push(`[${label}] → "${frag}"`)
        }
      }
      expect(violations, `Banned vocabulary in ${rel}:\n${violations.join('\n')}`).toEqual([])
    })
  }
})
