/**
 * Header — workspace switcher (`header-tile` picker) placement.
 *
 * Pins:
 *   - In workspace mode (useAppContextOptional returns a context),
 *     the header mounts OrgWorkspacePicker with `variant="header-tile"`
 *     and passes the active workspace id.
 *   - In admin-only mode (no AppContext), the picker is NOT
 *     rendered — there's no workspace to switch to.
 *
 * Separate file from Header.test.tsx (which covers the pure
 * `nextPathOnVariantChange` helper) and Header.superadmin.test.tsx
 * (which covers the superadmin toggle). Each file mocks the same
 * hooks differently; isolating keeps the test surfaces clean.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { closeLayerWithEscape } from '@/__tests__/popupLayer'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUseAppContextOptional = vi.fn<() => unknown>(() => null)

vi.mock('@/hooks/useCanAccessAdmin', () => ({ useCanAccessAdmin: () => false }))
vi.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}))
vi.mock('@/hooks/useAppContext', () => ({
  useAppContextOptional: () => mockUseAppContextOptional(),
}))
vi.mock('@/auth/authClient', () => ({
  authClient: { signOut: vi.fn().mockResolvedValue(undefined) },
}))

// Stub OrgWorkspacePicker so we can assert on the variant prop
// without pulling in identity / workspaces fetches.
vi.mock('../OrgWorkspacePicker', () => ({
  OrgWorkspacePicker: (props: { activeWorkspaceId: string; variant?: string }) => (
    <div
      data-testid="org-workspace-picker"
      data-variant={props.variant}
      data-active-workspace-id={props.activeWorkspaceId}
    >
      [picker mock]
    </div>
  ),
}))

const { Header } = await import('../Header')

beforeEach(() => {
  mockUseAppContextOptional.mockReset()
  mockUseAppContextOptional.mockReturnValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderHeader() {
  return render(
    <MemoryRouter>
      <Header onMenuClick={vi.fn()} />
    </MemoryRouter>,
  )
}

describe('Header — OrgWorkspacePicker placement', () => {
  it('mounts the header-tile picker when a workspace context is present', () => {
    mockUseAppContextOptional.mockReturnValue({
      workspaceId: 'ws-acme-marketing',
      apps: [],
      allVariants: [],
    })
    renderHeader()
    const picker = screen.getByTestId('org-workspace-picker')
    expect(picker).toBeInTheDocument()
    expect(picker).toHaveAttribute('data-variant', 'header-tile')
    expect(picker).toHaveAttribute('data-active-workspace-id', 'ws-acme-marketing')
  })

  it('with no applications yet, "Set up an application to start" is a link to the applications page', () => {
    mockUseAppContextOptional.mockReturnValue({
      workspaceId: 'ws-acme-marketing',
      apps: [],
      allVariants: [],
    })
    renderHeader()
    // A link, so it can also open in a new tab.
    expect(screen.getByRole('link', { name: 'Set up an application to start' })).toHaveAttribute(
      'href',
      '/workspaces/ws-acme-marketing/applications',
    )
  })

  it('does NOT mount the picker in admin-only mode (no workspace context)', () => {
    mockUseAppContextOptional.mockReturnValue(null)
    renderHeader()
    expect(screen.queryByTestId('org-workspace-picker')).not.toBeInTheDocument()
  })
})

/**
 * The header must be able to shrink.
 *
 * These are CLASS-level assertions and deliberately not presented as proof
 * that the layout is fixed: jsdom has no layout engine, so it cannot measure
 * that anything actually fits 375px. The browser probe does that. What these
 * catch is the regression that is easy to cause and invisible in review —
 * someone editing the header and dropping the shrink affordance, which is what
 * put the page 282px over the viewport in the first place.
 */
