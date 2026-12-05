/**
 * Path resolution for the study runner's on-disk output.
 *
 * Output goes to `<repo>/research/eval-studies/<timestamp>/` keyed by
 * a UTC timestamp the harness picks at start. Inside that directory:
 *
 *   <timestamp>/
 *     summary.csv                       ← one row per trial
 *     <scenario>/
 *       <config>/
 *         sample-N/
 *           run.json                    ← metrics for this trial
 *           <numbered-script>.spec.ts   ← generated Playwright scripts
 *
 * (Capturing planner-produced `plan.md` is a follow-up — would require
 * an additional HTTP read after the run completes; the orchestrator
 * doesn't surface the plan via a single endpoint today.)
 *
 * Anchored via `import.meta.url`, not `process.cwd()` — the CLI can
 * be invoked from any directory and still write into the project's
 * `research/` tree.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))

/** Project root — five levels up from this module:
 *   .../tools/eval-harness/src/study/   (THIS_DIR)
 *   .../tools/eval-harness/src/         (-1)
 *   .../tools/eval-harness/             (-2)
 *   .../tools/                          (-3)
 *   .../                                (-4)  ← project root
 */
export const REPO_ROOT = resolve(THIS_DIR, '..', '..', '..', '..')

/** Default output root: `<repo>/research/eval-studies/`. */
export const DEFAULT_STUDIES_DIR = resolve(REPO_ROOT, 'research', 'eval-studies')

/** Timestamp slug used as the per-study directory name. Filesystem-
 * safe (`-` separators, no `:`), UTC, with millisecond precision +
 * a short random suffix so two studies started in the same second
 * (e.g. CI cron + interactive shell) don't collide on the directory
 * name.
 *
 * `randomSuffix` is injectable so tests can pin the format
 * deterministically without seeding the global RNG. Default is six
 * hex chars from `Math.random()` — plenty for the "started within
 * the same millisecond on the same machine" collision space; we're
 * not generating these at scale. */
export function studyTimestampSlug(
  now: Date = new Date(),
  randomSuffix: string = Math.random().toString(16).slice(2, 8),
): string {
  const pad = (n: number) => n.toString().padStart(2, '0')
  const pad3 = (n: number) => n.toString().padStart(3, '0')
  return (
    `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}_` +
    `${pad(now.getUTCHours())}-${pad(now.getUTCMinutes())}-${pad(now.getUTCSeconds())}` +
    `-${pad3(now.getUTCMilliseconds())}-${randomSuffix}`
  )
}

/** Build the per-trial directory path under a study root. */
export function trialDir(
  studyDir: string,
  scenarioId: string,
  configId: string,
  sample: number,
): string {
  return resolve(studyDir, scenarioId, configId, `sample-${sample}`)
}
