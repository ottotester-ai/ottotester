/**
 * Schema-default tests for the run-health reporting flags.
 *
 * Both `IReplayRunTemplate` and `IGenerationRunTemplate` carry
 * `reportConsoleErrors` and `reportNetworkErrors` boolean fields.
 * Default `false`: turning a flag
 * on forces full Playwright traces for every test in the run so passing
 * tests can be inspected too, which costs storage — so it's opt-in per
 * template. Existing rows keep whatever they had stored (no migration).
 *
 * Locking the defaults here so the opt-in posture can't silently flip
 * back to on-by-default and start forcing traces (and storage) on every
 * run.
 *
 * Migration note: the old embedded `IRunTemplate` sub-schema on
 * `Application.templates[]` was removed. The `IRunTemplate` describe
 * block now uses `GenerationRunTemplate` — the first-class replacement
 * for generation templates. The `IReplayTemplate` describe block now
 * uses `ReplayRunTemplate`. Field names and defaults are unchanged.
 */
import { describe, it, expect } from 'vitest'
import { ReplayRunTemplate, GenerationRunTemplate } from '@server/db/models/RunTemplate.js'

describe('GenerationRunTemplate — report-flag schema defaults', () => {
  function makeTemplate(input: Record<string, unknown> = {}) {
    return new GenerationRunTemplate({
      workspaceId: 'ws-1',
      name: 'Default',
      isDefault: true,
      ...input,
    })
  }

  it('declares both report fields on the GenerationRunTemplate schema as booleans', () => {
    const tmpl = makeTemplate()
    expect(typeof tmpl.reportConsoleErrors).toBe('boolean')
    expect(typeof tmpl.reportNetworkErrors).toBe('boolean')
  })

  it('defaults reportConsoleErrors to FALSE when omitted (opt-in)', () => {
    expect(makeTemplate().reportConsoleErrors).toBe(false)
  })

  it('defaults reportNetworkErrors to FALSE when omitted (opt-in)', () => {
    expect(makeTemplate().reportNetworkErrors).toBe(false)
  })

  it('preserves explicit true values (a template that opted in)', () => {
    const t = makeTemplate({ reportConsoleErrors: true, reportNetworkErrors: true })
    expect(t.reportConsoleErrors).toBe(true)
    expect(t.reportNetworkErrors).toBe(true)
  })

  it('the two flags are independent — turning one on does not affect the other', () => {
    const a = makeTemplate({ reportConsoleErrors: true })
    expect(a.reportConsoleErrors).toBe(true)
    expect(a.reportNetworkErrors).toBe(false) // default still applies
    const b = makeTemplate({ reportNetworkErrors: true })
    expect(b.reportConsoleErrors).toBe(false) // default still applies
    expect(b.reportNetworkErrors).toBe(true)
  })
})

describe('ReplayRunTemplate — report-flag schema defaults', () => {
  function makeReplay(input: Record<string, unknown> = {}) {
    return new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
      ...input,
    })
  }

  it('declares both report fields on the schema as booleans', () => {
    const consolePath = ReplayRunTemplate.schema.path('reportConsoleErrors')
    expect(consolePath).toBeDefined()
    expect(consolePath.instance).toBe('Boolean')

    const networkPath = ReplayRunTemplate.schema.path('reportNetworkErrors')
    expect(networkPath).toBeDefined()
    expect(networkPath.instance).toBe('Boolean')
  })

  it('defaults reportConsoleErrors to FALSE when omitted (opt-in)', () => {
    expect(makeReplay().reportConsoleErrors).toBe(false)
  })

  it('defaults reportNetworkErrors to FALSE when omitted (opt-in)', () => {
    expect(makeReplay().reportNetworkErrors).toBe(false)
  })

  it('preserves explicit false values', () => {
    const t = makeReplay({ reportConsoleErrors: false, reportNetworkErrors: false })
    expect(t.reportConsoleErrors).toBe(false)
    expect(t.reportNetworkErrors).toBe(false)
  })

  it('captureTrace default is unchanged at "on-failure" — regression tripwire', () => {
    // The two new flag additions sit on the schema alongside
    // captureTrace; defense-in-depth that adding them didn't perturb
    // the existing default.
    expect(makeReplay().captureTrace).toBe('on-failure')
  })
})
