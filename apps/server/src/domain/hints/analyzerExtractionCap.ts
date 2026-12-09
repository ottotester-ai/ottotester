/**
 * Per-test cap on analyzer hint extraction.
 *
 * Two pieces of defense-in-depth for the analyzer's per-call emission
 * volume:
 *
 *   1. **Prompt-level instruction** — `buildAnalyzerSystemPrompt` reads
 *      {@link resolveAnalyzerMaxHintsPerTest} and interpolates the
 *      number into the system prompt's "Per-Test Hint Budget" block,
 *      asking the analyzer to choose the most actionable insights per
 *      failing test rather than dumping every observation. Primary
 *      enforcement — modern LLMs respect clear numeric constraints
 *      well enough that this catches most over-emission.
 *
 *   2. **Post-extraction trim** — {@link trimCandidatesByTest} groups
 *      LLM-emitted candidates by `sourceTestName`, keeps the first N
 *      per group (analyzer's emit order = priority order), and drops
 *      the rest silently. Silent safety net for the case where the
 *      analyzer over-emits anyway (model drift, edge cases). Called
 *      from `extractFromFailures` BEFORE merging with pattern-matched
 *      candidates so heuristic pattern hits aren't subject to the cap.
 *
 * NOT enforced at the `done` tool schema (Zod `.refine` would fail the
 * whole batch when the analyzer over-emits — too brittle). The two
 * layers above suffice.
 */
/** Minimum shape `trimCandidatesByTest` needs from each candidate.
 * Declared structurally here (rather than importing `ExtractedCandidate`
 * from `extractor.ts`) so this module stays a pure leaf — the extractor
 * imports from here, not the other way around. Real callers pass full
 * `ExtractedCandidate` objects; this constraint just gates the `sourceTestName`
 * read the grouping needs. */
interface CandidateWithSourceTest {
  sourceTestName?: string
}

/** Default per-test hint emission cap. Three is the working sweet spot:
 * enough to cover a "selector + assertion + timing" triple for a
 * non-trivial failure, low enough to force the analyzer to prioritize
 * rather than dump every observation. */
export const DEFAULT_ANALYZER_MAX_HINTS_PER_TEST = 3

/** Sanity upper bound on the per-test cap. Above this the per-test
 * budget stops being a budget and the per-call output explodes again —
 * which is the regression we're trying to prevent. Out-of-range values
 * fall back to the default, same convention as the other hint
 * resolvers. */
const MAX_ANALYZER_MAX_HINTS_PER_TEST = 20

/**
 * Resolve the analyzer per-test hint cap from
 * `ANALYZER_MAX_HINTS_PER_TEST`. Default
 * {@link DEFAULT_ANALYZER_MAX_HINTS_PER_TEST}. Falls back to the
 * default on unset / non-integer / non-positive / out-of-range values
 * (above `MAX_ANALYZER_MAX_HINTS_PER_TEST`). Read at call time so the
 * env can be flipped without a rebuild — matches the resolver
 * convention shared with semantic-dedup / efficacy-rerank /
 * analyzer-context.
 */
export function resolveAnalyzerMaxHintsPerTest(): number {
  const raw = process.env.ANALYZER_MAX_HINTS_PER_TEST?.trim()
  if (!raw) return DEFAULT_ANALYZER_MAX_HINTS_PER_TEST
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_ANALYZER_MAX_HINTS_PER_TEST
  }
  if (parsed > MAX_ANALYZER_MAX_HINTS_PER_TEST) return DEFAULT_ANALYZER_MAX_HINTS_PER_TEST
  return parsed
}

/**
 * Trim a list of LLM-emitted candidates so no `sourceTestName` group
 * exceeds the per-test cap. Walks the input in order, keeps the first
 * N candidates per group, drops the rest silently. Candidates without
 * a `sourceTestName` share a single "unattributed" group and are
 * subject to the same cap (otherwise a flood of unattributed hints
 * could bypass the trim entirely).
 *
 * Returns a new array — does not mutate the input. Logs one `'warn'`
 * line per trimmed group with the test name + dropped count so
 * operators can observe over-emission rates.
 *
 * The within-group ordering is the analyzer's emission order: the first
 * hint the analyzer produced for a given test is treated as the
 * highest-priority one. This matches the prompt instruction ("choose
 * the highest-leverage ones") which asks the analyzer to emit best-
 * first.
 */
export function trimCandidatesByTest<T extends CandidateWithSourceTest>(
  candidates: T[],
  cap: number,
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void,
): T[] {
  // Always shallow-copy on the no-op paths so the "returns a new array"
  // contract holds for every call shape — callers can rely on the
  // returned value being safe to mutate without aliasing the input.
  // (Copilot review on this PR.)
  if (candidates.length === 0 || cap <= 0) return [...candidates]
  const counts = new Map<string | undefined, number>()
  const kept: T[] = []
  // Track per-test dropped counts so we can emit one summary warn per
  // over-emitting test rather than one warn per dropped candidate
  // (the latter would spam the log on a noisy multi-failure batch).
  const dropped = new Map<string | undefined, number>()
  for (const c of candidates) {
    const key = c.sourceTestName
    const seen = counts.get(key) ?? 0
    if (seen < cap) {
      kept.push(c)
      counts.set(key, seen + 1)
    } else {
      dropped.set(key, (dropped.get(key) ?? 0) + 1)
    }
  }
  if (log && dropped.size > 0) {
    for (const [key, count] of dropped) {
      const label = key ?? '(unattributed)'
      log('debug', `Trimmed ${count} analyzer hint(s) over per-test cap (${cap}) for test: ${label}`)
    }
  }
  return kept
}
