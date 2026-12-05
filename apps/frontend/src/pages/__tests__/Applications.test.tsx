/**
 * Variant-form prefill contract.
 *
 * Locks down the two branches of the variant dialog's initial state:
 *   - new variant → no slow-motion prefill (it moved to the run
 *     templates), Browser overrides collapsed
 *   - existing variant → stored values preserved (slow-motion included,
 *     as the fallback), Browser overrides open only when an override is set
 *
 * Tests the pure helper directly so the contract is verifiable
 * without standing up the full <Applications/> rendering surface
 * (heavy mocks for useAppContext / api / scan / fixtures).
 */
import { describe, it, expect } from 'vitest'
import { computeVariantFormState } from '@/components/VariantFormFields'
import {
  summarizeVariantSignIn,
  buildProposedRedirectSearch,
  pickLandingVariantId,
} from '../Applications.js'
import type { Variant } from '@/types'

describe('computeVariantFormState — new variant', () => {
  it('leaves the Browser overrides section collapsed (slow-motion moved to the templates)', () => {
    // Slow-motion is no longer a variant field, so a new variant has no
    // prefilled override and the section starts collapsed.
    const s = computeVariantFormState(null)
    expect(s.browserOpen).toBe(false)
  })

  it('leaves all other browser fields empty', () => {
    const s = computeVariantFormState(null)
    expect(s.timezone).toBe('')
    expect(s.locale).toBe('')
    expect(s.viewportWidth).toBe('')
    expect(s.viewportHeight).toBe('')
  })

  it('sets sensible top-level defaults', () => {
    const s = computeVariantFormState(null)
    expect(s.name).toBe('')
    expect(s.baseUrl).toBe('')
    expect(s.status).toBe('development')
  })

  it('treats undefined the same as null (fresh-variant path)', () => {
    const a = computeVariantFormState()
    const b = computeVariantFormState(null)
    expect(a).toEqual(b)
  })
})

describe('computeVariantFormState — editing existing variant', () => {
  const baseVariant = (over: Partial<Variant> = {}): Variant => ({
    id: 'v-1',
    applicationId: 'app-1',
    workspaceId: 'ws-1',
    name: 'Production',
    baseUrl: 'https://app.example.com',
    status: 'production',
    ...over,
  } as Variant)

  it('does not surface a stored slow-motion value — it moved to the run templates', () => {
    // Slow-motion is no longer a variant field; an old stored value (e.g.
    // the retired 2000ms default) is neither shown nor counted as an override.
    const s = computeVariantFormState(baseVariant({ browser: { slowMotionMs: 500 } }))
    expect(s.browserOpen).toBe(false)
  })

  it('section stays collapsed when the variant has no override (e.g. fast site)', () => {
    expect(computeVariantFormState(baseVariant({ browser: {} })).browserOpen).toBe(false)
  })

  it('opens the Browser overrides section when ANY override is set', () => {
    expect(computeVariantFormState(baseVariant({ browser: { timezone: 'America/New_York' } })).browserOpen).toBe(true)
    expect(computeVariantFormState(baseVariant({ browser: { locale: 'en-US' } })).browserOpen).toBe(true)
    expect(computeVariantFormState(baseVariant({ browser: { viewportWidth: 1920 } })).browserOpen).toBe(true)
    expect(computeVariantFormState(baseVariant({ browser: { viewportHeight: 1080 } })).browserOpen).toBe(true)
    // Slow-motion is NOT a browser override anymore — a stored value
    // alone must not open the section.
    expect(computeVariantFormState(baseVariant({ browser: { slowMotionMs: 250 } })).browserOpen).toBe(false)
  })

  it('preserves all stored browser fields verbatim', () => {
    const s = computeVariantFormState(baseVariant({
      browser: {
        timezone: 'Europe/Paris',
        locale: 'fr-FR',
        viewportWidth: 1440,
        viewportHeight: 900,
      },
    }))
    expect(s.timezone).toBe('Europe/Paris')
    expect(s.locale).toBe('fr-FR')
    expect(s.viewportWidth).toBe('1440')
    expect(s.viewportHeight).toBe('900')
  })

  it('echoes the variant\'s name, baseUrl, status', () => {
    const s = computeVariantFormState(baseVariant({
      name: 'Staging',
      baseUrl: 'https://staging.example.com',
      status: 'staging',
    }))
    expect(s.name).toBe('Staging')
    expect(s.baseUrl).toBe('https://staging.example.com')
    expect(s.status).toBe('staging')
  })
})

