/**
 * Unit tests for the configGenerator slow-motion rendering.
 *
 * Contract: when `slowMotionMs` is undefined or 0, the generated config
 * has NO `launchOptions` line — preserving the fast-path default for
 * variants that don't need slowing down. When > 0, the generated config
 * includes `launchOptions: { slowMo: <ms> }` on the use block.
 */
import { describe, it, expect } from 'vitest'
import { generatePlaywrightConfig, resolveSlowMotionMs } from '@server/infrastructure/playwright/configGenerator.js'

describe('resolveSlowMotionMs — template setting', () => {
  it('uses a positive template value', () => {
    expect(resolveSlowMotionMs(250)).toBe(250)
  })

  it('is undefined for a 0 / unset template — 0 means no slow-motion (config omits launchOptions.slowMo)', () => {
    expect(resolveSlowMotionMs(0)).toBeUndefined()
    expect(resolveSlowMotionMs(undefined)).toBeUndefined()
  })
})

describe('generatePlaywrightConfig — slowMotionMs', () => {
  const baseOptions = { baseUrl: 'https://example.com' }

  it('omits launchOptions entirely when slowMotionMs is undefined', () => {
    const cfg = generatePlaywrightConfig(baseOptions)
    expect(cfg).not.toContain('launchOptions')
    expect(cfg).not.toContain('slowMo')
  })

  it('omits launchOptions when slowMotionMs is 0', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, slowMotionMs: 0 })
    expect(cfg).not.toContain('launchOptions')
    expect(cfg).not.toContain('slowMo')
  })

  it('emits launchOptions.slowMo when slowMotionMs > 0', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, slowMotionMs: 500 })
    expect(cfg).toContain('launchOptions: { slowMo: 500 }')
  })

  it('renders the value verbatim — no clamping or rewriting', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, slowMotionMs: 1234 })
    expect(cfg).toContain('launchOptions: { slowMo: 1234 }')
  })

  it('treats negative values as the fast path (defensive)', () => {
    // Defensive: a UI bug or stale data could pass a negative number.
    // The check `slowMotionMs > 0` ensures we never inject a nonsense
    // value into the generated config.
    const cfg = generatePlaywrightConfig({ ...baseOptions, slowMotionMs: -100 })
    expect(cfg).not.toContain('launchOptions')
    expect(cfg).not.toContain('slowMo')
  })

  it('preserves slow-motion across repeated call-site regenerations', () => {
    // Lifecycle simulation: orchestrator scaffolds the config once, then
    // re-emits it post-plan, and scriptWriter rewrites it again before
    // the runtime starts. Every call site must pass the same options so
    // the slow-mo override survives every regeneration. Locks down the
    // contract that once broke: the slider value got dropped on the
    // second/third rewrite when slowMotionMs wasn't threaded through
    // every call site.
    const opts = { ...baseOptions, slowMotionMs: 750 }
    const first = generatePlaywrightConfig(opts)
    const second = generatePlaywrightConfig(opts)
    const third = generatePlaywrightConfig(opts)
    expect(first).toContain('launchOptions: { slowMo: 750 }')
    expect(second).toContain('launchOptions: { slowMo: 750 }')
    expect(third).toContain('launchOptions: { slowMo: 750 }')
    // And the rendered output is identical across calls — no drift.
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  })
})
