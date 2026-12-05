/**
 * Sidebar — render contracts under workspace vs identity-only modes
 * (updated in the admin-discovery refactor —
 * Analytics is no longer a sidebar entry, the /admin index page is
 * the discovery surface for every admin sub-feature).
 *
 * Two modes the Sidebar must adapt to:
 *   1. Workspace mode — AppContext provider is mounted (the user is
 *      on a /workspaces/:wid/* route). Every workspace-scoped nav
 *      entry renders, plus the Admin entry (single — no per-
 *      sub-surface admin entries) if `useCanAccessAdmin` returns true.
 *   2. Identity-only mode — no AppContext provider (the user is on
 *      /admin/* or another identity-tier route). Workspace-scoped
 *      entries are SUPPRESSED to avoid emitting links into
 *      `/workspaces/undefined/...`. The Admin entry (`absolutePath:
 *      true`) keeps rendering when the superadmin gate allows.
 *
 * Mocks isolate the test from the wider provider tree —
 * useCanAccessAdmin and useAppContextOptional are stubbed directly.
 * useWorkspacePath is left real (it's the helper being asserted on
 * via the rendered href values); it pulls workspace id from the
 * mocked useAppContextOptional.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockCanAccessAdmin = vi.fn(() => true)
vi.mock('@/hooks/useCanAccessAdmin', () => ({
  useCanAccessAdmin: () => mockCanAccessAdmin(),
}))

const mockAppContextOptional = vi.fn<() => unknown>(() => null)
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => {
    throw new Error('useAppContext (throwing variant) not used by Sidebar')
  },
  useAppContextOptional: () => mockAppContextOptional(),
}))

// Mock OrgWorkspacePicker so the "picker is NOT in the sidebar"
// assertion below is meaningful. If a future regression
// re-introduces a sidebar-mounted picker (re-adding the import +
// render in Sidebar.tsx), the mock fires and the testid shows up
// — `queryByTestId('org-workspace-picker')` then returns a node
// and the assertion fails as intended. Without this mock, the
// real component would render (or throw, since there's no
// IdentityProvider in this test tree) and the testid lookup would
// prove nothing. The picker's actual home is the global header (see
// Header.tsx — `header-tile` variant pinned to the left of the
// app/variant dropdown).
vi.mock('../OrgWorkspacePicker', () => ({
  OrgWorkspacePicker: (props: { activeWorkspaceId: string; variant?: string }) => (
    <div data-testid="org-workspace-picker" data-variant={props.variant} data-active-workspace-id={props.activeWorkspaceId}>
      [OrgWorkspacePicker mock]
    </div>
  ),
}))

const { Sidebar } = await import('../Sidebar')

beforeEach(() => {
  mockCanAccessAdmin.mockReset()
  mockCanAccessAdmin.mockReturnValue(true)
  mockAppContextOptional.mockReset()
})

function inWorkspace() {
  mockAppContextOptional.mockReturnValue({
    workspace: { orgId: 'org-1' },
    workspaceId: 'ws-1',
  })
}

function inAdmin() {
  mockAppContextOptional.mockReturnValue(null)
}

describe('Sidebar — workspace mode (AppContext present)', () => {
  it('renders every workspace-scoped nav entry', () => {
    inWorkspace()
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    // Start is gone; Runs starts runs now.
    expect(screen.queryByRole('link', { name: /^Start$/i })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Runs/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Reports/i })).toBeInTheDocument()
    // Test Plan + Test Suites collapsed into a single Tests entry.
    // The old labels no longer exist in the sidebar; the paths
    // redirect at the router level so deep-links still resolve.
    expect(screen.getByRole('link', { name: /^Tests$/i })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Test Plan/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Test Suites/i })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Test Data/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Agent Memory/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Apps/i })).toBeInTheDocument()
  })

  it('does NOT render Analytics in the sidebar — the /admin index is the discovery surface for every admin sub-feature', () => {
    // Earlier shape rendered Analytics as its own sidebar entry
    // alongside Admin. The admin-discovery refactor collapsed
    // every admin sub-surface (Config, Analytics, Pricing, future
    // Audit Log) into iconed cards on the /admin index page so the
    // sidebar stays uncluttered as more sub-features land.
    inWorkspace()
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('link', { name: /^Analytics$/ })).not.toBeInTheDocument()
  })

  it('workspace-scoped links carry the /workspaces/:wid prefix', () => {
    inWorkspace()
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: /Runs/i })).toHaveAttribute(
      'href',
      '/workspaces/ws-1/results',
    )
    expect(screen.getByRole('link', { name: /Reports/i })).toHaveAttribute(
      'href',
      '/workspaces/ws-1/reports',
    )
  })

  it('renders a single Admin entry at the absolute /admin path', () => {
    inWorkspace()
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    const adminLink = screen.getByRole('link', { name: /^Global Admin$/ })
    expect(adminLink).toBeInTheDocument()
    // Admin path is absolute — NOT workspace-prefixed.
    expect(adminLink).toHaveAttribute('href', '/admin')
  })

  it('hides the Admin entry when useCanAccessAdmin returns false', () => {
    inWorkspace()
    mockCanAccessAdmin.mockReturnValue(false)
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('link', { name: /^Global Admin$/ })).not.toBeInTheDocument()
    // Workspace-scoped entries still render — admin gate is independent.
    expect(screen.getByRole('link', { name: /Runs/i })).toBeInTheDocument()
  })

  it('does NOT render the OrgWorkspacePicker in the sidebar (picker lives in the global header)', () => {
    // The workspace switcher's home is the global header (header-
    // tile variant, pinned to the left of the app/variant
    // dropdown — see Header.tsx). An earlier iteration mounted a
    // 44×44 tile here above the nav stack; user feedback flagged
    // that as giving too much prominence to "switch" relative to
    // navigation. Pin the absence so a future regression doesn't
    // accidentally re-introduce a sidebar-mounted picker.
    inWorkspace()
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    expect(screen.queryByTestId('org-workspace-picker')).not.toBeInTheDocument()
  })

  it('renders the Settings entry in workspace mode (single sidebar link to /settings)', () => {
    inWorkspace()
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <Sidebar />
      </MemoryRouter>,
    )
    const settingsLink = screen.getByRole('link', { name: /^Settings$/ })
    expect(settingsLink).toBeInTheDocument()
    expect(settingsLink).toHaveAttribute('href', '/workspaces/ws-1/settings')
  })
})

describe('Sidebar — admin mode (no AppContext)', () => {
  it('hides every workspace-scoped nav entry', () => {
    inAdmin()
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Sidebar />
      </MemoryRouter>,
    )
    // Workspace entries should be completely absent — rendering them
    // with a /workspaces/undefined/... href would be a regression.
    expect(screen.queryByRole('link', { name: /Runs/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Reports/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Test Plan/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Test Suites/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Test Data/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Agent Memory/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Apps/i })).not.toBeInTheDocument()
  })

  it('shows the Admin entry — the only nav item visible in admin mode', () => {
    inAdmin()
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Sidebar />
      </MemoryRouter>,
    )
    const adminLink = screen.getByRole('link', { name: /^Global Admin$/ })
    expect(adminLink).toBeInTheDocument()
    expect(adminLink).toHaveAttribute('href', '/admin')
  })

  it('does NOT render the Settings entry in admin mode (no workspace context)', () => {
    // Settings depends on a workspace context for org/workspace
    // tab gating. In admin-only mode (no AppContext), the entry
    // is hidden — superadmins navigate to a workspace first.
    inAdmin()
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Sidebar />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('link', { name: /^Settings$/ })).not.toBeInTheDocument()
  })

  it('does NOT render the OrgWorkspacePicker in admin mode (it never lived in the sidebar to begin with)', () => {
    // The sidebar has never owned the picker since the post-PR-552
    // reversal — pin the negative assertion in both modes so a
    // sidebar regression is caught regardless of context.
    inAdmin()
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Sidebar />
      </MemoryRouter>,
    )
    expect(screen.queryByTestId('org-workspace-picker')).not.toBeInTheDocument()
  })

  it('renders no links at all when admin gate also denies (defense check)', () => {
    inAdmin()
    mockCanAccessAdmin.mockReturnValue(false)
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Sidebar />
      </MemoryRouter>,
    )
    // No workspace items (no context) AND no admin items (gate denies).
    // The Sidebar gracefully degrades to an empty nav rather than
    // crashing.
    expect(screen.queryAllByRole('link')).toHaveLength(0)
  })
})

describe('Sidebar — entries in the order the work happens', () => {
  function renderSidebar(at = '/workspaces/ws-1/results') {
    inWorkspace()
    return render(
      <MemoryRouter initialEntries={[at]}>
        <Sidebar />
      </MemoryRouter>,
    )
  }

  it('carries no group headings', () => {
    // The group headings were dropped. The divider still separates the two groups, so the
    // grouping reads without words spent naming it.
    const { container } = renderSidebar()
    expect(container.textContent).not.toMatch(/Every day/)
    expect(container.textContent).not.toMatch(/Set up/)
  })

  it('puts Tests first, then Runs and Reports, and keeps Apps beside Settings', () => {
    // Write and start tests, watch the runs, read the reports. Then the
    // entries that support the tests, then Apps with Settings as set-once
    // configuration.
    renderSidebar()
    const labels = screen.getAllByRole('link').map(l => l.textContent?.trim())
    const order = ['Tests', 'Runs', 'Reports', 'Test Data', 'Agent Memory', 'Apps', 'Settings']
    expect(labels.filter(l => order.includes(l ?? ''))).toEqual(order)
  })

  /** The menu as it reads top to bottom, with each divider as `|`. */
  function layout(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('a, .h-px')).map(el =>
      el.tagName === 'A' ? (el.textContent ?? '').trim() : '|',
    )
  }

  it('puts dividers after Reports and Agent Memory, none between Apps and Settings', () => {
    mockCanAccessAdmin.mockReturnValue(false)
    const { container } = renderSidebar()
    expect(layout(container)).toEqual([
      'Tests', 'Runs', 'Reports', '|', 'Test Data', 'Agent Memory', '|', 'Apps', 'Settings',
    ])
  })

  it('adds one more divider after Settings when Global Admin shows', () => {
    const { container } = renderSidebar()
    expect(layout(container)).toEqual([
      'Tests', 'Runs', 'Reports', '|', 'Test Data', 'Agent Memory', '|', 'Apps', 'Settings', '|', 'Global Admin',
    ])
  })

  // Moving entries must not move which one shows as the current page.
  // Reports keeps a variant's dashboard and its run pages.
  it.each([
    ['/tests', 'Tests'],
    ['/test-plan', 'Tests'],
    ['/results', 'Runs'],
    ['/reports', 'Reports'],
    ['/variants/v-1/dashboard', 'Reports'],
    ['/variants/v-1/runs/r-1', 'Reports'],
    ['/test-data', 'Test Data'],
    ['/hints', 'Agent Memory'],
    ['/applications', 'Apps'],
    ['/settings', 'Settings'],
  ])('on %s, shows %s as the current page and no other entry', (page, entry) => {
    mockCanAccessAdmin.mockReturnValue(false)
    renderSidebar(`/workspaces/ws-1${page}`)
    const current = screen
      .getAllByRole('link')
      .filter(l => l.className.includes('ring-2'))
      .map(l => l.textContent?.trim())
    expect(current).toEqual([entry])
  })
})