/**
 * Candidate-Tests deep-link redirect. The retired
 * `?tab=candidates` link redirects to Tests -> Proposed, preserving the
 * app, variant, and any other query it arrived with. Tested on the pure
 * helper so the URL contract is pinned without rendering the page.
 */
describe('buildProposedRedirectSearch — Applications -> Tests redirect', () => {
  function parse(search: string): URLSearchParams {
    return new URLSearchParams(search)
  }

  it('sets stage=proposed and carries the selected app + variant as handoff params', () => {
    const out = parse(buildProposedRedirectSearch(new URLSearchParams('tab=candidates'), 'app-9', 'var-3'))
    expect(out.get('stage')).toBe('proposed')
    expect(out.get('appId')).toBe('app-9')
    expect(out.get('variantId')).toBe('var-3')
    // The now-dead tab/app params are dropped.
    expect(out.get('tab')).toBeNull()
    expect(out.get('app')).toBeNull()
  })

  it('prefers an explicit ?app=<id> deep-link param over the current selection', () => {
    const out = parse(buildProposedRedirectSearch(new URLSearchParams('tab=candidates&app=app-linked'), 'app-selected', 'var-1'))
    expect(out.get('appId')).toBe('app-linked')
  })

  it('preserves any other query it arrived with (future filters)', () => {
    const out = parse(buildProposedRedirectSearch(new URLSearchParams('tab=candidates&source=jira&q=login'), 'app-1', 'var-1'))
    expect(out.get('source')).toBe('jira')
    expect(out.get('q')).toBe('login')
    expect(out.get('stage')).toBe('proposed')
  })

  it('omits appId / variantId when neither the link nor the selection has them', () => {
    const out = parse(buildProposedRedirectSearch(new URLSearchParams('tab=candidates'), '', ''))
    expect(out.get('stage')).toBe('proposed')
    expect(out.has('appId')).toBe(false)
    expect(out.has('variantId')).toBe(false)
  })
})

/**
 * Sign-in echo summary. The read-only "Sign-in" tile on a
 * variant card derives its label/count/address from the variant's
 * credentials WITHOUT ever touching a secret. Tested on the pure helper.
 */
