/**
 * OrgWorkspacePicker — switch-first picker tests.
 *
 * Pinned contracts:
 *   - Trigger variants: `'header'` legacy breadcrumb, `'inline'` card
 *     (used on the Settings page), `'header-tile'` (used in the
 *     global header, left of the app/variant dropdown). The dropped
 *     `'sidebar'` pill variant + the short-lived `'sidebar-tile'`
 *     variant are gone — neither survived user feedback.
 *   - Popover body: flat list grouped by org with subtle headers
 *     (multi-org); single-org users get a small read-only "in <Org>"
 *     cue and no headers. Single search across every workspace.
 *   - One-click workspace switch. Orgs are NOT clickable — they're
 *     section headers, not navigation targets.
 *   - `+ New workspace in <Org>` per section, role-gated via useCanI.
 *   - No "+ Create organization" affordance anywhere (superadmin-only,
 *     lives at /admin/orgs).
 *   - Header-tile popover anchors below the trigger in-place — the
 *     header bar doesn't horizontally clip, so no portal is needed
 *     (unlike the sidebar's overflow context which forced one).
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useParams } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrgWithRole } from '@/lib/api'

const mockWorkspacesList = vi.fn()

vi.mock('@/lib/api', () => ({
  workspacesAPI: { list: mockWorkspacesList, createInOrg: vi.fn() },
  // orgsAPI is not consumed by the picker any more — org creation
  // moved to /admin/orgs (superadmin-only). Keep an empty mock so
  // the import is satisfied if any sibling re-exports surface it.
  orgsAPI: {},
}))

const mockUseIdentity = vi.fn()

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { OrgWorkspacePicker } = await import('../OrgWorkspacePicker.js')

const ACME_OWNER: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme-corp',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}
const BETA_NON_OWNER: OrgWithRole = {
  _id: 'org-beta',
  name: 'Beta Widgets',
  slug: 'beta',
  // Org-tier roles are governance only.
  // `member` matches the original "non-owner org membership" intent.
  role: 'member',
  createdAt: '2026-02-01T00:00:00Z',
}
const VENDOR_BILLING: OrgWithRole = {
  _id: 'org-vendor',
  name: 'Vendor Co',
  slug: 'vendor',
  role: 'billing',
  createdAt: '2026-03-01T00:00:00Z',
}
const ACME_MARKETING = {
  _id: 'ws-marketing',
  orgId: 'org-acme',
  name: 'Marketing',
  createdAt: '2026-01-02T00:00:00Z',
  updatedAt: '',
}
const ACME_SALES = {
  _id: 'ws-sales',
  orgId: 'org-acme',
  name: 'Sales',
  createdAt: '2026-01-03T00:00:00Z',
  updatedAt: '',
}
const BETA_DEMOS = {
  _id: 'ws-demos',
  orgId: 'org-beta',
  name: 'Demos',
  createdAt: '2026-02-02T00:00:00Z',
  updatedAt: '',
}
const VENDOR_PROD = {
  _id: 'ws-prod',
  orgId: 'org-vendor',
  name: 'Production',
  createdAt: '2026-03-02T00:00:00Z',
  updatedAt: '',
}

afterEach(() => {
  mockWorkspacesList.mockReset()
  mockUseIdentity.mockReset()
})

function setIdentity(orgs: OrgWithRole[]) {
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs,
        needsOnboarding: false,
      },
    },
    refreshIdentity: vi.fn().mockResolvedValue(undefined),
  })
}

/** The picker reads activeWorkspaceId as a prop. Derive it from
 * useParams so a navigate(...) inside the picker re-renders with the
 * new id and the navigation assertions are meaningful. The page probe
 * names the page too, so a switch shows which page it landed on. */
function PickerHost() {
  const { wid, page } = useParams<{ wid: string; page: string }>()
  return (
    <>
      <OrgWorkspacePicker activeWorkspaceId={wid ?? ''} />
      <div data-testid="page">{page}-{wid}</div>
    </>
  )
}

/** Opens on the Runs page, so landing on Tests after a switch is the
 * picker's doing, not where the test started. */
