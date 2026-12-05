/**
 * Unit tests for the configGenerator per-assertion timeout.
 *
 * Contract: when `expectTimeout` is undefined or 0, the generated
 * config has NO `expect: { timeout: ... }` block — preserving the
 * older output byte-for-byte, so Playwright's own built-in
 * 5000ms default applies and no rendering changes for callers that
 * don't pass the field. When > 0, the generator emits the block at
 * the top level of `defineConfig({...})`, which is where Playwright
 * reads the `expect.timeout` config key.
 *
 * Mirrors the shape of `configGenerator.slowMotion.test.ts` — the
 * two knobs share the "emit-only-when-set" rendering pattern.
 */
import { describe, it, expect } from 'vitest'
import { generatePlaywrightConfig } from '@server/infrastructure/playwright/configGenerator.js'

describe('generatePlaywrightConfig — expectTimeout', () => {
  const baseOptions = { baseUrl: 'https://example.com' }

  it('omits the expect block entirely when expectTimeout is undefined', () => {
    const cfg = generatePlaywrightConfig(baseOptions)
    // The substring is precise enough to avoid false positives from
    // unrelated mentions of `expect` elsewhere in the rendered config
    // (e.g. the file's `defineConfig` line). The full block has the
    // literal `expect: { timeout: ` prefix.
    expect(cfg).not.toContain('expect: { timeout:')
  })

  it('omits the expect block when expectTimeout is 0 (defensive — Playwright treats 0 as no-timeout)', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: 0 })
    expect(cfg).not.toContain('expect: { timeout:')
  })

  it('omits the expect block when expectTimeout is negative (defensive — UI bug / stale data)', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: -100 })
    expect(cfg).not.toContain('expect: { timeout:')
  })

  it('emits expect: { timeout: N } verbatim when expectTimeout > 0', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: 12000 })
    expect(cfg).toContain('expect: { timeout: 12000 }')
  })

  it('renders the value verbatim — no clamping or rewriting', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: 8500 })
    expect(cfg).toContain('expect: { timeout: 8500 }')
  })

  it('places the expect block at the top level of defineConfig (sibling to use: / projects:)', () => {
    // Load-bearing — Playwright reads `expect.timeout` only when the
    // key is on the top-level `defineConfig` object. A misplaced
    // emission (e.g. inside `use:`) would silently be ignored at
    // runtime. The rendered config is small enough to assert the
    // block lands BEFORE the `forbidOnly:` line (which is where the
    // generator emits the boundary between scalar config and the
    // use/projects blocks).
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: 4321 })
    const expectIdx = cfg.indexOf('expect: { timeout: 4321 }')
    const forbidOnlyIdx = cfg.indexOf('forbidOnly:')
    const useIdx = cfg.indexOf('use: {')
    expect(expectIdx).toBeGreaterThan(-1)
    expect(forbidOnlyIdx).toBeGreaterThan(-1)
    expect(useIdx).toBeGreaterThan(-1)
    expect(expectIdx).toBeLessThan(forbidOnlyIdx)
    expect(expectIdx).toBeLessThan(useIdx)
  })

  it('preserves expectTimeout across repeated call-site regenerations', () => {
    // Lifecycle simulation: orchestrator scaffolds the config once,
    // then re-emits it post-plan, and scriptWriter rewrites it again
    // before the runtime starts. Every call site must pass the same
    // options so the value survives every regeneration. Same shape
    // as the slow-motion test (`configGenerator.slowMotion.test.ts`)
    // — both knobs share the "thread through every rewrite" rule.
    const opts = { ...baseOptions, expectTimeout: 7500 }
    const first = generatePlaywrightConfig(opts)
    const second = generatePlaywrightConfig(opts)
    const third = generatePlaywrightConfig(opts)
    expect(first).toContain('expect: { timeout: 7500 }')
    expect(second).toContain('expect: { timeout: 7500 }')
    expect(third).toContain('expect: { timeout: 7500 }')
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  })

  it('the rendered config still parses as a valid module-shaped string when expect is emitted', () => {
    // Smoke check: the addition of the expect block doesn't break
    // the surrounding object literal. Confirms the trailing comma
    // and indentation play nicely with the rest of the rendered
    // file.
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: 5000 })
    expect(cfg).toContain('export default defineConfig({')
    expect(cfg).toContain('expect: { timeout: 5000 },')
    expect(cfg).toContain('forbidOnly:')
    expect(cfg).toContain('use: {')
  })
})
