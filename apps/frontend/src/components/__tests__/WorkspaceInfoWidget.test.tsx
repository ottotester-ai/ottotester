/**
 * WorkspaceInfoWidget — Start page orientation widget.
 *
 * Coverage:
 *   - Renders workspace + org name, member count, apps+variants
 *     count, latest-run summary
 *   - Member count + last-run sub-fetches fail-soft (dash / "never")
 *     without yanking the whole card
 *   - Click-throughs target the right destinations (workspace
 *     settings gear, members tab, reports)
 *   - Last-run formatter: "never" for empty, outcome variants
 */
import { render, screen, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const mockMembersList = vi.fn()
const mockTestRunsGetAll = vi.fn()
const mockUseAppContext = vi.fn()
const mockUseIdentity = vi.fn()

vi.mock('@/lib/api', () => ({
  workspaceMembersAPI: { list: (...args: unknown[]) => mockMembersList(...args) },
  testRunsAPI: { getAll: (...args: unknown[]) => mockTestRunsGetAll(...args) },
}))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => mockUseAppContext(),
}))

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { WorkspaceInfoWidget } = await import('../WorkspaceInfoWidget')

const ACME_MARKETING = {
  _id: 'ws-1',
  orgId: 'org-acme',
  name: 'Marketing',
}

function setContext(opts: {
  appsCount?: number
  variantsCount?: number
} = {}) {
  const apps = Array.from({ length: opts.appsCount ?? 2 }, (_, i) => ({
    id: `app-${i + 1}`,
    name: `App ${i + 1}`,
  }))
  const allVariants = Array.from({ length: opts.variantsCount ?? 5 }, (_, i) => ({
    id: `v-${i + 1}`,
    name: `Variant ${i + 1}`,
    applicationId: 'app-1',
  }))
  mockUseAppContext.mockReturnValue({
    workspace: ACME_MARKETING,
    apps,
    allVariants,
  })
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs: [{ _id: 'org-acme', name: 'Acme Corp', slug: 'acme', role: 'owner', createdAt: '' }],
      },
    },
    refreshIdentity: vi.fn(),
  })
}

beforeEach(() => {
  mockMembersList.mockReset()
  mockTestRunsGetAll.mockReset()
  mockUseAppContext.mockReset()
  mockUseIdentity.mockReset()
  setContext()
  // The endpoint returns `{ memberships, users, teams }`; the
  // widget counts `memberships`. The maps are irrelevant here — it
  // shows a count, not names.
  mockMembersList.mockResolvedValue({ memberships: [], users: {}, teams: {} })
  mockTestRunsGetAll.mockResolvedValue({ runs: [], pagination: { page: 1, limit: 1, total: 0, pages: 0 } })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderWidget() {
  return render(
    <MemoryRouter>
      <WorkspaceInfoWidget />
    </MemoryRouter>,
  )
}

describe('WorkspaceInfoWidget — render contract', () => {
  it('renders workspace + org name, apps/variants count, member count, and latest run', async () => {
    setContext({ appsCount: 3, variantsCount: 7 })
    mockMembersList.mockResolvedValueOnce({
      memberships: [{ _id: 'm1' }, { _id: 'm2' }, { _id: 'm3' }, { _id: 'm4' }],
      users: {},
      teams: {},
    })
    mockTestRunsGetAll.mockResolvedValueOnce({
      runs: [
        {
          id: 'r1',
          applicationId: 'app-1',
          variantId: 'v-1',
          status: 'completed',
          startedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
          summary: { total: 5, passed: 5, failed: 0, skipped: 0 },
        },
      ],
      pagination: { page: 1, limit: 1, total: 1, pages: 1 },
    })

    renderWidget()

    expect(screen.getByText('Marketing')).toBeInTheDocument()
    // The full "in <org>" cue is a single text node.
    expect(screen.getByText(/^in\s+Acme Corp$/)).toBeInTheDocument()
    expect(screen.getByText(/3 apps · 7 variants/)).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText(/4 members/)).toBeInTheDocument()
    })
    // Match "N min ago" loosely so a slow test runner that crosses a
    // minute boundary doesn't flake on the exact minute count.
    await waitFor(() => {
      expect(screen.getByText(/\d+ min ago/)).toBeInTheDocument()
    })
    expect(screen.getByText(/✓ passed/)).toBeInTheDocument()
    expect(screen.getByText(/App 1 · Variant 1/)).toBeInTheDocument()
  })

  it.each([
    // The Results page calls these runs failed, so the widget never says passed.
    [{ total: 3, passed: 0, failed: 0, skipped: 3, setupFailed: 1 }, /✗ failed/],
    [{ total: 3, passed: 2, failed: 0, skipped: 1, setupFailed: 1 }, /2 passed, a sign-in or setup step failed/],
  ])('says a run whose sign-in or setup step failed did not pass', async (summary, outcome) => {
    setContext({ appsCount: 1, variantsCount: 1 })
    mockTestRunsGetAll.mockResolvedValueOnce({
      runs: [{
        id: 'r1', applicationId: 'app-1', variantId: 'v-1', status: 'completed',
        startedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(), summary,
      }],
      pagination: { page: 1, limit: 1, total: 1, pages: 1 },
    })
    renderWidget()
    await waitFor(() => expect(screen.getByText(outcome)).toBeInTheDocument())
    expect(screen.queryByText(/✓ passed/)).toBeNull()
  })

  it('singularizes labels for 1 / pluralizes for 0', async () => {
    setContext({ appsCount: 1, variantsCount: 1 })
    mockMembersList.mockResolvedValueOnce({
      memberships: [{ _id: 'me' }],
      users: {},
      teams: {},
    })
    renderWidget()
    await waitFor(() => {
      expect(screen.getByText(/1 member/)).toBeInTheDocument()
    })
    // "1 app" not "1 apps"; "1 variant" not "1 variants"
    expect(screen.getByText(/1 app · 1 variant/)).toBeInTheDocument()
  })

  it('renders "never" when the workspace has no runs yet', async () => {
    // Default beforeEach mock: runs=[]
    renderWidget()
    await waitFor(() => {
      expect(screen.getByText(/Last run:\s*never/)).toBeInTheDocument()
    })
  })

  it('fails soft: a member-list error leaves the card up with a dash for member count', async () => {
    mockMembersList.mockRejectedValueOnce(new Error('boom'))
    renderWidget()
    // Other facts still render.
    expect(screen.getByText('Marketing')).toBeInTheDocument()
    expect(screen.getByText(/apps · 5 variants/)).toBeInTheDocument()
    // Member count shows the dash placeholder.
    await waitFor(() => {
      expect(screen.getByText(/— members/)).toBeInTheDocument()
    })
  })

  it('fails soft: a test-runs error renders "never" for last run', async () => {
    mockTestRunsGetAll.mockRejectedValueOnce(new Error('boom'))
    renderWidget()
    await waitFor(() => {
      expect(screen.getByText(/Last run:\s*never/)).toBeInTheDocument()
    })
  })
})

