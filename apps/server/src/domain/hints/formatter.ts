/**
 * Hint formatter — one-line string representation for activity log output.
 *
 * The hints system has three slightly different hint shapes in the wild:
 *   - `IHint` (persisted Mongoose shape from db/models/Hint.ts)
 *   - `Hint` (in-memory analyzer shape from hints/types.ts)
 *   - `GeneratorLearning` (from the generator's done tool output)
 *
 * This formatter accepts any of them via duck typing and produces a single
 * readable line suitable for the activity log. Used by the generator's
 * activity-log output and any future hint-display call site, so the
 * output shape is consistent across every place we surface hint content.
 */

/** Accepts any hint-ish object with the common fields we care about. */
export interface HintLike {
  category?: string
  // Main descriptive field — different shapes use different names:
  text?: string           // hints/types.ts Hint.text
  pattern?: string        // db/models/Hint.ts IHint.pattern
  description?: string    // GeneratorLearning.description
  antipattern?: string
  element?: string
  selector?: string
  hitCount?: number
}

const MAX_MAIN_LEN = 140
const MAX_ANTI_LEN = 80

/**
 * Format a hint as a single line for the activity log.
 *
 * Output shape examples:
 *   [selector] <Search link> → getByTestId('header').getByRole('link',...) — resolve strict mode violation
 *   [timing] Wait for network idle before clicking Submit (avoid: premature action)
 *   [syntax] browser_run_code_unsafe takes a function of the page, not bare statements ×3
 */
export function formatHintForLog(hint: HintLike): string {
  const cat = hint.category || 'hint'
  const parts: string[] = [`[${cat}]`]

  if (hint.element) {
    parts.push(`<${hint.element}>`)
  }

  if (hint.selector) {
    parts.push(`→ ${truncate(hint.selector, 80)}`)
  }

  const main = hint.pattern || hint.description || hint.text || ''
  if (main) {
    parts.push(truncate(main, MAX_MAIN_LEN))
  }

  if (hint.antipattern) {
    parts.push(`(avoid: ${truncate(hint.antipattern, MAX_ANTI_LEN)})`)
  }

  if (typeof hint.hitCount === 'number' && hint.hitCount > 1) {
    parts.push(`×${hint.hitCount}`)
  }

  return parts.join(' ')
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - 1).trimEnd() + '…'
}
