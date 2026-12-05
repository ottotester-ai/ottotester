/**
 * AdminModeBanner — collapse-to-null + red/amber render states.
 * The banner is the operator's persistent visual
 * cue for escalation, so the contract that it ALWAYS appears when
 * either signal is active matters as much as the contract that it
 * NEVER appears otherwise.
 *
 * Mocks useIdentity (impersonation state) and useSuperadminMode
 * (toggle state) independently so each combination can be exercised.
 */
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUseIdentity = vi.fn()
const mockUseSuperadminMode = vi.fn()

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

vi.mock('@/hooks/useSuperadminMode', () => ({
  useSuperadminMode: () => mockUseSuperadminMode(),
}))

const { AdminModeBanner } = await import('../AdminModeBanner')

function readyIdentity(opts: {
  impersonation?: { actorUserId: string } | null
} = {}) {
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u-1', email: 'x@x.io' },
        orgs: [],
        needsOnboarding: false,
        impersonation: opts.impersonation ?? null,
      },
    },
  })
}

beforeEach(() => {
  mockUseIdentity.mockReset()
  mockUseSuperadminMode.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AdminModeBanner — collapse to null in the common case', () => {
  it('renders nothing when neither escalation is active', () => {
    readyIdentity()
    mockUseSuperadminMode.mockReturnValue(false)
    const { container } = render(<AdminModeBanner />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing while identity is loading (treats loading as not-escalated)', () => {
    // Loading defaults to neither banner — the banner doesn't pre-emptively
    // surface escalation state until /api/me settles.
    mockUseIdentity.mockReturnValue({ state: { status: 'loading' } })
    mockUseSuperadminMode.mockReturnValue(false)
    const { container } = render(<AdminModeBanner />)
    expect(container.firstChild).toBeNull()
  })
})

describe('AdminModeBanner — superadmin-mode (red) bar', () => {
  it('shows the red bar when the toggle is ON, even with no impersonation', () => {
    readyIdentity()
    mockUseSuperadminMode.mockReturnValue(true)
    render(<AdminModeBanner />)
    expect(screen.getByText(/Global Admin mode is ON/i)).toBeInTheDocument()
    // Amber sibling is absent.
    expect(screen.queryByText(/Impersonating/i)).not.toBeInTheDocument()
  })

  it('shows the red bar even before /api/me resolves (toggle is client-only)', () => {
    // The toggle lives in sessionStorage, so it can be ON before
    // identity loads (e.g. a fast refresh of an admin page). The
    // banner should still appear — it warns about the header being
    // sent, which is true regardless of identity load state.
    mockUseIdentity.mockReturnValue({ state: { status: 'loading' } })
    mockUseSuperadminMode.mockReturnValue(true)
    render(<AdminModeBanner />)
    expect(screen.getByText(/Global Admin mode is ON/i)).toBeInTheDocument()
  })
})

describe('AdminModeBanner — impersonation (amber) bar', () => {
  it('shows the amber bar with the acting superadmin id when impersonating', () => {
    readyIdentity({ impersonation: { actorUserId: 'sa-42' } })
    mockUseSuperadminMode.mockReturnValue(false)
    render(<AdminModeBanner />)
    expect(screen.getByText(/Impersonating another user/i)).toBeInTheDocument()
    expect(screen.getByText('sa-42')).toBeInTheDocument()
    // Red sibling is absent.
    expect(screen.queryByText(/Global Admin mode is ON/i)).not.toBeInTheDocument()
  })
})

describe('AdminModeBanner — both states active', () => {
  it('stacks both bars when superadmin-mode AND impersonation are active', () => {
    readyIdentity({ impersonation: { actorUserId: 'sa-99' } })
    mockUseSuperadminMode.mockReturnValue(true)
    render(<AdminModeBanner />)
    expect(screen.getByText(/Global Admin mode is ON/i)).toBeInTheDocument()
    expect(screen.getByText(/Impersonating another user/i)).toBeInTheDocument()
    expect(screen.getByText('sa-99')).toBeInTheDocument()
  })
})
