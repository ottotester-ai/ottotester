/**
 * ReportsRedirect — verifies the two branches:
 *   - selectedVariantId present → <Navigate> to the variant's dashboard
 *   - no selectedVariantId → "Please select a variant" prompt
 *
 * The AppContext is mocked at the hook level so the test doesn't
 * need the full workspace boot. This mirrors how Templates.test.tsx
 * mocks the @/lib/api surface.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

const useAppContextMock = vi.fn()

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => useAppContextMock(),
}))

vi.mock('@/hooks/useWorkspacePath', () => ({
  useWorkspacePath: () => (p: string) => `/workspaces/ws-1${p}`,
}))

const { default: ReportsRedirect } = await import('../ReportsRedirect.js')

function renderWithRouter() {
  return render(
    <MemoryRouter initialEntries={['/workspaces/ws-1/reports']}>
      <Routes>
        <Route path="/workspaces/:workspaceId/reports" element={<ReportsRedirect />} />
        <Route
          path="/workspaces/:workspaceId/variants/:variantId/dashboard"
          element={<div data-testid="landed">on dashboard</div>}
        />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ReportsRedirect', () => {
  it('redirects to the active variant dashboard when a variant is selected', () => {
    useAppContextMock.mockReturnValue({
      workspaceId: 'ws-1',
      selectedVariantId: 'v-42',
    })
    renderWithRouter()
    expect(screen.getByTestId('landed')).toBeInTheDocument()
  })

  it('renders the "select a variant" prompt when no variant is selected', () => {
    useAppContextMock.mockReturnValue({
      workspaceId: 'ws-1',
      selectedVariantId: '',
    })
    renderWithRouter()
    expect(
      screen.getByText(/please select an app and variant/i),
    ).toBeInTheDocument()
  })
})
