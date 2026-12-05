/**
 * Capture-knob tests for the playwright.config generator.
 *
 * Two surfaces under test:
 *   1. `mapCaptureSettings({ captureTrace, captureScreenshot })` — the
 *      shared helper that maps the operator-facing tri-state knobs to
 *      Playwright's `trace` and `screenshot` values. All three operator
 *      values per knob are pinned here, including the `'on-failure'`
 *      default that the pre-fix replay path silently dropped.
 *   2. The emitted `playwright.config.ts` text — given inputs to the
 *      helper threaded through to `generatePlaywrightConfig`, the
 *      `trace: '...'` and `screenshot: '...'` lines in the generated
 *      source MUST contain the expected Playwright values. This is the
 *      integration-level contract that catches the original bug (which
 *      asserted at the helper boundary would have hidden behind the
 *      duplicated inline mapping in the old code).
 */
import { describe, it, expect } from 'vitest'
import {
  generatePlaywrightConfig,
  mapCaptureSettings,
} from '@server/infrastructure/playwright/configGenerator.js'

describe('mapCaptureSettings — captureTrace mapping', () => {
  it("maps captureTrace='off' to trace: 'off'", () => {
    expect(mapCaptureSettings({ captureTrace: 'off' }).trace).toBe('off')
  })

  it("maps captureTrace='on-failure' to trace: 'retain-on-failure' (the bug-fix path)", () => {
    // The replay path once defaulted to `'on-first-retry'` for this
    // input, which fires only on a retry attempt — and the generated
    // configs default `retries: 0`. The fix locks this in as
    // `'retain-on-failure'` (the same value the orchestrator's AI-mode
    // path was already using). If this assertion ever flips back to
    // `'on-first-retry'` the captureTrace knob is silently broken again.
    expect(mapCaptureSettings({ captureTrace: 'on-failure' }).trace).toBe('retain-on-failure')
  })

  it("maps captureTrace='always' to trace: 'on'", () => {
    expect(mapCaptureSettings({ captureTrace: 'always' }).trace).toBe('on')
  })

  it('maps undefined captureTrace to trace: \'retain-on-failure\' (the default-fallback path)', () => {
    expect(mapCaptureSettings({}).trace).toBe('retain-on-failure')
  })
})

describe('mapCaptureSettings — report flags force trace:on (capture on all tests)', () => {
  it('reportConsoleErrors forces trace:on (capture every test, pass or fail)', () => {
    expect(mapCaptureSettings({ reportConsoleErrors: true }).trace).toBe('on')
  })

  it('reportNetworkErrors forces trace:on', () => {
    expect(mapCaptureSettings({ reportNetworkErrors: true }).trace).toBe('on')
  })

  it('a report flag overrides captureTrace (including an explicit off) — error capture needs a trace', () => {
    expect(mapCaptureSettings({ captureTrace: 'off', reportConsoleErrors: true }).trace).toBe('on')
    expect(mapCaptureSettings({ captureTrace: 'on-failure', reportNetworkErrors: true }).trace).toBe('on')
  })

  it('both flags off (the default) leaves the captureTrace mapping intact', () => {
    expect(mapCaptureSettings({ captureTrace: 'on-failure', reportConsoleErrors: false, reportNetworkErrors: false }).trace)
      .toBe('retain-on-failure')
  })
})

describe('mapCaptureSettings — captureScreenshot mapping', () => {
  it("maps captureScreenshot='off' to screenshot: 'off'", () => {
    expect(mapCaptureSettings({ captureScreenshot: 'off' }).screenshot).toBe('off')
  })

  it("maps captureScreenshot='on-failure' to screenshot: 'only-on-failure'", () => {
    expect(mapCaptureSettings({ captureScreenshot: 'on-failure' }).screenshot).toBe('only-on-failure')
  })

  it("maps captureScreenshot='always' to screenshot: 'on'", () => {
    expect(mapCaptureSettings({ captureScreenshot: 'always' }).screenshot).toBe('on')
  })

  it("maps undefined captureScreenshot to screenshot: 'only-on-failure' (the default-fallback path)", () => {
    expect(mapCaptureSettings({}).screenshot).toBe('only-on-failure')
  })
})

