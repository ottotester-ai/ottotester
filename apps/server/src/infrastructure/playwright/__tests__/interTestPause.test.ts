/**
 * Between-tests pacing — unit tests.
 *
 * `injectInterTestPause` is the pure transform; `applyInterTestPause`
 * sweeps a run dir and writes the transform back. Both are no-ops at
 * delay 0 (the default) and idempotent so a spec re-swept on a later
 * `runPlaywright` call (multi-row, heal verify) isn't double-injected.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import {
  injectInterTestPause,
  applyInterTestPause,
  removeInterTestPause,
  INTER_TEST_PAUSE_MARKER,
  clampInterTestDelayMs,
  spawnTimeoutForPacing,
  MAX_INTER_TEST_DELAY_MS,
  MAX_SPAWN_TIMEOUT_MS,
  BASE_SPAWN_TIMEOUT_MS,
} from '../interTestPause.js'

const SPEC = `import { test, expect } from '@playwright/test'
test('search', async ({ page }) => { await page.goto('/'); await expect(page).toHaveTitle(/x/) })
`

describe('injectInterTestPause', () => {
  it('is a no-op for a zero or negative delay', () => {
    expect(injectInterTestPause(SPEC, 0)).toBe(SPEC)
    expect(injectInterTestPause(SPEC, -100)).toBe(SPEC)
  })

  it('appends a module-scope afterEach with the delay baked in', () => {
    const out = injectInterTestPause(SPEC, 2000)
    expect(out).toContain(INTER_TEST_PAUSE_MARKER)
    expect(out).toContain('test.afterEach(')
    expect(out).toContain('setTimeout(resolve, 2000)')
    // The original spec body is preserved ahead of the appended hook.
    expect(out.startsWith(SPEC.trimEnd())).toBe(true)
  })

  it('rounds a fractional delay', () => {
    expect(injectInterTestPause(SPEC, 1500.7)).toContain('setTimeout(resolve, 1501)')
  })

  it('is idempotent — a second pass does not double-inject', () => {
    const once = injectInterTestPause(SPEC, 2000)
    expect(injectInterTestPause(once, 2000)).toBe(once)
  })

  it('leaves a file that does not use Playwright `test` untouched (defensive)', () => {
    const helper = `export const readData = async () => ({})\n`
    expect(injectInterTestPause(helper, 2000)).toBe(helper)
  })

  it('adds no newline in front of the hook when the spec has no final one', () => {
    const noFinalNewline = SPEC.trimEnd()
    const out = injectInterTestPause(noFinalNewline, 2000)
    expect(out.startsWith(`${noFinalNewline}\n// ${INTER_TEST_PAUSE_MARKER}`)).toBe(true)
  })
})

describe('removeInterTestPause', () => {
  /** The hook as an older release wrote it, word for word, onto a spec
   * that ended with a newline, as the saved tests that hold it today. */
  const oldWording = (code: string, ms: number) =>
    `${code}\n// ${INTER_TEST_PAUSE_MARKER} (#1642) — pace requests so a rate-limited app under test isn't overwhelmed by back-to-back specs.\n` +
    `test.afterEach(async () => { await new Promise((resolve) => setTimeout(resolve, ${ms})) })\n`

  it('gives back the spec byte for byte, with or without a final newline', () => {
    for (const spec of [SPEC, SPEC.trimEnd(), `${SPEC}\n`]) {
      expect(removeInterTestPause(injectInterTestPause(spec, 2000))).toBe(spec)
      expect(removeInterTestPause(injectInterTestPause(spec, 45_000))).toBe(spec)
    }
  })

  it('takes off a hook in the older wording too', () => {
    expect(removeInterTestPause(oldWording(SPEC, 2000))).toBe(SPEC)
  })

  it('leaves the one newline an older release added to a spec that had none', () => {
    // That release added a newline before the hook; it can't be told apart
    // from one the spec had.
    const legacy = `${SPEC.trimEnd()}\n\n// ${INTER_TEST_PAUSE_MARKER} — pace requests so a rate-limited app under test isn't overwhelmed by back-to-back specs.\n` +
      'test.afterEach(async () => { await new Promise((resolve) => setTimeout(resolve, 2000)) })\n'
    expect(removeInterTestPause(legacy)).toBe(`${SPEC.trimEnd()}\n`)
  })

  it('takes off a hook that is not at the end, and one with no final newline', () => {
    const tail = '\nconst after = 1\n'
    expect(removeInterTestPause(injectInterTestPause(SPEC, 2000) + tail.slice(1))).toBe(SPEC + tail.slice(1))
    expect(removeInterTestPause(injectInterTestPause(SPEC, 2000).trimEnd())).toBe(SPEC)
  })

  it('leaves a spec without the hook, and a hook someone edited, alone', () => {
    expect(removeInterTestPause(SPEC)).toBe(SPEC)
    const edited = injectInterTestPause(SPEC, 2000).replace('setTimeout(resolve, 2000)', 'setTimeout(resolve, 2000 * 2)')
    expect(removeInterTestPause(edited)).toBe(edited)
  })

  it('lets the next run add the pause the variant has now', () => {
    const saved = removeInterTestPause(injectInterTestPause(SPEC, 2000))
    const next = injectInterTestPause(saved, 5000)
    expect(next).toContain('setTimeout(resolve, 5000)')
    expect(next).not.toContain('setTimeout(resolve, 2000)')
  })
})

