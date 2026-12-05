/**
 * Shared test-name slugifier for auditor score-name composition.
 *
 * Score names in the auditor are scoring-backend-visible identifiers
 * (the dashboard's filter UI shows them as-is). Exotic characters in
 * test names — slashes, parentheses, spaces — make filters unwieldy,
 * so every per-test score embeds a slug rather than the raw test name.
 *
 * Both the generator-stage and planner-stage auditors use this exact
 * rule; healer / analyzer stages will too. Centralized here so any
 * future tweak (e.g. tightening the truncation, internationalization)
 * applies uniformly without per-stage drift.
 *
 * Rule (in order):
 *   1. Lowercase.
 *   2. Replace runs of non-alphanumerics with a single dash.
 *   3. Trim leading + trailing dashes.
 *   4. Truncate to 60 chars.
 *   5. Re-trim trailing dash (in case the truncation cut on a separator).
 *   6. If the result is empty (the name was pure punctuation), fall
 *      back to `test-{idx}` using the caller-supplied index — gives a
 *      stable disambiguator across the per-stage callers' arrays.
 */
export function slugifyTestName(name: string, fallbackIdx: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    // Re-trim trailing dash after truncation. Without this step a name
    // like 'a'.repeat(60) + '-foo' truncates to a 60-char string ending
    // in '-' (the cut lands on the separator), producing an ugly
    // dangling-dash slug. Cheap defense; one regex.
    .replace(/-+$/g, '')
  if (slug.length > 0) return slug
  return `test-${fallbackIdx}`
}
