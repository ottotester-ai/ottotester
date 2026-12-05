/**
 * Schema-default tests for the per-assertion polling timeout.
 *
 * Both `IReplayRunTemplate` and `IGenerationRunTemplate` gained
 * `assertionTimeout?: number`. Default 5000 on the schema so legacy
 * rows that predate the field hydrate as the same value Playwright
 * would have used by default — `expect: { timeout: 5000 }` in the
 * generated `playwright.config.ts` is byte-equivalent to Playwright's
 * own built-in default. No Mongo migration needed.
 *
 * Migration note: the old embedded `IRunTemplate` sub-schema on
 * `Application.templates[]` was removed. The tests that exercised that
 * path via `new Application({ templates: [...] })` now use
 * `GenerationRunTemplate` — the first-class replacement for generation
 * templates. The lean-read contract block is unchanged in semantics.
 *
 * Two contracts under test:
 *
 *   1. HYDRATED reads (`new ReplayRunTemplate(...)` /
 *      `new GenerationRunTemplate(...)`) — Mongoose applies the schema
 *      default and `assertionTimeout` surfaces as 5000 for legacy docs.
 *      The first two describe blocks cover this path.
 *
 *   2. LEAN reads (`findById().lean()` — the dispatcher path) —
 *      Mongoose does NOT apply schema defaults, so legacy docs surface
 *      with `assertionTimeout === undefined`. The system stays correct
 *      because the generator treats undefined as the omit path
 *      (Playwright's built-in 5000 default applies at runtime). The
 *      third describe block pins this contract and demonstrates the
 *      `?? 5000` coalesce pattern future read sites should use when
 *      doing arithmetic on the value.
 *
 * `ReplayTemplate.test.ts` covers the ReplayRunTemplate defaults in
 * more depth. This file covers GenerationRunTemplate parity.
 */
import { describe, it, expect } from 'vitest'
import { ReplayRunTemplate, GenerationRunTemplate } from '@server/db/models/RunTemplate.js'
import type { IReplayRunTemplate } from '@server/db/models/RunTemplate.js'
import { generatePlaywrightConfig } from '@server/infrastructure/playwright/configGenerator.js'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from '@server/domain/runTemplates/timeoutDefaults.js'

describe('GenerationRunTemplate — assertionTimeout schema default', () => {
  function makeTemplate(input: Record<string, unknown> = {}) {
    return new GenerationRunTemplate({
      workspaceId: 'ws-1',
      name: 'Default',
      isDefault: true,
      ...input,
    })
  }

  it('declares assertionTimeout on the GenerationRunTemplate schema', () => {
    const tmpl = makeTemplate()
    expect(typeof tmpl.assertionTimeout).toBe('number')
  })

  it('defaults assertionTimeout to 5000 when omitted (legacy-doc migration path)', () => {
    // 5000 matches Playwright's own built-in default for expect()
    // polling, so a GenerationRunTemplate doc that predates the field reads
    // back with the same effective behavior in the rendered playwright
    // config without a Mongo migration.
    expect(makeTemplate().assertionTimeout).toBe(5000)
  })

  it('preserves an explicit value', () => {
    const t = makeTemplate({ assertionTimeout: 12000 })
    expect(t.assertionTimeout).toBe(12000)
  })

  it('playwrightTimeout (per-test budget) is a separate knob from assertionTimeout', () => {
    // Regression tripwire: assertionTimeout is a SECOND timeout knob,
    // not a replacement for the existing per-test budget. Both must
    // coexist with their own defaults.
    //
    // The per-test budget was raised and moved behind a shared
    // constant, so this asserts the constant rather than a literal.
    // The two happened to share the value 5000 before that, which is
    // exactly what made them easy to confuse — they are now visibly
    // distinct knobs.
    const t = makeTemplate()
    expect(t.playwrightTimeout).toBe(DEFAULT_PLAYWRIGHT_TIMEOUT_MS)
    expect(t.assertionTimeout).toBe(5000)
    expect(t.playwrightTimeout).not.toBe(t.assertionTimeout)
  })
})

