/**
 * Variant Automation route — redirect contract.
 *
 * The standalone variant Automation page retired in this slice. Its
 * route (`/workspaces/<wid>/variants/<vid>/automation`) now redirects
 * the operator to the parent App's Integrations tab with the variant
 * pre-selected in the trigger-rules drawer. This test pins:
 *
 *   1. A direct hit on the legacy URL redirects (i.e. doesn't render
 *      a 404 / `WorkspaceRedirect` recursion) and the target URL
 *      points at the App's Integrations tab.
 *   2. The redirect URL carries `?app=<appId>&tab=integrations&variantConfig=<vid>&variantConfigKind=trigger`
 *      so the App's Integrations tab opens with the right app + tab +
 *      drawer state.
 *   3. A variant that isn't in the workspace's variant list (deleted
 *      / wrong workspace) falls back to the workspace's Applications
 *      list rather than 404'ing.
 *
 * Imports the production `VariantAutomationRedirect` directly so a
 * future drift in the redirect implementation breaks this test —
 * earlier drafts inlined a hand-replicated copy, which review flagged
 * as a risk that the test could keep passing while the real redirect
 * broke.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'

const variantsMock = vi.hoisted(() => ({
  current: [
    { id: 'v-1', applicationId: 'app-1', name: 'Production' },
  ] as Array<{ id: string; applicationId: string; name: string }>,
}))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    workspaceId: 'ws-1',
    allVariants: variantsMock.current,
  }),
}))

// Import the production redirect AFTER the mock is registered so its
// module-level resolution picks up the mocked useAppContext.
const { VariantAutomationRedirect } = await import('../pages/dashboard/VariantAutomationRedirect.js')

function AppIntegrationsProbe() {
  // Read from the router's location, not `window.location` — under a
  // MemoryRouter the latter is fixed to the initial URL while the
  // router-internal state holds the navigated-to value.
  const location = useLocation()
  const params = new URLSearchParams(location.search)
  return (
    <div
      data-testid="app-integrations-probe"
      data-app={params.get('app') ?? ''}
      data-tab={params.get('tab') ?? ''}
      data-variant-config={params.get('variantConfig') ?? ''}
      data-variant-config-kind={params.get('variantConfigKind') ?? ''}
    />
  )
}

/** Mirror of the production route shape — single workspace shell, the
 * legacy automation URL mounting the production redirect component,
 * and the App-Integrations destination probe. Both terminal branches
 * (variant found + variant missing) land on the same Applications
 * route; the probe surfaces the query string differences. */
function ProductionRouteShape() {
  return (
    <Routes>
      <Route path="/workspaces/:workspaceId">
        <Route
          path="variants/:variantId/automation"
          element={<VariantAutomationRedirect />}
        />
        <Route path="applications" element={<AppIntegrationsProbe />} />
      </Route>
    </Routes>
  )
}

describe('Variant Automation route — redirect', () => {
  it('redirects to the App Integrations tab with the right query state', () => {
    variantsMock.current = [{ id: 'v-1', applicationId: 'app-1', name: 'Production' }]
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/variants/v-1/automation']}>
        <ProductionRouteShape />
      </MemoryRouter>,
    )
    const probe = screen.getByTestId('app-integrations-probe')
    expect(probe.dataset.app).toBe('app-1')
    expect(probe.dataset.tab).toBe('integrations')
    expect(probe.dataset.variantConfig).toBe('v-1')
    expect(probe.dataset.variantConfigKind).toBe('trigger')
  })

  it('does not render any "Automation" heading at the legacy URL', () => {
    variantsMock.current = [{ id: 'v-1', applicationId: 'app-1', name: 'Production' }]
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/variants/v-1/automation']}>
        <ProductionRouteShape />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('heading', { name: /^Automation$/ })).not.toBeInTheDocument()
  })

  it('falls back to the workspace Applications list when the variant is unknown', () => {
    // Variant doesn't appear in `allVariants` — e.g. deleted between
    // page load and the redirect resolving, or a deep link from a
    // different workspace's data.
    variantsMock.current = []
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/variants/v-1/automation']}>
        <ProductionRouteShape />
      </MemoryRouter>,
    )
    const probe = screen.getByTestId('app-integrations-probe')
    // The fallback URL has no query string — no `?app=` etc.
    expect(probe.dataset.app).toBe('')
    expect(probe.dataset.tab).toBe('')
    expect(probe.dataset.variantConfig).toBe('')
  })
})
