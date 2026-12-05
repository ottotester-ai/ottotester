/**
 * Sibling-failure correlation — small pure helper that, given the
 * current focal failure and the full batch of failures the runtime
 * tracker drained at extraction time, finds OTHER failures sharing the
 * focal's normalized error fingerprint and returns a compact summary
 * for the analyzer prompt.
 *
 * Why it matters. A unique failure tells the analyzer one story:
 * "this one test went wrong, here's why." A failure that recurs across
 * 5+ sibling tests tells a different story — "this is a systemic
 * issue, the underlying fix likely belongs at the page/component/data
 * layer rather than per-test." The analyzer's hint should reflect that
 * scope difference. Without the sibling count it has no way to tell.
 *
 * The fingerprint reuses {@link import('./deduplicator').fingerprint}
 * — the SAME normalization the runtime tracker uses for its in-batch
 * dedup. Reusing it means siblings are correlated by exactly the
 * notion of "same error" the rest of the hint pipeline runs on; a
 * parallel fingerprint here would drift and produce inconsistent
 * counts vs the dedup behavior.
 *
 * Output footprint:
 *   - `count >= 1` is the only emit gate. Unique failures (no sibling
 *     match) get a `count: 0` result that the prompt builder skips —
 *     so the line cost for a unique-failure run stays zero. The
 *     analyzer doesn't need to be told "this failure is unique" — the
 *     absence of a sibling block carries that signal implicitly.
 *   - `samples` is capped at 3 — enough to convey the "shape" of the
 *     sibling cluster (similar test names → same flow, divergent names
 *     → same flake) without bloating the prompt.
 *   - `dominantDirectory` is set only when ≥50% of siblings live in
 *     the same path-prefix directory. Below that bar the directory
 *     hint is misleading (siblings scattered across the tree) and
 *     would push the analyzer toward a wrong fix scope.
 */
import type { FailureItem } from './runtimeTracker.js'
import { fingerprint } from './deduplicator.js'

/** Compact summary of sibling-failure correlation rendered into the
 * analyzer user prompt. Absent / `count: 0` → the prompt builder skips
 * the section entirely and the failure renders byte-for-byte as it
 * would without sibling counts. */
export interface SiblingSummary {
  /** Number of OTHER failures in the batch with the same fingerprint
   * as the focal. Self is excluded — a focal failure with no peers
   * sharing its fingerprint reports `count: 0`. */
  count: number
  /** Up to 3 names of sibling tests. Insertion order from the batch
   * is preserved so the analyzer sees a stable, deterministic sample
   * across re-extractions of the same drained batch. */
  samples: string[]
  /** Directory path-prefix shared by ≥50% of sibling tests. Derived
   * from the `file` field on each sibling `FailureItem`; siblings
   * with no `file` are excluded from the denominator. Absent when no
   * directory clears the 50% bar, or when no sibling carries a file. */
  dominantDirectory?: string
}

/** Maximum number of sibling test names rendered as samples in the
 * prompt. Three is the smallest set that still conveys the "shape" of
 * the cluster (same flow vs scattered) without pushing the prompt body
 * up against the per-failure token budget. */
const MAX_SAMPLES = 3

/** Fraction of siblings that must share a directory prefix for it to
 * be reported as `dominantDirectory`. The 50% floor avoids reporting a
 * "dominant" directory that's actually the modal-but-minority slice of
 * a scattered cluster — a misleading signal that would push the
 * analyzer toward a too-narrow fix scope. */
const DOMINANT_DIRECTORY_THRESHOLD = 0.5

/**
 * Resolve the sibling-correlation kill switch at call time from
 * `ANALYZER_SIBLINGS_ENABLED`. Default ON.
 *
 * Same truthy-set + read-at-call-time discipline as the other
 * `ANALYZER_*_ENABLED` knobs (`ANALYZER_CONTEXT_ENABLED`,
 * `ANALYZER_TRACE_NEIGHBORHOOD_ENABLED`,
 * `ANALYZER_SCREENSHOT_ENABLED`). When disabled,
 * {@link computeSiblings} returns `undefined` for every focal failure
 * and the analyzer prompt renders exactly as it would without sibling counts.
 */
export function resolveSiblingsEnabled(): boolean {
  const raw = process.env.ANALYZER_SIBLINGS_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/**
 * Compute the sibling summary for one focal failure.
 *
 * `allFailures` is the full drained batch the runtime tracker emitted;
 * the helper scans for OTHER entries with the same
 * {@link fingerprint}-normalized error text. Self-match is excluded
 * by referential equality — pass the same `FailureItem` object as
 * `focal` and as one element of `allFailures` and it won't count
 * itself.
 *
 * Returns `undefined` when the kill switch is off, when the focal has
 * no siblings (`count === 0`), or when `allFailures` is empty / has no
 * other entries. Returning `undefined` for the no-siblings case lets
 * the caller use the shape `result ?? undefined` directly into the
 * `FailureItem.siblings` optional field without an explicit guard for
 * the zero-count value.
 */
export function computeSiblings(
  focal: FailureItem,
  allFailures: FailureItem[],
): SiblingSummary | undefined {
  if (!resolveSiblingsEnabled()) return undefined

  const focalFp = fingerprint(focal.error)
  const siblings: FailureItem[] = []
  for (const candidate of allFailures) {
    if (candidate === focal) continue
    if (fingerprint(candidate.error) !== focalFp) continue
    siblings.push(candidate)
  }

  if (siblings.length === 0) return undefined

  const samples = siblings
    .map(s => s.testName)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
    .slice(0, MAX_SAMPLES)

  const summary: SiblingSummary = {
    count: siblings.length,
    samples,
  }

  const dominant = computeDominantDirectory(siblings)
  if (dominant) summary.dominantDirectory = dominant

  return summary
}

/**
 * Compute the modal directory across sibling failures when it clears
 * the {@link DOMINANT_DIRECTORY_THRESHOLD}. "Directory" here is the
 * `path.dirname`-equivalent of each sibling's `file` field, using
 * forward-slash splitting so the result is stable across Windows /
 * POSIX hosts (Playwright records test files with forward slashes
 * regardless of host OS). Trailing slash is stripped so equality
 * comparisons across siblings don't false-negative on
 * `tests/search` vs `tests/search/` shape drift.
 *
 * Siblings without a `file` field are excluded from both numerator
 * and denominator — they contribute no signal to the dominant-
 * directory question. When all siblings lack `file`, the denominator
 * is zero and the function returns undefined (rather than crashing on
 * division-by-zero or emitting a misleading single-directory result).
 */
function computeDominantDirectory(siblings: FailureItem[]): string | undefined {
  const dirs: string[] = []
  for (const s of siblings) {
    if (!s.file) continue
    const slashIdx = s.file.lastIndexOf('/')
    if (slashIdx <= 0) continue
    dirs.push(s.file.slice(0, slashIdx))
  }
  if (dirs.length === 0) return undefined

  const counts = new Map<string, number>()
  for (const dir of dirs) {
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }

  let modalDir: string | undefined
  let modalCount = 0
  for (const [dir, count] of counts) {
    if (count > modalCount) {
      modalDir = dir
      modalCount = count
    }
  }

  if (!modalDir) return undefined
  // Threshold is denominated against siblings WITH a file (the
  // population the modal directory was computed over). Siblings
  // without a file have already been excluded; including them in the
  // denominator would understate the modal's prevalence and suppress
  // legitimate dominant-directory signals on partially-populated
  // batches.
  if (modalCount / dirs.length < DOMINANT_DIRECTORY_THRESHOLD) return undefined
  return modalDir
}
