/**
 * `validateBrowserHealCombo` historically rejected non-Chromium + heal
 * combinations. The healer turned out to be engine-agnostic in
 * practice (no Chromium-specific prompt content, verification re-runs
 * on the original engine), so the gate was lifted. The function now
 * always returns `null` and is retained only for API back-compat; the
 * tests below pin the new permissive behavior so a future re-tightening
 * is a deliberate decision rather than an accident.
 */
import { describe, it, expect } from 'vitest'
import { validateBrowserHealCombo } from '@server/routes/replayTemplates.js'

describe('validateBrowserHealCombo', () => {
  it('accepts every browser × heal combination', () => {
    const browsers = ['chromium', 'firefox', 'webkit'] as const
    for (const browser of browsers) {
      for (const healOnFailure of [true, false]) {
        expect(validateBrowserHealCombo({ browser, healOnFailure })).toBeNull()
      }
    }
  })

  it('accepts partial bodies with either field omitted', () => {
    expect(validateBrowserHealCombo({ healOnFailure: true })).toBeNull()
    expect(validateBrowserHealCombo({ browser: 'firefox' })).toBeNull()
    expect(validateBrowserHealCombo({})).toBeNull()
  })
})
