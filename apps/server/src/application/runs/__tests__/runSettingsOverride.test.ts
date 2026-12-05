/**
 * Settings sent for one run are used and not saved.
 *
 * This is the whole promise of the Run button in a run-settings dialog, and
 * it has two halves that fail differently. "Used" fails loudly — the run
 * behaves the way the screen did not say. "Not saved" fails silently, and
 * is the one per-call settings were once removed to prevent: the operator runs
 * once with a longer timeout and every future run quietly inherits it.
 */
import { describe, expect, it } from 'vitest'

import {
  applyRunSettingsOverride,
  RUN_SETTINGS_NOT_OVERRIDABLE,
  TriggerInputError,
} from '../buildRunRequest.js'
import type { AnyRunTemplate } from '@server/domain/runTemplates/runTemplateRepository.js'

/** A saved manual replay template — the row a Run button starts from. */
function manualTemplate(extra: Record<string, unknown> = {}): AnyRunTemplate {
  return {
    _id: 'template-1',
    kind: 'replay',
    pool: 'manual',
    workspaceId: 'ws-1',
    variantId: 'variant-1',
    applicationId: 'app-1',
    name: 'Default Replay',
    isDefault: true,
    playwrightTimeout: 10_000,
    healOnFailure: false,
    browser: 'chromium',
    ...extra,
  } as unknown as AnyRunTemplate
}

