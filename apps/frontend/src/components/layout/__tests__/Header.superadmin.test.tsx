/**
 * Header — superadmin-mode toggle visibility + signOut behavior.
 * Separate file from Header.test.tsx so the pure
 * helper coverage there stays unentangled from the DOM-mounted
 * scenarios here.
 *
 *   - Visibility: toggle button renders iff `useCanAccessAdmin`
 *     returns true. Non-superadmins must NEVER see the affordance.
 *   - Click semantics: pressing the toggle flips the persisted
 *     sessionStorage flag (asserted via real `superadminMode`
 *     module — covers the wiring end-to-end).
 *   - Sign out: clears the toggle BEFORE the network call so any
 *     in-flight requests don't carry a stale escalation header.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getSuperadminMode,
  setSuperadminMode,
  clearSuperadminMode,
} from '@/auth/superadminMode'

// Mocks for hooks the Header depends on. Each test parameterizes
// useCanAccessAdmin to flip the toggle visibility.
const mockCanAccessAdmin = vi.fn<() => boolean>(() => false)
vi.mock('@/hooks/useCanAccessAdmin', () => ({
  useCanAccessAdmin: () => mockCanAccessAdmin(),
}))

// Theme + AppContext are noise here — stub them to keep the test
// focused on the superadmin affordance.
vi.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}))
vi.mock('@/hooks/useAppContext', () => ({
  useAppContextOptional: () => null,
}))

// OrgWorkspacePicker pulls in identity / orgs / workspaces — stub
// it out, it's irrelevant for the superadmin affordance.
vi.mock('../OrgWorkspacePicker', () => ({
  OrgWorkspacePicker: () => null,
}))

const signOutMock = vi.fn().mockResolvedValue(undefined)
vi.mock('@/auth/authClient', () => ({
  authClient: { signOut: () => signOutMock() },
}))

const { Header } = await import('../Header')

beforeEach(() => {
  mockCanAccessAdmin.mockReset()
  mockCanAccessAdmin.mockReturnValue(false)
  signOutMock.mockClear()
  sessionStorage.clear()
})

afterEach(() => {
  clearSuperadminMode()
  sessionStorage.clear()
})

function renderHeader() {
  return render(
    <MemoryRouter>
      <Header onMenuClick={vi.fn()} />
    </MemoryRouter>,
  )
}

describe('Header — superadmin toggle visibility', () => {
  it('does NOT render the toggle for non-superadmins', () => {
    mockCanAccessAdmin.mockReturnValue(false)
    renderHeader()
    expect(
      screen.queryByRole('button', { name: /global admin mode/i }),
    ).not.toBeInTheDocument()
  })

  it('renders the toggle when useCanAccessAdmin returns true', () => {
    mockCanAccessAdmin.mockReturnValue(true)
    renderHeader()
    expect(
      screen.getByRole('button', { name: /turn on global admin mode/i }),
    ).toBeInTheDocument()
  })

  it('toggle title reflects the current mode state', () => {
    mockCanAccessAdmin.mockReturnValue(true)
    setSuperadminMode(true)
    renderHeader()
    expect(
      screen.getByRole('button', { name: /turn off global admin mode/i }),
    ).toBeInTheDocument()
  })

  it('aria-pressed reflects the current mode state', () => {
    mockCanAccessAdmin.mockReturnValue(true)
    renderHeader()
    const btn = screen.getByRole('button', { name: /global admin mode/i })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('Header — superadmin toggle interaction', () => {
  it('clicking the toggle flips the persisted flag from OFF to ON', () => {
    mockCanAccessAdmin.mockReturnValue(true)
    renderHeader()
    expect(getSuperadminMode()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /turn on global admin mode/i }))
    expect(getSuperadminMode()).toBe(true)
  })

  it('clicking the toggle flips the persisted flag from ON to OFF', () => {
    mockCanAccessAdmin.mockReturnValue(true)
    setSuperadminMode(true)
    renderHeader()
    fireEvent.click(screen.getByRole('button', { name: /turn off global admin mode/i }))
    expect(getSuperadminMode()).toBe(false)
  })
})

describe('Header — signOut clears superadmin mode', () => {
  // Sign-out is gated behind a confirmation dialog (any accidental
  // click on the LogOut icon shouldn't kill the session). The
  // confirm button reads "Yes, sign out" so it's distinguishable
  // from the icon button's "Sign out" tooltip.
  async function confirmSignOut() {
    fireEvent.click(screen.getByRole('button', { name: /^sign out$/i }))
    const confirm = await screen.findByRole('button', { name: /yes, sign out/i })
    fireEvent.click(confirm)
  }

  it('clears the toggle even when the user was NOT a superadmin (defensive)', async () => {
    // Even if no superadmin affordance exists in the UI, clearing
    // the toggle on signOut keeps the sessionStorage clean across
    // an account-switch within the same tab.
    setSuperadminMode(true)
    mockCanAccessAdmin.mockReturnValue(false)
    renderHeader()
    await confirmSignOut()
    await waitFor(() => expect(signOutMock).toHaveBeenCalled())
    expect(getSuperadminMode()).toBe(false)
  })

  it('clears the toggle BEFORE the signOut network call (no stale headers)', async () => {
    // Race contract: any in-flight request must not carry the
    // escalation header after signOut starts. We prove ordering by
    // checking the flag is already cleared when the signOut mock is
    // first invoked.
    let flagAtSignOutTime: boolean | null = null
    signOutMock.mockImplementationOnce(async () => {
      flagAtSignOutTime = getSuperadminMode()
    })
    mockCanAccessAdmin.mockReturnValue(true)
    setSuperadminMode(true)
    renderHeader()
    await confirmSignOut()
    await waitFor(() => expect(signOutMock).toHaveBeenCalled())
    expect(flagAtSignOutTime).toBe(false)
  })

  it('Cancel on the sign-out dialog leaves the session live', async () => {
    setSuperadminMode(true)
    mockCanAccessAdmin.mockReturnValue(true)
    renderHeader()
    fireEvent.click(screen.getByRole('button', { name: /^sign out$/i }))
    // Click Cancel inside the dialog instead of Confirm.
    const cancel = await screen.findByRole('button', { name: /^cancel$/i })
    fireEvent.click(cancel)
    expect(signOutMock).not.toHaveBeenCalled()
    // Superadmin mode should NOT have been cleared — Cancel means
    // the session continues as-is.
    expect(getSuperadminMode()).toBe(true)
  })
})
