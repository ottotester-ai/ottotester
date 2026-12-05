/**
 * The per-action budget is derived, not configured.
 *
 * What shipped: `actionTimeout = options.actionTimeout || 10000`, and no
 * caller ever passed `actionTimeout` — all three config writers omit it.
 * So every click and fill gave up after 10 seconds however the operator
 * set the run's timeouts. Run and fix raises the page budget to 60s and
 * the assertion budget to 15s, and neither reached the step that actually
 * waits for an element: a fill failed at exactly 10.1s under settings
 * that said "be patient."
 *
 * The assertion timeout answers the same question as the action timeout —
 * how long does ONE step wait for the page — so it drives both, floored
 * so no existing run's action budget drops below what it has today.
 *
 * Mirrors `configGenerator.expectTimeout.test.ts`, which covers the field
 * that now feeds this one.
 */
import { describe, it, expect } from 'vitest'
import { generatePlaywrightConfig } from '@server/infrastructure/playwright/configGenerator.js'
import { ACTION_TIMEOUT_FLOOR_MS } from '@server/domain/runTemplates/timeoutDefaults.js'

/** The rendered `actionTimeout: <n>,` line, as a number. */
function actionTimeoutOf(cfg: string): number {
  const m = cfg.match(/actionTimeout:\s*(\d+)\s*,/)
  if (!m) throw new Error('no actionTimeout in the generated config')
  return Number(m[1])
}

describe('generatePlaywrightConfig — actionTimeout', () => {
  const baseOptions = { baseUrl: 'https://example.com' }

  it('rises with the assertion timeout, above the floor', () => {
    // Run and fix sets the assertion timeout to 15s. Before this, the
    // action budget stayed at 10s and the raise did nothing for the
    // commonest slow step.
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      expectTimeout: 15_000,
      actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
    })
    expect(actionTimeoutOf(cfg)).toBe(15_000)
  })

  it('holds at the floor when the assertion timeout is lower', () => {
    // An untouched template's assertion timeout is 5000. Following it
    // down would HALVE the action budget every run has today — an
    // operator tuning assertions for fast feedback did not ask to
    // shorten every click.
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      expectTimeout: 5_000,
      actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
    })
    expect(actionTimeoutOf(cfg)).toBe(ACTION_TIMEOUT_FLOOR_MS)
  })

  it('falls back to the historical 10s when the caller supplies no floor', () => {
    // Three call sites pass it. A fourth that forgets degrades to what
    // the generator has always emitted, not to no timeout at all.
    const cfg = generatePlaywrightConfig({ ...baseOptions, expectTimeout: 5_000 })
    expect(actionTimeoutOf(cfg)).toBe(10_000)
  })

  it('emits the floor when nothing at all is supplied', () => {
    expect(actionTimeoutOf(generatePlaywrightConfig(baseOptions))).toBe(10_000)
  })

  it('still honors an explicit override, even below the floor', () => {
    // The override is the escape hatch for a caller that means it. It is
    // not currently used, and is kept so the derivation is a default
    // rather than a rule.
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      expectTimeout: 30_000,
      actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
      actionTimeout: 2_000,
    })
    expect(actionTimeoutOf(cfg)).toBe(2_000)
  })

  it('ignores an explicit 0, which Playwright reads as no timeout', () => {
    // The previous `|| 10000` swallowed a zero; `??` alone would have
    // started emitting it, so this is a regression the fix could have
    // introduced rather than one it inherited. Nothing asks for a way to
    // disable the budget.
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      expectTimeout: 5_000,
      actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
      actionTimeout: 0,
    })
    expect(actionTimeoutOf(cfg)).toBe(ACTION_TIMEOUT_FLOOR_MS)
  })

  it('ignores a negative explicit override', () => {
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      expectTimeout: 15_000,
      actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
      actionTimeout: -1,
    })
    expect(actionTimeoutOf(cfg)).toBe(15_000)
  })

  it('never derives 0 from an assertion timeout of 0', () => {
    // `expectTimeout: 0` is the documented "omit the expect block"
    // signal, so it reaches here as a real value and must not become
    // the action budget.
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      expectTimeout: 0,
      actionTimeoutFloor: ACTION_TIMEOUT_FLOOR_MS,
    })
    expect(actionTimeoutOf(cfg)).toBe(ACTION_TIMEOUT_FLOOR_MS)
  })
})
