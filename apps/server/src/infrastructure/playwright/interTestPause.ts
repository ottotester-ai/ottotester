/**
 * Between-tests pacing for a generated Playwright run.
 *
 * A rate-limited app under test (e.g. USPTO Trademark Search) throttles a
 * run — "too many requests in your session" — when specs fire back-to-back.
 * A replay run executes 20+ compiled specs in ONE `workers: 1` process with
 * no breathing room, so the session-level request rate spikes even when the
 * per-action `slowMo` delay is set. This injects a module-scope
 * `test.afterEach` that sleeps `delayMs` after every test, spacing the
 * requests out and letting the AUT's rate-limit window recover.
 *
 * Applied to the EPHEMERAL run-directory copy of each spec at execute time
 * (never the canonical Mongo TestScript), so the baked literal is disposable
 * and can't leak into stored code. Covers every run type because every
 * execution funnels through `runPlaywright`, which calls `applyInterTestPause`.
 *
 * Lives in `infrastructure/playwright` (next to the executor that calls it),
 * not `application/scriptProcessing`, so the infrastructure-layer executor
 * can apply it without inverting the layer dependency.
 */
import * as fs from 'fs'
import * as path from 'path'

/** Marker comment so the injection is idempotent — a spec re-swept on a
 * later `runPlaywright` call (multi-row, heal verify) isn't double-injected. */
export const INTER_TEST_PAUSE_MARKER = '@ottotester:inter-test-pause'

/** Base ceiling on a single Playwright subprocess, before pacing. */
export const BASE_SPAWN_TIMEOUT_MS = 180_000
/** Ceiling on the between-tests pause. The UI caps at 30s; this bounds the
 * direct template / API paths so a typo can't make every test hang for
 * minutes — and, with the cap below, keeps the derived timeout sane. */
export const MAX_INTER_TEST_DELAY_MS = 60_000
/** Keep the spawn timeout below Node's 2^31−1 ms setTimeout ceiling — past
 * it the timer wraps and fires almost immediately, killing the run. */
export const MAX_SPAWN_TIMEOUT_MS = 2_000_000_000

/** Clamp a requested pause to [0, MAX_INTER_TEST_DELAY_MS]; tolerant of
 * undefined / NaN (→ 0). */
export function clampInterTestDelayMs(ms: number | undefined): number {
  return Math.min(Math.max(Number(ms) || 0, 0), MAX_INTER_TEST_DELAY_MS)
}

/** The Playwright subprocess timeout, extended by the pacing budget and
 * capped below Node's timer ceiling so a large delay × test count can't
 * overflow it. */
export function spawnTimeoutForPacing(delayMs: number, totalTests: number, extraMs = 0): number {
  const budget = clampInterTestDelayMs(delayMs) * Math.max(totalTests, 1)
  return Math.min(BASE_SPAWN_TIMEOUT_MS + budget + Math.max(extraMs, 0), MAX_SPAWN_TIMEOUT_MS)
}

/**
 * Append a module-scope `test.afterEach` pause to one spec's source. Pure
 * and idempotent: a no-op when `delayMs <= 0`, when the spec is already
 * paced, or when the file doesn't use Playwright's `test` (defensive — the
 * caller only feeds it `*.spec.ts`, which always import `test`).
 *
 * A module-scope `afterEach` applies to every test in the file, including
 * those inside `test.describe(.serial)` blocks, regardless of where it sits
 * relative to the `test(...)` calls — so appending at the end is safe.
 *
 * `afterEach` (not a between-only hook) is deliberate: it paces uniformly
 * after every test, which is what a rate-limited backend wants. The only
 * "wasted" wait is after the very last test of the whole run — one pause,
 * already covered by the executor's timeout budget — which isn't worth a
 * per-test counter to shave off.
 *
 * The hook is appended as is, with no newline added in front when the spec
 * lacks a final one: the hook starts with its own newline, so
 * `removeInterTestPause` gives back the spec byte for byte.
 */
export function injectInterTestPause(code: string, delayMs: number): string {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return code
  if (code.includes(INTER_TEST_PAUSE_MARKER)) return code
  if (!/\btest\b/.test(code)) return code
  const ms = Math.round(delayMs)
  const block =
    `\n// ${INTER_TEST_PAUSE_MARKER} — pace requests so a rate-limited ` +
    `app under test isn't overwhelmed by back-to-back specs.\n` +
    `test.afterEach(async () => { await new Promise((resolve) => setTimeout(resolve, ${ms})) })\n`
  return code + block
}

/** The hook as `injectInterTestPause` writes it: the marker comment line,
 * with any wording after the marker (an older release wrote a different
 * one), then the pause line, with its leading newline. Its trailing newline
 * is optional, for a hook left at the very end of a file without one. */
const ESCAPED_MARKER = INTER_TEST_PAUSE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const PAUSE_HOOK = new RegExp(
  '\\n// ' + ESCAPED_MARKER + '\\b[^\\n]*\\n' +
    'test\\.afterEach\\(async \\(\\) => \\{ await new Promise\\(\\(resolve\\) => setTimeout\\(resolve, \\d+\\)\\) \\}\\)(?:\\n|$)',
  'g',
)

/**
 * Take the pause back out of a spec: the hook `injectInterTestPause` adds,
 * wherever it sits, and nothing else, so a spec it was added to comes back
 * byte for byte. The pause belongs to the run, never to a saved test: a
 * saved hook would outlive the setting, since a later run skips a spec that
 * already has the marker. A spec without the hook comes back unchanged.
 *
 * Only the exact two-line shape is taken off. A hook someone has edited is
 * left alone, because nothing says what else changed with it. A hook an
 * older release added to a spec with no final newline leaves that one
 * newline behind; it can't be told apart from a newline the spec had.
 */
export function removeInterTestPause(code: string): string {
  if (!code.includes(INTER_TEST_PAUSE_MARKER)) return code
  return code.replace(PAUSE_HOOK, '')
}

/**
 * Sweep every `*.spec.ts` under `<runDir>/tests` and inject the pause.
 * Best-effort per file — a single unreadable spec must not abort the run.
 * No-op when `delayMs <= 0`.
 */
export function applyInterTestPause(runDir: string, delayMs: number): void {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return
  const testsDir = path.join(runDir, 'tests')
  let entries: string[]
  try {
    entries = fs.readdirSync(testsDir, { recursive: true }) as string[]
  } catch {
    return
  }
  for (const rel of entries) {
    if (!rel.endsWith('.spec.ts')) continue
    const abs = path.join(testsDir, rel)
    try {
      const code = fs.readFileSync(abs, 'utf-8')
      const next = injectInterTestPause(code, delayMs)
      if (next !== code) fs.writeFileSync(abs, next)
    } catch {
      /* best effort — skip this spec */
    }
  }
}