describe('Header — shrink affordance', () => {
  /** An app whose name is long enough to matter, with a variant selected —
   * the shape that actually overflowed. The name is a fixture and only has
   * to be long; what the test pins is that a long app name plus a selected
   * variant is measured at all. An empty `apps` list does not render the
   * selector, so a test using one would pass while the biggest width
   * contributor went unchecked. */
  function withSelectedApp() {
    mockUseAppContextOptional.mockReturnValue({
      workspaceId: 'ws-1',
      selectedAppId: 'app-1',
      selectedVariantId: 'var-1',
      apps: [{ id: 'app-1', name: 'OrangeHRM (local sandbox)' }],
      allVariants: [
        { id: 'var-1', applicationId: 'app-1', name: 'Local', status: 'production' },
      ],
    })
  }

  it('lets the left cluster give and holds the right cluster fixed', () => {
    withSelectedApp()
    renderHeader()

    // The row is `justify-between`, so the left side is the one that must
    // yield. Without `min-w-0` a flex child keeps `min-width: auto` and
    // refuses to shrink below its content, which no amount of truncation
    // inside it can overcome.
    expect(screen.getByTestId('header-left-cluster').className).toContain('min-w-0')

    // The right side is fixed-size icon buttons. Compressing those makes them
    // unreadable, so it must not absorb the squeeze.
    expect(screen.getByTestId('header-right-cluster').className).toContain('shrink-0')
  })

  it('keeps the app/variant selector shrinkable and its labels truncating', () => {
    // This button was the single largest contributor to the 657px right edge:
    // it rendered app name, variant name and status unbounded.
    withSelectedApp()
    renderHeader()

    const selector = screen.getByTestId('app-variant-selector')
    expect(selector.className).toContain('min-w-0')

    // Both names must truncate. The status pill and the separator keep their
    // size — they are short and carry the most meaning per pixel.
    const truncating = selector.querySelectorAll('.truncate')
    expect(truncating.length).toBeGreaterThanOrEqual(2)
    expect(Array.from(truncating).map((n) => n.textContent))
      .toEqual(expect.arrayContaining(['OrangeHRM (local sandbox)', 'Local']))

    // Truncated on screen, but never lost: the full value stays in the title.
    expect(selector.getAttribute('title')).toContain('OrangeHRM (local sandbox)')
    expect(selector.getAttribute('title')).toContain('Local')
  })
})

describe('Header — the app and variant menu', () => {
  it('opens a menu with the app in use checked, and picking another switches to it', async () => {
    const setSelectedAppId = vi.fn()
    const setSelectedVariantId = vi.fn()
    mockUseAppContextOptional.mockReturnValue({
      workspaceId: 'ws-1',
      selectedAppId: 'app-1',
      selectedVariantId: 'var-1',
      setSelectedAppId,
      setSelectedVariantId,
      apps: [{ id: 'app-1', name: 'OrangeHRM' }, { id: 'app-2', name: 'Storefront' }],
      allVariants: [
        { id: 'var-1', applicationId: 'app-1', name: 'Local', status: 'production' },
        { id: 'var-2', applicationId: 'app-2', name: 'Staging', status: 'staging' },
      ],
    })
    const user = userEvent.setup()
    renderHeader()
    await user.click(screen.getByTestId('app-variant-selector'))
    const menu = await screen.findByRole('menu')
    // The name keeps its spaces, the status included.
    expect(within(menu).getAllByRole('menuitemradio')[0]).toHaveAccessibleName('OrangeHRM · Local production')
    expect(within(menu).getByRole('menuitemradio', { name: /OrangeHRM · Local/ })).toHaveAttribute('aria-checked', 'true')
    expect(within(menu).getByRole('menuitemradio', { name: /Storefront · Staging/ })).toHaveAttribute('aria-checked', 'false')
    await user.click(within(menu).getByRole('menuitemradio', { name: /Storefront · Staging/ }))
    expect(setSelectedAppId).toHaveBeenCalledWith('app-2')
    expect(setSelectedVariantId).toHaveBeenCalledWith('var-2')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on Escape and gives focus back to the button', async () => {
    mockUseAppContextOptional.mockReturnValue({
      workspaceId: 'ws-1',
      selectedAppId: 'app-1',
      selectedVariantId: 'var-1',
      apps: [{ id: 'app-1', name: 'OrangeHRM' }],
      allVariants: [{ id: 'var-1', applicationId: 'app-1', name: 'Local', status: 'production' }],
    })
    const user = userEvent.setup()
    renderHeader()
    const button = screen.getByTestId('app-variant-selector')
    await user.click(button)
    await closeLayerWithEscape(() => screen.queryByRole('menu'))
    await waitFor(() => expect(button).toHaveFocus())
  })
})
