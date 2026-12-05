/**
 * ReplayRunTemplate schema tests — captureScreenshot default
 * and assertionTimeout default.
 *
 * Migrated from testing the old standalone `ReplayTemplate` model to
 * the new `ReplayRunTemplate` discriminator under the unified
 * `RunTemplate` base. The schema
 * fields and defaults are carried forward verbatim; only the import
 * path and model name changed.
 *
 * captureScreenshot contract:
 * `captureScreenshot` is a tri-state with
 * a Mongoose schema-level default of `'on-failure'`. That default is
 * the migration path for existing replay template docs that predate
 * the field — they read as `'on-failure'` at hydration time without
 * a Mongo migration.
 *
 * assertionTimeout contract:
 * `assertionTimeout` carries a Mongoose schema-level default of 5000
 * (matching Playwright's own built-in default). Legacy replay docs
 * read as 5000 at hydration time without a Mongo migration.
 */
import { describe, it, expect } from 'vitest'
import { ReplayRunTemplate } from '@server/db/models/RunTemplate.js'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from '@server/domain/runTemplates/timeoutDefaults.js'

describe('ReplayRunTemplate — captureScreenshot schema default', () => {
  it('declares captureScreenshot on the schema', () => {
    const path = ReplayRunTemplate.schema.path('captureScreenshot')
    expect(path).toBeDefined()
    expect(path.instance).toBe('String')
  })

  it("defaults captureScreenshot to 'on-failure' on a fresh document (migration path for legacy docs)", () => {
    // Mongoose applies schema-level defaults on instantiation when the
    // field is missing from the input. A `findById().lean()` read of a
    // legacy doc (created before the field existed) hydrates the field
    // the same way IF the `defaults: true` lean option is set — which
    // is why the dispatcher also has a defense-in-depth coalesce. The
    // primary migration path is the schema default; this test pins it.
    const doc = new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
    })
    expect(doc.captureScreenshot).toBe('on-failure')
  })

  it("captureTrace default is unchanged at 'on-failure'", () => {
    // Regression tripwire: the captureTrace default must not flip as a
    // side effect of the captureScreenshot addition.
    const doc = new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
    })
    expect(doc.captureTrace).toBe('on-failure')
  })

  it('rejects invalid captureScreenshot values via the enum', () => {
    // Cast through `any` because Mongoose's `new` constructor accepts a
    // loose plain object; the enum is enforced at validateSync time, not
    // by the TS interface (the field is typed as a string union, not a
    // branded enum). We're exercising the runtime guard, not the type.
    const doc = new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
      captureScreenshot: 'bogus',
    } as any)
    const validation = doc.validateSync()
    expect(validation?.errors?.captureScreenshot).toBeDefined()
  })

  it('accepts every valid captureScreenshot tri-state value', () => {
    for (const v of ['off', 'on-failure', 'always'] as const) {
      const doc = new ReplayRunTemplate({
        workspaceId: 'ws-1',
        variantId: 'v-1',
        name: 'test',
        captureScreenshot: v,
      })
      expect(doc.captureScreenshot).toBe(v)
      expect(doc.validateSync()?.errors?.captureScreenshot).toBeUndefined()
    }
  })
})

describe('ReplayRunTemplate — assertionTimeout schema default', () => {
  // `assertionTimeout` has a Mongoose
  // schema-level default of 5000 (matching Playwright's own
  // built-in default). That default is the migration path for
  // existing replay template docs — they read as 5000 at
  // hydration time without a Mongo migration, and the generated
  // playwright.config emits `expect: { timeout: 5000 }`, which
  // is byte-equivalent to Playwright's default behavior.
  it('declares assertionTimeout on the schema as a Number', () => {
    const path = ReplayRunTemplate.schema.path('assertionTimeout')
    expect(path).toBeDefined()
    expect(path.instance).toBe('Number')
  })

  it('defaults assertionTimeout to 5000 on a fresh document (migration path for legacy docs)', () => {
    const doc = new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
    })
    expect(doc.assertionTimeout).toBe(5000)
  })

  it('round-trips an explicit assertionTimeout value', () => {
    const doc = new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
      assertionTimeout: 15000,
    })
    expect(doc.assertionTimeout).toBe(15000)
    expect(doc.validateSync()?.errors?.assertionTimeout).toBeUndefined()
  })

  it('playwrightTimeout (per-test budget) is a separate knob from assertionTimeout', () => {
    // Regression tripwire: the assertion-timeout knob is a SECOND
    // timeout, not a replacement for the existing per-test
    // budget. Both must coexist with their own defaults.
    //
    // The per-test budget was raised and moved behind a shared
    // constant, so this asserts the constant rather than a literal —
    // the tripwire is that the two remain DISTINCT, not that either
    // holds a particular number forever.
    const doc = new ReplayRunTemplate({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      name: 'test',
    })
    expect(doc.playwrightTimeout).toBe(DEFAULT_PLAYWRIGHT_TIMEOUT_MS)
    expect(doc.assertionTimeout).toBe(5000)
    expect(doc.playwrightTimeout).not.toBe(doc.assertionTimeout)
  })
})
