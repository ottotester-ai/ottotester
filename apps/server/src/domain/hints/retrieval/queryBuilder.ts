/**
 * `buildHintQueryText` — the single, stage-agnostic builder for the
 * `queryText` fed to `fetchHintsForAgent`.
 *
 * Generator and healer used to roll their own equivalents
 * (`buildGeneratorQueryText` / `buildHealerQueryText`) — same shape of
 * work (newline-joined labeled / unlabeled lines with optional length
 * caps), different field set per stage. Two builders for the same
 * embedding strategy invited drift: changing how queries are shaped for
 * retrieval would have meant editing both files in lockstep, with no
 * compiler check that a pattern stayed consistent across stages.
 *
 * One helper, declarative line list, per-line caps. The `stage` field
 * is documented and typed but unused inside the function body today —
 * it is the obvious extension point for future stage-aware tracing /
 * weighting (e.g. boosting selector-context lines for the healer) and
 * shipping it now means stage-aware logic plugs in without an API
 * change at the call sites.
 *
 * Cap ordering is intentional: `maxLines` first (clip long stack
 * traces to their signal-bearing head), then `maxLen` (final char
 * guardrail). Trimming happens AFTER both clips so trailing whitespace
 * introduced by the line-clip doesn't leak into the embedding text.
 */

export interface QueryLine {
  /** Optional prefix label, e.g. "Test script:" — emitted as
   *  "<label> <value>". Omit when the value is descriptive prose
   *  that doesn't need labeling. */
  label?: string
  /** The line content. Skipped when undefined or empty after trim. */
  value: string | undefined
  /** Optional first-N-lines cap. Applied before `maxLen`. Useful for
   *  trimming long stack traces to their signal-bearing head. */
  maxLines?: number
  /** Optional char cap. Applied last (after `maxLines` if set).
   *  Useful for guardrailing user-supplied text like agent prompts. */
  maxLen?: number
}

export interface BuildHintQueryTextOpts {
  /** Stage label kept on the API for documentation + future
   *  stage-aware tracing/weighting. Not used internally today.
   *  Accepts known stages today (generator/healer) plus any future
   *  stage label without a code change. The `& {}` trick preserves
   *  literal autocomplete on the known values without losing the
   *  "any string accepted" escape hatch. */
  stage: 'generator' | 'healer' | (string & {})
  lines: QueryLine[]
}

export function buildHintQueryText(opts: BuildHintQueryTextOpts): string {
  // `stage` is intentionally accepted but unused here — see file
  // header. Don't `void`-cast it; just let it be part of the typed
  // input shape so future stage-aware logic plugs in without an API
  // change.
  const out: string[] = []
  for (const line of opts.lines) {
    if (line.value === undefined) continue
    let text = line.value
    if (typeof line.maxLines === 'number' && line.maxLines >= 0) {
      text = text.split('\n').slice(0, line.maxLines).join('\n')
    }
    if (typeof line.maxLen === 'number' && line.maxLen >= 0) {
      text = text.slice(0, line.maxLen)
    }
    text = text.trim()
    if (text.length === 0) continue
    out.push(line.label ? `${line.label} ${text}` : text)
  }
  return out.join('\n')
}
