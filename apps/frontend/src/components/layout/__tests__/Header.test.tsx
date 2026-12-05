/**
 * nextPathOnVariantChange — pure helper used by the Header's
 * app/variant dropdown to decide whether to push a new URL when
 * the user picks a different variant.
 *
 * Pivots on whether the user is currently on a variant-scoped page
 * (where the variantId is in the URL). On variant-scoped URLs we
 * redirect; everywhere else we leave navigation alone and let
 * context state drive the view.
 *
 * Workspace id is derived from `currentPath` so a mid-transition
 * context vs URL mismatch can't navigate to the wrong workspace.
 * Search params are preserved (minus `run`, which is a per-run
 * selection that belongs to the OLD variant).
 */
import { describe, expect, it } from 'vitest'

const { nextPathOnVariantChange } = await import('../Header.js')

describe('nextPathOnVariantChange', () => {
  it('redirects to the new variant dashboard when on a variant-scoped URL', () => {
    expect(
      nextPathOnVariantChange(
        '/workspaces/ws-1/variants/v-old/dashboard',
        '',
        'v-new',
      ),
    ).toBe('/workspaces/ws-1/variants/v-new/dashboard')
  })

  it('redirects to the new variant dashboard from a run-detail URL (drops the runId)', () => {
    // The runId belonged to the old variant, so preserving it would
    // navigate to a meaningless page on the new variant.
    expect(
      nextPathOnVariantChange(
        '/workspaces/ws-1/variants/v-old/runs/r-123',
        '',
        'v-new',
      ),
    ).toBe('/workspaces/ws-1/variants/v-new/dashboard')
  })

  it('returns null when not on a variant-scoped URL', () => {
    expect(
      nextPathOnVariantChange('/workspaces/ws-1/runner', '', 'v-new'),
    ).toBeNull()
    expect(
      nextPathOnVariantChange('/workspaces/ws-1/results', '', 'v-new'),
    ).toBeNull()
    expect(
      nextPathOnVariantChange('/account', '', 'v-new'),
    ).toBeNull()
  })

  it('bounces to /reports when the dropdown clears the variant (app-only selection)', () => {
    expect(
      nextPathOnVariantChange(
        '/workspaces/ws-1/variants/v-old/dashboard',
        '',
        '',
      ),
    ).toBe('/workspaces/ws-1/reports')
  })

  it('preserves window / runType filters through the variant switch', () => {
    // The dashboard's filter state lives in search params; resetting
    // those on every dropdown change would be a UX regression.
    expect(
      nextPathOnVariantChange(
        '/workspaces/ws-1/variants/v-old/dashboard',
        '?window=7d&runType=all',
        'v-new',
      ),
    ).toBe('/workspaces/ws-1/variants/v-new/dashboard?window=7d&runType=all')
  })

  it('drops the run param when switching variants', () => {
    // `run` is a selected-cell pointer that names a runId on the
    // OLD variant — meaningless after the switch. Drop it but keep
    // the rest.
    expect(
      nextPathOnVariantChange(
        '/workspaces/ws-1/variants/v-old/dashboard',
        '?window=7d&run=r-old&runType=replay',
        'v-new',
      ),
    ).toBe('/workspaces/ws-1/variants/v-new/dashboard?window=7d&runType=replay')
  })

  it('uses the workspace id from the URL, not a context override', () => {
    // The path's workspace id is the source of truth; this guards
    // against a mid-transition redirect to the wrong workspace if
    // the context's workspaceId is briefly stale.
    expect(
      nextPathOnVariantChange(
        '/workspaces/ws-actually-on/variants/v-old/dashboard',
        '',
        'v-new',
      ),
    ).toBe('/workspaces/ws-actually-on/variants/v-new/dashboard')
  })
})