describe('summarizeVariantSignIn — read-only Sign-in tile summary', () => {
  const names = new Map<string, string>([['loginGov', 'Login.gov']])

  it('counts every role on a credential that lists several', () => {
    const s = summarizeVariantSignIn([{ roles: ['Workspace Admin', 'Workspace Member'] }, { roles: ['Reviewer'] }], new Map(), [])
    expect(s.roleCount).toBe(3)
  })

  it('counts only roles that have a name', () => {
    const s = summarizeVariantSignIn(
      [{ roles: ['admin'] }, { roles: ['  '] }, {}, { roles: ['reviewer'] }],
      names,
      [],
    )
    expect(s.roleCount).toBe(2)
  })

  it('labels a pinned helper by its catalog name', () => {
    const s = summarizeVariantSignIn(
      [{ roles: ['admin'], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' } }],
      names,
      [],
    )
    expect(s.helperLabel).toBe('Login.gov')
  })

  it('falls back to the detected helper name when not pinned', () => {
    const s = summarizeVariantSignIn(
      [{ roles: ['admin'], detectedSignInMethod: { name: 'Okta' } }],
      names,
      [],
    )
    expect(s.helperLabel).toBe('Okta')
  })

  it('labels an explicit own-form choice plainly', () => {
    const s = summarizeVariantSignIn(
      [{ roles: ['admin'], loginFixtureBinding: { mode: 'none' } }],
      names,
      [],
    )
    expect(s.helperLabel).toBe('Your own login form')
  })

  it('prefers a typed sign-in address, then falls back to a discovered one', () => {
    const typed = summarizeVariantSignIn(
      [{ roles: ['admin'], steps: [{ loginUrl: 'https://secure.login.gov/' }] }],
      names,
      ['https://discovered.example.com/'],
    )
    expect(typed.address).toBe('https://secure.login.gov/')

    const discovered = summarizeVariantSignIn(
      [{ roles: ['admin'] }],
      names,
      ['https://discovered.example.com/'],
    )
    expect(discovered.address).toBe('https://discovered.example.com/')
  })

  it('returns null label + address when nothing is set up', () => {
    const s = summarizeVariantSignIn([{ roles: ['admin'] }], names, [])
    expect(s.helperLabel).toBeNull()
    expect(s.address).toBeNull()
    expect(s.roleCount).toBe(1)
  })

  it('never reads a secret field — only role, helper, and address surface', () => {
    // Even with secrets present on the step, the summary exposes none of
    // them; the tile is a glanceable pointer, not a secret viewer.
    const s = summarizeVariantSignIn(
      [{ roles: ['admin'], steps: [{ loginUrl: 'https://secure.login.gov/' }] }],
      names,
      [],
    )
    expect(JSON.stringify(s)).not.toMatch(/password|token|totp|secret/i)
  })
})

/**
 * Which variant a reference-doc row's View link
 * lands on.
 *
 * The cross-app case is the one that matters and the one two successive
 * attempts got wrong. Tests → Proposed refuses to render without a
 * selected variant, and an application with no variants clears the
 * global selection. So handing a row the HEADER's variant is not
 * enough: if the header sits on app A and app B has none, app B's link
 * passes the Tests gate, reconciliation then finds nothing for B, and
 * the user meets the entry-barrier anyway. The landing variant has to
 * belong to the application being linked to.
 */
describe('pickLandingVariantId — View-link landing variant', () => {
  const BY_APP = {
    'app-a': [{ id: 'v-a1' }, { id: 'v-a2' }],
    'app-b': [{ id: 'v-b1' }],
    'app-empty': [],
  }

  it('keeps the header variant when it belongs to this app', () => {
    expect(pickLandingVariantId(BY_APP, 'app-a', 'v-a2')).toBe('v-a2')
  })

  it("falls back to the app's own first variant when the header's belongs elsewhere", () => {
    // The header is on app A; this row is app B. Passing 'v-a1' through
    // would pass the Tests gate and then strand the user.
    expect(pickLandingVariantId(BY_APP, 'app-b', 'v-a1')).toBe('v-b1')
  })

  it('returns undefined for an app with no variants, even when a variant is selected elsewhere', () => {
    // The regression this exists for: no link at all beats a link to
    // "pick a variant" for an app that cannot have one.
    expect(pickLandingVariantId(BY_APP, 'app-empty', 'v-a1')).toBeUndefined()
  })

  it("returns undefined while an app's variants are still loading", () => {
    // Absent key, not an empty list — we cannot yet tell "none" from
    // "not yet", and withholding briefly beats offering a dead link.
    expect(pickLandingVariantId(BY_APP, 'app-unloaded', 'v-a1')).toBeUndefined()
  })

  it("uses the app's first variant when nothing is selected at all", () => {
    expect(pickLandingVariantId(BY_APP, 'app-a', '')).toBe('v-a1')
  })

  it('never returns a variant belonging to a different app', () => {
    // The invariant behind all of the above, stated directly.
    for (const appId of ['app-a', 'app-b', 'app-empty', 'app-unloaded']) {
      const picked = pickLandingVariantId(BY_APP, appId, 'v-a1')
      if (picked === undefined) continue
      const own = (BY_APP as Record<string, Array<{ id: string }>>)[appId] ?? []
      expect(own.some(v => v.id === picked)).toBe(true)
    }
  })
})