describe('generatePlaywrightConfig — emitted text honors trace + screenshot knobs', () => {
  const baseUrl = 'https://example.com'

  // ── captureTrace round-trip ────────────────────────────────────────
  // The three operator-facing values × the emitted text. This is the
  // integration test the issue asks for: the prior unit-level
  // assertions on field-read or helper-output would NOT catch the bug
  // because the bug lived in the inline mapping at one of three writer
  // sites. Asserting on emitted text catches mis-wiring at every
  // writer.

  it("captureTrace='off' threads through to trace: 'off' in the generated config", () => {
    const { trace, screenshot } = mapCaptureSettings({ captureTrace: 'off' })
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`trace: 'off'`)
  })

  it("captureTrace='on-failure' threads through to trace: 'retain-on-failure' (regression for the original bug)", () => {
    const { trace, screenshot } = mapCaptureSettings({ captureTrace: 'on-failure' })
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`trace: 'retain-on-failure'`)
    // Tripwire: the pre-fix value must not appear under this input.
    expect(cfg).not.toContain(`trace: 'on-first-retry'`)
  })

  it("captureTrace='always' threads through to trace: 'on' in the generated config", () => {
    const { trace, screenshot } = mapCaptureSettings({ captureTrace: 'always' })
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`trace: 'on'`)
  })

  // ── captureScreenshot round-trip ───────────────────────────────────

  it("captureScreenshot='off' threads through to screenshot: 'off' in the generated config", () => {
    const { trace, screenshot } = mapCaptureSettings({ captureScreenshot: 'off' })
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`screenshot: 'off'`)
  })

  it("captureScreenshot='on-failure' threads through to screenshot: 'only-on-failure' in the generated config", () => {
    const { trace, screenshot } = mapCaptureSettings({ captureScreenshot: 'on-failure' })
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`screenshot: 'only-on-failure'`)
  })

  it("captureScreenshot='always' threads through to screenshot: 'on' in the generated config", () => {
    const { trace, screenshot } = mapCaptureSettings({ captureScreenshot: 'always' })
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`screenshot: 'on'`)
  })

  // ── Both undefined → preserve prior default behavior ───────────────

  it('with neither knob set, emitted config has the historical defaults (no regression for legacy templates)', () => {
    const { trace, screenshot } = mapCaptureSettings({})
    const cfg = generatePlaywrightConfig({ baseUrl, trace, screenshot })
    expect(cfg).toContain(`trace: 'retain-on-failure'`)
    expect(cfg).toContain(`screenshot: 'only-on-failure'`)
  })
})

describe('Video capture: ordinary tests follow the setting, setup steps keep theirs', () => {
  const baseUrl = 'https://example.com'

  it('maps the three choices, and absent keeps failures only', () => {
    expect(mapCaptureSettings({ captureVideo: 'off' }).video).toBe('off')
    expect(mapCaptureSettings({ captureVideo: 'on-failure' }).video).toBe('retain-on-failure')
    expect(mapCaptureSettings({ captureVideo: 'always' }).video).toBe('on')
    expect(mapCaptureSettings({}).video).toBe('retain-on-failure')
  })

  /** The `video:` value each project ends up with: a project's own `use`
   * wins over the shared one, which is how Playwright merges them. */
  function videoByProject(cfg: string): Record<string, string> {
    const shared = /\/\/ Artifacts\s+video: '([^']+)'/.exec(cfg)![1]
    const projects = cfg.slice(cfg.indexOf('projects: ['))
    const out: Record<string, string> = {}
    for (const block of projects.split(/\n    \{/).slice(1)) {
      const name = /name: '([^']+)'/.exec(block)![1]
      const own = /video: '([^']+)'/.exec(block)
      out[name] = own ? own[1] : shared
    }
    return out
  }

  const withSetupSteps = (captureVideo: 'off' | 'on-failure' | 'always') => {
    const { trace, screenshot, video } = mapCaptureSettings({ captureVideo })
    return generatePlaywrightConfig({
      baseUrl, trace, screenshot, video,
      signIns: [{ name: 'Sign in as admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }],
      runGroups: [
        { name: 'Set up data', files: ['tests/_fixtures/seed.spec.ts'], dependsOn: [] },
        { name: 'Ordered tests', files: ['tests/order.spec.ts'], dependsOn: ['Set up data'] },
      ],
    })
  }

  it('Off: ordinary tests keep no video, sign-in and data setup still do', () => {
    expect(videoByProject(withSetupSteps('off'))).toEqual({
      'Chromium · Sign in as admin': 'on',
      'Chromium · Set up data': 'on',
      'Chromium · Ordered tests': 'off',
      Chromium: 'off',
    })
  })

  it('Always: every project keeps its video', () => {
    expect(videoByProject(withSetupSteps('always'))).toEqual({
      'Chromium · Sign in as admin': 'on',
      'Chromium · Set up data': 'on',
      'Chromium · Ordered tests': 'on',
      Chromium: 'on',
    })
  })

  it('On failure: ordinary tests keep failures only', () => {
    const v = videoByProject(withSetupSteps('on-failure'))
    expect(v.Chromium).toBe('retain-on-failure')
    expect(v['Chromium · Ordered tests']).toBe('retain-on-failure')
    expect(v['Chromium · Sign in as admin']).toBe('on')
  })
})
