/**
 * RequireSuperadmin — route-level gate for /admin/*.
 * The sidebar hide is a UX gate; this is
 * the deep-link defense — a non-superadmin who types /admin into the
 * URL bar must NOT see admin chrome.
 *
 * Pins three behaviors:
 *   - Renders Outlet when useCanAccessAdmin returns true
 *   - Renders a "forbidden" stub for non-superadmins
 *   - Renders a thin loading state when identity isn't settled yet
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCanAccess = vi.fn<() => boolean>()
const mockUseIdentity = vi.fn()
const mockSuperadminMode = vi.fn<() => boolean>()
const mockSetSuperadminMode = vi.fn<(on: boolean) => void>()

vi.mock('@/hooks/useCanAccessAdmin', () => ({
  useCanAccessAdmin: () => mockCanAccess(),
}))

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

vi.mock('@/hooks/useSuperadminMode', () => ({
  useSuperadminMode: () => mockSuperadminMode(),
}))

vi.mock('@/auth/superadminMode', () => ({
  setSuperadminMode: (on: boolean) => mockSetSuperadminMode(on),
}))

const { RequireSuperadmin } = await import('../RequireSuperadmin')

function AdminProbe() {
  return <div data-testid="admin-content">protected content</div>
}

function renderWithRoute() {
  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route element={<RequireSuperadmin />}>
          <Route path="/admin" element={<AdminProbe />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  mockCanAccess.mockReset()
  mockUseIdentity.mockReset()
  mockSuperadminMode.mockReset()
  mockSetSuperadminMode.mockReset()
  // Default: escalation ON, so the original "renders Outlet" cases
  // (which predate the escalation gate) exercise the allowed
  // path. The escalation-gate tests below override this to false.
  mockSuperadminMode.mockReturnValue(true)
})

describe('RequireSuperadmin', () => {
  it('renders the Outlet (protected child) when canAccess is true and identity is ready', () => {
    mockCanAccess.mockReturnValue(true)
    mockUseIdentity.mockReturnValue({ state: { status: 'ready' } })
    renderWithRoute()
    expect(screen.getByTestId('admin-content')).toBeInTheDocument()
    expect(screen.queryByText(/admin access required/i)).not.toBeInTheDocument()
  })

  it('shows the forbidden stub when canAccess is false (signed in but not superadmin)', () => {
    mockCanAccess.mockReturnValue(false)
    mockUseIdentity.mockReturnValue({ state: { status: 'ready' } })
    renderWithRoute()
    expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument()
    expect(screen.getByText(/admin access required/i)).toBeInTheDocument()
  })

  it('shows a loading placeholder while identity is still resolving', () => {
    // Defense in depth — IdentityGate normally handles loading
    // upstream, but a future tree shape that mounts this without
    // the upstream gate must not flash the forbidden stub.
    mockCanAccess.mockReturnValue(false)
    mockUseIdentity.mockReturnValue({ state: { status: 'loading' } })
    renderWithRoute()
    expect(screen.getByText(/loading/i)).toBeInTheDocument()
    expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument()
    expect(screen.queryByText(/admin access required/i)).not.toBeInTheDocument()
  })

  it('shows the forbidden stub on error state (fail-closed)', () => {
    mockCanAccess.mockReturnValue(false)
    mockUseIdentity.mockReturnValue({
      state: { status: 'error', message: 'network' },
    })
    renderWithRoute()
    expect(screen.getByText(/admin access required/i)).toBeInTheDocument()
  })

  it('shows the forbidden stub on unauthenticated state (fail-closed)', () => {
    mockCanAccess.mockReturnValue(false)
    mockUseIdentity.mockReturnValue({ state: { status: 'unauthenticated' } })
    renderWithRoute()
    expect(screen.getByText(/admin access required/i)).toBeInTheDocument()
  })

  // ── Escalation gate ────────────────────────────────────────

  it('shows the "Turn on Global Admin mode" gate for a superadmin whose escalation is OFF', () => {
    mockCanAccess.mockReturnValue(true)
    mockUseIdentity.mockReturnValue({ state: { status: 'ready' } })
    mockSuperadminMode.mockReturnValue(false)
    renderWithRoute()
    expect(
      screen.getByRole('button', { name: /turn on global admin mode/i }),
    ).toBeInTheDocument()
    // The protected page is NOT rendered behind the gate.
    expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument()
    // And it's not the non-superadmin stub either.
    expect(screen.queryByText(/admin access required/i)).not.toBeInTheDocument()
  })

  it('renders the page (Outlet) for a superadmin whose escalation is ON', () => {
    mockCanAccess.mockReturnValue(true)
    mockUseIdentity.mockReturnValue({ state: { status: 'ready' } })
    mockSuperadminMode.mockReturnValue(true)
    renderWithRoute()
    expect(screen.getByTestId('admin-content')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /turn on global admin mode/i }),
    ).not.toBeInTheDocument()
  })

  it('the gate button turns escalation on (calls setSuperadminMode(true))', () => {
    mockCanAccess.mockReturnValue(true)
    mockUseIdentity.mockReturnValue({ state: { status: 'ready' } })
    mockSuperadminMode.mockReturnValue(false)
    renderWithRoute()
    fireEvent.click(
      screen.getByRole('button', { name: /turn on global admin mode/i }),
    )
    expect(mockSetSuperadminMode).toHaveBeenCalledWith(true)
  })

  it('non-superadmin sees the access stub, NOT the escalation gate, even with escalation off (branch order)', () => {
    mockCanAccess.mockReturnValue(false)
    mockUseIdentity.mockReturnValue({ state: { status: 'ready' } })
    mockSuperadminMode.mockReturnValue(false)
    renderWithRoute()
    expect(screen.getByText(/admin access required/i)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /turn on global admin mode/i }),
    ).not.toBeInTheDocument()
  })
})