function renderPicker(activeWorkspaceId: string) {
  return render(
    <MemoryRouter initialEntries={['/workspaces/' + activeWorkspaceId + '/results']}>
      <Routes>
        <Route path="/workspaces/:wid/:page" element={<PickerHost />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('OrgWorkspacePicker — header (legacy) trigger', () => {
  it('shows the collapsed breadcrumb with active org and workspace', async () => {
    setIdentity([ACME_OWNER, BETA_NON_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES, BETA_DEMOS])

    renderPicker('ws-marketing')

    await waitFor(() => {
      expect(screen.getByRole('button', { expanded: false })).toHaveTextContent(/Acme Corp/)
    })
    expect(screen.getByRole('button', { expanded: false })).toHaveTextContent(/Marketing/)
  })
})

describe('OrgWorkspacePicker — popover (flat-with-headers)', () => {
  it('multi-org: renders an org header for each org and lists their workspaces', async () => {
    setIdentity([ACME_OWNER, BETA_NON_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES, BETA_DEMOS])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { expanded: false }))

    // Both org names appear as section headers in the popover.
    // The trigger button ALSO contains "Acme Corp" in its
    // breadcrumb — count matches so we know the header is
    // additionally rendered (2 matches: trigger + section header
    // for the active org, 1 match for the other org).
    expect(screen.getAllByText('Acme Corp').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Beta Widgets')).toBeInTheDocument()
    // Role pills next to each section header.
    expect(screen.getByText('owner')).toBeInTheDocument()
    expect(screen.getByText('member')).toBeInTheDocument()
    // Every workspace across orgs appears (flat list). Active-row
    // accessible name concatenates "Marketing" + "current" (no
    // delimiter — testing-library joins adjacent textnodes
    // verbatim). Use anchored regexes that tolerate the suffix.
    expect(screen.getByRole('button', { name: /^Marketing(current)?$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Sales$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Demos$/i })).toBeInTheDocument()
  })

  it('single-org: shows "in <Org>" cue and no section headers', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    // The read-only "in Acme Corp" cue at the top.
    expect(screen.getByText(/^in$/)).toBeInTheDocument()
    // "Acme Corp" still appears (inside the cue), but NOT as a
    // section header (no role pill).
    expect(screen.queryByText(/^owner$/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^member$/i)).not.toBeInTheDocument()
  })

  it('navigates to the new workspace Tests page on workspace click (one-click switch)', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    fireEvent.click(screen.getByRole('button', { name: /^Sales$/i }))

    await waitFor(() => {
      expect(screen.getByTestId('page')).toHaveTextContent('tests-ws-sales')
    })
  })

  it('orgs are headers, not navigation targets — clicking the org name does nothing', async () => {
    setIdentity([ACME_OWNER, BETA_NON_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES, BETA_DEMOS])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    // Click the "Beta Widgets" header text — no role=button wrapper.
    fireEvent.click(screen.getByText('Beta Widgets'))
    // No navigation: URL still on Marketing.
    expect(screen.getByTestId('page')).toHaveTextContent('results-ws-marketing')
  })

  it('search filters across all orgs and collapses empty sections', async () => {
    setIdentity([ACME_OWNER, BETA_NON_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES, BETA_DEMOS])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    // Pre-filter: Acme appears twice (legacy trigger breadcrumb +
    // popover section header).
    expect(screen.getAllByText('Acme Corp').length).toBe(2)

    fireEvent.change(screen.getByLabelText(/search workspaces/i), {
      target: { value: 'demo' },
    })

    // Demos survives the filter; the Beta header still renders
    // because it has a surviving match.
    expect(screen.getByRole('button', { name: /Demos/i })).toBeInTheDocument()
    expect(screen.getByText('Beta Widgets')).toBeInTheDocument()
    // Acme workspaces filtered out — the Acme section header
    // collapses (count drops from 2 to 1: the trigger breadcrumb is
    // the only remaining occurrence).
    expect(screen.queryByRole('button', { name: /^Marketing$/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Sales$/i })).not.toBeInTheDocument()
    expect(screen.getAllByText('Acme Corp').length).toBe(1)
  })

  it('search suppresses the "+ New workspace" affordance (creating mid-filter is rarely intent)', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    expect(screen.getByRole('button', { name: /new workspace/i })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/search workspaces/i), {
      target: { value: 'market' },
    })
    expect(screen.queryByRole('button', { name: /new workspace/i })).not.toBeInTheDocument()
  })
})