describe('clampInterTestDelayMs', () => {
  it('coalesces undefined / NaN / negatives to 0', () => {
    expect(clampInterTestDelayMs(undefined)).toBe(0)
    expect(clampInterTestDelayMs(NaN)).toBe(0)
    expect(clampInterTestDelayMs(-500)).toBe(0)
  })

  it('passes a sane value through and caps an out-of-range one', () => {
    expect(clampInterTestDelayMs(3000)).toBe(3000)
    // A 10-year typo can't make every test hang — capped at the ceiling.
    expect(clampInterTestDelayMs(300_000_000_000)).toBe(MAX_INTER_TEST_DELAY_MS)
  })
})

describe('spawnTimeoutForPacing — extra time for cleanups', () => {
  it('adds the extra time, as it adds the pause, within the ceiling', () => {
    expect(spawnTimeoutForPacing(0, 3, 60_000)).toBe(BASE_SPAWN_TIMEOUT_MS + 60_000)
    expect(spawnTimeoutForPacing(0, 3, -5)).toBe(BASE_SPAWN_TIMEOUT_MS)
    expect(spawnTimeoutForPacing(0, 3, Number.MAX_SAFE_INTEGER)).toBe(MAX_SPAWN_TIMEOUT_MS)
  })
})

describe('spawnTimeoutForPacing', () => {
  it('is the base timeout when there is no pause', () => {
    expect(spawnTimeoutForPacing(0, 21)).toBe(BASE_SPAWN_TIMEOUT_MS)
  })

  it('extends the base by the pacing budget', () => {
    expect(spawnTimeoutForPacing(2000, 20)).toBe(BASE_SPAWN_TIMEOUT_MS + 2000 * 20)
  })

  it('never exceeds Node\'s timer ceiling even for an absurd delay × count', () => {
    const t = spawnTimeoutForPacing(300_000_000_000, 1_000_000)
    expect(t).toBe(MAX_SPAWN_TIMEOUT_MS)
    expect(t).toBeLessThan(2 ** 31 - 1)
  })
})

describe('applyInterTestPause', () => {
  let runDir: string
  beforeEach(() => { runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-')) })
  afterEach(() => { try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ } })

  function writeSpec(rel: string, code = SPEC): string {
    const abs = path.join(runDir, 'tests', rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, code)
    return abs
  }

  it('injects the pause into every *.spec.ts, including nested ones', () => {
    const a = writeSpec('a.spec.ts')
    const b = writeSpec('nested/b.spec.ts')
    applyInterTestPause(runDir, 1500)
    expect(fs.readFileSync(a, 'utf-8')).toContain('setTimeout(resolve, 1500)')
    expect(fs.readFileSync(b, 'utf-8')).toContain('setTimeout(resolve, 1500)')
  })

  it('does not touch non-spec helper files', () => {
    const helper = path.join(runDir, 'tests', 'shared-set.ts')
    fs.mkdirSync(path.dirname(helper), { recursive: true })
    fs.writeFileSync(helper, 'export const readData = async () => ({})\n')
    applyInterTestPause(runDir, 1500)
    expect(fs.readFileSync(helper, 'utf-8')).not.toContain(INTER_TEST_PAUSE_MARKER)
  })

  it('is a no-op at delay 0 and when the tests dir is missing', () => {
    const a = writeSpec('a.spec.ts')
    applyInterTestPause(runDir, 0)
    expect(fs.readFileSync(a, 'utf-8')).toBe(SPEC)
    // Missing tests dir must not throw.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-empty-'))
    expect(() => applyInterTestPause(empty, 1500)).not.toThrow()
    fs.rmSync(empty, { recursive: true, force: true })
  })
})