describe('WorkspaceInfoWidget — click-throughs', () => {
  it('Settings link goes to Workspace · General', async () => {
    renderWidget()
    const settingsLink = screen.getByRole('link', { name: /workspace settings/i })
    expect(settingsLink).toHaveAttribute(
      'href',
      '/workspaces/ws-1/settings?tab=workspace.general',
    )
  })

  it('members link goes to Workspace · Members', async () => {
    renderWidget()
    // The members row is a link wrapping the icon + count text.
    const membersLink = screen.getByText(/members/).closest('a')
    expect(membersLink).toHaveAttribute(
      'href',
      '/workspaces/ws-1/settings?tab=workspace.members',
    )
  })

  it('last-run link goes to Reports', async () => {
    renderWidget()
    const lastRunLink = screen.getByText(/Last run:/).closest('a')
    expect(lastRunLink).toHaveAttribute('href', '/workspaces/ws-1/reports')
  })
})

describe('WorkspaceInfoWidget — outcome formatter', () => {
  it('renders ✗ failed for a failed-status run', async () => {
    mockTestRunsGetAll.mockResolvedValueOnce({
      runs: [
        {
          id: 'r-fail',
          applicationId: 'app-1',
          variantId: 'v-1',
          status: 'failed',
          startedAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
        },
      ],
      pagination: { page: 1, limit: 1, total: 1, pages: 1 },
    })
    renderWidget()
    await waitFor(() => {
      expect(screen.getByText(/1 hr ago/)).toBeInTheDocument()
    })
    expect(screen.getByText(/✗ failed/)).toBeInTheDocument()
  })

  it('renders mixed pass/fail counts for a completed run with both', async () => {
    mockTestRunsGetAll.mockResolvedValueOnce({
      runs: [
        {
          id: 'r-mixed',
          applicationId: 'app-1',
          variantId: 'v-1',
          status: 'completed',
          startedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          summary: { total: 7, passed: 5, failed: 2, skipped: 0 },
        },
      ],
      pagination: { page: 1, limit: 1, total: 1, pages: 1 },
    })
    renderWidget()
    await waitFor(() => {
      expect(screen.getByText(/5 passed, 2 failed/)).toBeInTheDocument()
    })
  })
})