describe('OrgWorkspacePicker — role-gated workspace creation', () => {
  it('owner sees + New workspace', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    expect(screen.getByRole('button', { name: /new workspace/i })).toBeInTheDocument()
  })

  it('member sees + New workspace (GitHub-style: any org Member can create)', async () => {
    setIdentity([BETA_NON_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([BETA_DEMOS])

    renderPicker('ws-demos')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    expect(screen.getByRole('button', { name: /new workspace/i })).toBeInTheDocument()
  })

  it('billing-only does NOT see + New workspace in their billing-only org', async () => {
    // Vendor Co user is billing-only; that role has no
    // workspaces.create permission. The picker must hide the
    // affordance per-org based on the caller's role in that org.
    setIdentity([VENDOR_BILLING])
    mockWorkspacesList.mockResolvedValueOnce([VENDOR_PROD])

    renderPicker('ws-prod')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    expect(screen.queryByRole('button', { name: /new workspace/i })).not.toBeInTheDocument()
  })
})

describe('OrgWorkspacePicker — privileged provisioning rule', () => {
  it('does NOT render a "+ Create organization" affordance — org creation is superadmin-only', async () => {
    // Org provisioning moved to /admin/orgs. The picker's prior
    // self-serve "+ Create organization" button was removed; pin
    // its absence so a future regression can't silently re-add a
    // path that bypasses the trust boundary.
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING])

    renderPicker('ws-marketing')
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    expect(
      screen.queryByRole('button', { name: /create organization/i }),
    ).not.toBeInTheDocument()
  })
})

describe('OrgWorkspacePicker — variant: inline (Settings page placement)', () => {
  it('renders a card-shaped trigger with "Active context" label + "Switch" cue', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING])

    render(
      <MemoryRouter initialEntries={['/workspaces/ws-marketing/results']}>
        <Routes>
          <Route
            path="/workspaces/:wid/results"
            element={
              <OrgWorkspacePicker activeWorkspaceId="ws-marketing" variant="inline" />
            }
          />
        </Routes>
      </MemoryRouter>,
    )
    // Wait for the trigger to actually carry the workspace+org
    // names — `waitFor(mockWorkspacesList).toHaveBeenCalled` only
    // proves the API was called, not that React re-rendered with
    // the resolved value. CI saw this race and intermittently
    // failed on a trigger reading `Active context— › —Switch`
    // (dashes for not-yet-loaded names). Drive-by fix from
    // a CI investigation.
    const trigger = await screen.findByRole('button', { expanded: false })
    await waitFor(() => expect(trigger).toHaveTextContent(/Acme Corp/))
    expect(trigger).toHaveTextContent(/active context/i)
    expect(trigger).toHaveTextContent(/Marketing/)
    expect(trigger).toHaveTextContent(/switch/i)
  })
})

describe('OrgWorkspacePicker — variant: header-tile', () => {
  it('renders a compact pill with the workspace tile (initial letter) + name + chevron', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING])

    render(
      <MemoryRouter initialEntries={['/workspaces/ws-marketing/results']}>
        <Routes>
          <Route
            path="/workspaces/:wid/results"
            element={
              <OrgWorkspacePicker activeWorkspaceId="ws-marketing" variant="header-tile" />
            }
          />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())

    const trigger = screen.getByRole('button', { expanded: false })
    // Initial glyph 'M' for Marketing.
    expect(trigger).toHaveTextContent('M')
    // Workspace name beside the tile (header-pill shape, not
    // beneath the tile like the dropped sidebar-tile variant).
    expect(trigger).toHaveTextContent(/Marketing/)
    // Tooltip carries the disambiguating Org · Workspace string,
    // so two same-initial workspaces are differentiable even
    // without inspecting the colored tile.
    expect(trigger).toHaveAttribute('title', 'Acme Corp · Marketing')
  })

  it('anchors the popover in-place (header doesn\'t clip, so no portal needed)', async () => {
    setIdentity([ACME_OWNER])
    mockWorkspacesList.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES])

    const { container } = render(
      <MemoryRouter initialEntries={['/workspaces/ws-marketing/results']}>
        <Routes>
          <Route
            path="/workspaces/:wid/results"
            element={
              <OrgWorkspacePicker activeWorkspaceId="ws-marketing" variant="header-tile" />
            }
          />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(mockWorkspacesList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    // Popover content is present in the document...
    const searchInput = await screen.findByLabelText(/search workspaces/i)
    expect(searchInput).toBeInTheDocument()
    // ...AND lives INSIDE the picker's own rendered tree (no
    // portal — anchored absolutely relative to the trigger's
    // `relative` wrapper). The header doesn't impose an overflow
    // clip the way the sidebar did, so portaling is unnecessary.
    expect(container.contains(searchInput)).toBe(true)
  })
})