describe('ReplayRunTemplate — assertionTimeout schema default', () => {
  function makeReplay(input: Record<string, unknown> = {}) {
    return new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
      ...input,
    })
  }

  it('defaults assertionTimeout to 5000 when omitted', () => {
    expect(makeReplay().assertionTimeout).toBe(5000)
  })

  it('preserves an explicit value', () => {
    const t = makeReplay({ assertionTimeout: 12000 })
    expect(t.assertionTimeout).toBe(12000)
  })
})

describe('assertionTimeout — lean-read contract', () => {
  // The scheduler / dispatcher reads templates via `.lean()`
  // (see `runTemplateRepository.findById`). Mongoose schema defaults
  // are applied during HYDRATION; lean reads return raw BSON and
  // skip defaults entirely. So a legacy doc that lacks
  // `assertionTimeout` on disk surfaces with `undefined` on the
  // lean path — NOT with 5000 as the hydrated path would.
  //
  // The system stays correct because downstream is
  // undefined-tolerant: `generatePlaywrightConfig` omits the
  // `expect: { timeout: ... }` block entirely on undefined, and
  // Playwright's own 5000ms built-in default applies at runtime.
  // The two paths converge on the same effective behavior.
  //
  // These tests pin the contract so a future read site that
  // forgets to coalesce (`?? 5000`) before doing arithmetic on
  // the value gets a visible signal in CI.

  /** Shape that mirrors what `runTemplateRepository.findById().lean()`
   * returns for a legacy replay RunTemplate doc — raw object, no
   * Mongoose machinery, no schema defaults applied. */
  function leanLegacyTemplate(): IReplayRunTemplate {
    // Note: NO `assertionTimeout` key. The lean-read path returns
    // exactly this shape for docs persisted before the field existed.
    const raw: Partial<IReplayRunTemplate> = {
      _id: 't-legacy',
      kind: 'replay',
      name: 'Legacy',
      workspaceId: 'ws-1',
    }
    return raw as IReplayRunTemplate
  }

  it('lean-read of an older template surfaces assertionTimeout as undefined', () => {
    const legacy = leanLegacyTemplate()
    expect(legacy.assertionTimeout).toBeUndefined()
  })

  it('dispatcher-style passthrough does not crash and produces undefined downstream', () => {
    // Mirror the dispatcher's actual access pattern: read the field
    // off the lean object and pass it straight through to the
    // `expectTimeout` parameter on the generator. The undefined
    // value must survive without throwing.
    const legacy = leanLegacyTemplate()
    const expectTimeout = legacy.assertionTimeout // undefined-passthrough
    expect(expectTimeout).toBeUndefined()
  })

  it('generated playwright.config omits the expect block when undefined flows in from a lean read', () => {
    // End-to-end: lean read → dispatcher → orchestrator → config
    // generator. The generator MUST omit the `expect: { timeout: ... }`
    // block so Playwright's built-in 5000ms default applies. Any
    // future regression that emits `expect: { timeout: undefined }`
    // or `expect: { timeout: NaN }` would surface here.
    const legacy = leanLegacyTemplate()
    const cfg = generatePlaywrightConfig({
      baseUrl: 'https://example.com',
      expectTimeout: legacy.assertionTimeout,
    })
    expect(cfg).not.toContain('expect: { timeout:')
    expect(cfg).not.toContain('undefined')
    expect(cfg).not.toContain('NaN')
  })

  it('explicit `?? 5000` coalesce yields 5000 on the lean-read path (template for future arithmetic call sites)', () => {
    // Documents the recommended defense for any FUTURE read site
    // that needs to do arithmetic on the value (e.g. `Math.max`,
    // budget allocation). The dispatcher today does undefined-
    // passthrough; if a future feature adds a derived calculation
    // (e.g. "use 1.5x the assertion timeout for a slow project"),
    // it MUST coalesce at the read site, not rely on the schema
    // default that lean reads skip.
    const legacy = leanLegacyTemplate()
    const safeValue = legacy.assertionTimeout ?? 5000
    expect(safeValue).toBe(5000)
    // Arithmetic verification — the coalesced value is a real
    // number, not undefined / NaN.
    expect(safeValue * 1.5).toBe(7500)
  })
})