describe('applyRunSettingsOverride', () => {
  it('returns the stored template untouched when nothing was changed', () => {
    const stored = manualTemplate()
    expect(applyRunSettingsOverride(stored, undefined)).toBe(stored)
    expect(applyRunSettingsOverride(stored, {})).toBe(stored)
  })

  it('uses the changed values for the run', () => {
    const resolved = applyRunSettingsOverride(manualTemplate(), {
      playwrightTimeout: 45_000,
      healOnFailure: true,
    }) as unknown as Record<string, unknown>

    expect(resolved.playwrightTimeout).toBe(45_000)
    expect(resolved.healOnFailure).toBe(true)
    // Untouched fields still come from what was saved.
    expect(resolved.browser).toBe('chromium')
  })

  it('leaves the stored template exactly as it was', () => {
    const stored = manualTemplate()
    applyRunSettingsOverride(stored, { playwrightTimeout: 45_000, healOnFailure: true })

    // The object the caller loaded is not the object the run uses. If these
    // were the same reference the "nothing is saved" promise would rest on
    // nobody downstream calling `.save()` — which is not a promise at all.
    expect((stored as unknown as Record<string, unknown>).playwrightTimeout).toBe(10_000)
    expect((stored as unknown as Record<string, unknown>).healOnFailure).toBe(false)
  })

  it('refuses changes to a template the scheduler or CI owns', () => {
    for (const pool of ['scheduler', 'ci'] as const) {
      expect(() =>
        applyRunSettingsOverride(manualTemplate({ pool }), { playwrightTimeout: 45_000 }),
      ).toThrow(TriggerInputError)
    }
  })

  it('answers 400, not a silent drop, when it cannot honor the change', () => {
    try {
      applyRunSettingsOverride(manualTemplate({ pool: 'scheduler' }), { healOnFailure: true })
      throw new Error('expected a rejection')
    } catch (err) {
      expect(err).toBeInstanceOf(TriggerInputError)
      expect((err as TriggerInputError).httpStatus).toBe(400)
      // Plain language: what the operator can and cannot do, no field names.
      expect((err as TriggerInputError).message).toContain('start yourself')
    }
  })

  it('refuses every field that says which template this is', () => {
    for (const field of RUN_SETTINGS_NOT_OVERRIDABLE) {
      expect(() =>
        applyRunSettingsOverride(manualTemplate(), { [field]: 'anything' }),
      ).toThrow(TriggerInputError)
    }
  })

  it('keeps the field name out of what the operator reads', () => {
    // The message goes straight into a toast. `variantId` means nothing to
    // the person reading it, and a contributor can still find it in detail.
    try {
      applyRunSettingsOverride(manualTemplate(), { variantId: 'v-2' })
    } catch (err) {
      const e = err as TriggerInputError
      expect(e.message).not.toContain('variantId')
      expect(e.detail).toMatchObject({ field: 'variantId' })
    }
  })

  it('refuses a number sent as something else', () => {
    // Nothing between the browser and here validates a request body, so a
    // string timeout would travel into the browser config and come back as
    // a run that failed for a reason having nothing to do with the tests.
    for (const bad of ['45000', [45_000], null, NaN, -1]) {
      expect(() =>
        applyRunSettingsOverride(manualTemplate(), { playwrightTimeout: bad }),
      ).toThrow(TriggerInputError)
    }
    // The message names the setting the way the screen does.
    try {
      applyRunSettingsOverride(manualTemplate(), { playwrightTimeout: '45000' })
    } catch (err) {
      expect((err as TriggerInputError).message).toContain('time limit per test')
      expect((err as TriggerInputError).detail).toMatchObject({ field: 'playwrightTimeout' })
    }
  })

  it('refuses a browser action limit under its 10-second floor, as a saved one would be', () => {
    const generation = manualTemplate({ kind: 'generation', playwrightTimeout: 180_000 })
    for (const short of [0, 5_000, 9_999]) {
      expect(() => applyRunSettingsOverride(generation, { browserStepTimeout: short })).toThrow(TriggerInputError)
    }
    try {
      applyRunSettingsOverride(generation, { browserStepTimeout: 5_000 })
    } catch (err) {
      expect((err as TriggerInputError).message).toBe('the time limit per browser action has to be at least 10 seconds.')
      expect((err as TriggerInputError).detail).toMatchObject({ field: 'browserStepTimeout' })
    }
    const ok = applyRunSettingsOverride(generation, { browserStepTimeout: 10_000 }) as unknown as Record<string, unknown>
    expect(ok.browserStepTimeout).toBe(10_000)
  })

  it('refuses a setting sent in a different shape than the one stored', () => {
    // Checked against what is saved rather than a hand-kept list of every
    // field, so this stays right as settings are added.
    expect(() =>
      applyRunSettingsOverride(manualTemplate(), { healOnFailure: 'yes' }),
    ).toThrow(TriggerInputError)
    expect(() =>
      applyRunSettingsOverride(manualTemplate({ testCaseIds: ['a'] }), { testCaseIds: 'a' }),
    ).toThrow(TriggerInputError)
    // The right shape still goes through.
    expect(() =>
      applyRunSettingsOverride(manualTemplate(), { healOnFailure: true }),
    ).not.toThrow()
  })

  it('carries a scope onto a resume template, which has no such saved field', () => {
    // "Write this test" is the only source of this: resume settings have no
    // testCaseIds in their schema and never will, because a saved resume
    // means "finish whatever is unfinished". The override is how one test
    // gets named, so the merge has to carry a field the stored row lacks.
    const resumeTemplate = manualTemplate({ kind: 'resume', testCaseIds: undefined })
    const resolved = applyRunSettingsOverride(resumeTemplate, {
      testCaseIds: ['tc-1'],
    }) as unknown as Record<string, unknown>

    expect(resolved.testCaseIds).toEqual(['tc-1'])
    // And the stored row still has none, so the next resume is unscoped.
    expect((resumeTemplate as unknown as Record<string, unknown>).testCaseIds).toBeUndefined()
  })

  it('refuses a list of tests sent as anything but a list', () => {
    // The shape check compares against what is stored, and a resume
    // template has no testCaseIds by design — so this field had nothing to
    // compare against on the one path most likely to send it. A string
    // reached the resume branch and threw there, turning a bad request
    // into a 500 rather than the 400 the contract promises.
    const resumeTemplate = manualTemplate({ kind: 'resume', testCaseIds: undefined })
    for (const bad of ['tc-1', 42, { 0: 'tc-1' }, ['tc-1', ''], ['tc-1', 7]]) {
      expect(() =>
        applyRunSettingsOverride(resumeTemplate, { testCaseIds: bad }),
      ).toThrow(TriggerInputError)
    }
    // A real list still goes through.
    expect(() =>
      applyRunSettingsOverride(resumeTemplate, { testCaseIds: ['tc-1'] }),
    ).not.toThrow()
  })

  it('refuses a phase list sent as anything but a list', () => {
    // Same hole as testCaseIds: a fresh resume template leaves phaseFilter
    // unset, so the compare-against-stored check has nothing to compare
    // and a malformed value would travel into the run's phase list.
    const resumeTemplate = manualTemplate({ kind: 'resume', phaseFilter: undefined })
    for (const bad of ['heal', 7, ['execute', 3]]) {
      expect(() =>
        applyRunSettingsOverride(resumeTemplate, { phaseFilter: bad }),
      ).toThrow(TriggerInputError)
    }
    expect(() =>
      applyRunSettingsOverride(resumeTemplate, { phaseFilter: ['execute', 'heal'] }),
    ).not.toThrow()
  })

  it('will not let a run reach another workspace or variant', () => {
    // The one that matters most: a settings override that could restate
    // `variantId` would be a way to run against somebody else's app.
    expect(() =>
      applyRunSettingsOverride(manualTemplate(), { variantId: 'someone-elses-variant' }),
    ).toThrow(TriggerInputError)
    expect(() =>
      applyRunSettingsOverride(manualTemplate(), { workspaceId: 'ws-2' }),
    ).toThrow(TriggerInputError)
  })

  describe('capture choices sent for one run', () => {
    it('accepts the three Video capture choices, on a template saved before the setting', () => {
      // The stored row has no captureVideo, so only the by-name check guards it.
      for (const choice of ['off', 'on-failure', 'always']) {
        const resolved = applyRunSettingsOverride(manualTemplate(), { captureVideo: choice }) as unknown as Record<string, unknown>
        expect(resolved.captureVideo).toBe(choice)
      }
    })

    it('refuses a blank, null or unknown capture choice', () => {
      for (const key of ['captureVideo', 'captureTrace', 'captureScreenshot']) {
        for (const bad of ['', null, 'sometimes', 'retain-on-failure', true]) {
          let caught: unknown
          try {
            applyRunSettingsOverride(manualTemplate({ captureTrace: 'on-failure' }), { [key]: bad })
          } catch (e) {
            caught = e
          }
          expect(caught, `${key}=${String(bad)}`).toBeInstanceOf(TriggerInputError)
          expect((caught as TriggerInputError).httpStatus).toBe(400)
          expect((caught as TriggerInputError).detail).toMatchObject({ field: key })
        }
      }
    })

    it('names the setting in plain words', () => {
      expect(() => applyRunSettingsOverride(manualTemplate(), { captureVideo: 'sometimes' }))
        .toThrow('Video capture has to be Off, On failure or Always.')
    })
  })
})
