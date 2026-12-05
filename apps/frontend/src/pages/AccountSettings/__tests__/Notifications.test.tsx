/**
 * AccountNotifications — matrix UI smoke (including role-scoping).
 *
 * Pins the batched Save/Reset flow (mirrors WorkspaceGeneral /
 * AccountProfile):
 *   - loads events array from backend and renders rows
 *   - toggling staged locally; no PUT until user clicks Save
 *   - Save button gated on dirty + sends only the changed entries
 *   - Reset reverts local edits to the saved baseline
 *   - save failure surfaces inline error and leaves local edits intact
 *   - load failure renders inline error
 *   - empty-state when backend returns no scoped events
 *   - email off: no Email column, no PDF picker, saved email choices kept
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getPreferences: vi.fn<() => Promise<unknown>>(),
    setPreferences: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  },
}))
vi.mock('@/lib/api', () => ({
  notificationsAPI: apiMock,
}))
const emailStatus = vi.hoisted(() => ({ value: 'on' as 'loading' | 'on' | 'off' }))
vi.mock('@/hooks/usePublicSettings', () => ({ useEmailStatus: () => emailStatus.value }))

import { AccountNotifications } from '../Notifications'

const WORKSPACE_SCOPE = { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] }

const TESTER_EVENTS = [
  {
    type: 'run.failed',
    label: 'Run failed',
    description: 'A test run finishes with at least one failing test.',
    group: 'Runs',
    scope: WORKSPACE_SCOPE,
    prefs: { inApp: true, email: false },
  },
  {
    type: 'run.regressed',
    label: 'Run regressed',
    description: 'A test that passed on the prior run failed this run.',
    group: 'Runs',
    scope: WORKSPACE_SCOPE,
    prefs: { inApp: true, email: false },
  },
  {
    type: 'schedule.dispatch_failed',
    label: 'Scheduled run failed to dispatch',
    description: 'The scheduler could not kick off a scheduled run.',
    group: 'Schedule',
    scope: { kind: 'creatorAndTeam' },
    prefs: { inApp: true, email: true },
  },
]

/** A workspace-tester viewer: one workspace role, no orgs, not a
 * Global Admin. The strip shows just the workspace badge; no Platform
 * group is present. */
const TESTER_ROLE_CONTEXT = {
  workspaces: [{ name: 'Acme Web', role: 'tester' }],
  orgs: [],
  isGlobalAdmin: false,
}

/** A Global-Admin viewer also holding workspace + org roles. The
 * strip names all three; the superadmin-scoped events fence into the
 * Platform section regardless of their `group` field. */
const ADMIN_EVENTS = [
  ...TESTER_EVENTS,
  {
    type: 'agent.budget_tripped',
    label: 'Agent budget tripped',
    description: 'An agent hit its iteration cap and stopped mid-run.',
    group: 'Agents',
    scope: { kind: 'superadmin' },
    prefs: { inApp: true, email: false },
  },
  {
    type: 'model.health_failed',
    label: 'Model health check failed',
    description: 'A configured model stopped passing its health check.',
    group: 'Platform',
    scope: { kind: 'superadmin' },
    prefs: { inApp: true, email: true },
  },
]

const ADMIN_ROLE_CONTEXT = {
  workspaces: [{ name: 'Acme Web', role: 'admin' }],
  orgs: [{ name: 'Acme Inc', role: 'owner' }],
  isGlobalAdmin: true,
}

beforeEach(() => {
  emailStatus.value = 'on'
  apiMock.getPreferences
    .mockReset()
    .mockResolvedValue({ events: TESTER_EVENTS, roleContext: TESTER_ROLE_CONTEXT })
  apiMock.setPreferences.mockReset().mockImplementation(async (patch) => {
    // Echo the patched events back in the updated array.
    return TESTER_EVENTS.map((e) => {
      const patched = (patch as Record<string, { inApp: boolean; email: boolean }>)[e.type]
      return patched ? { ...e, prefs: patched } : e
    })
  })
})

afterEach(() => cleanup())

describe('AccountNotifications', () => {
  it('renders only the scoped events backend returned', async () => {
    render(<AccountNotifications />)
    await waitFor(() => expect(apiMock.getPreferences).toHaveBeenCalled())
    expect(await screen.findByText('Run failed')).toBeInTheDocument()
    expect(screen.getByText('Run regressed')).toBeInTheDocument()
    expect(screen.getByText(/Scheduled run failed to dispatch/i)).toBeInTheDocument()
    // agent.budget_tripped is NOT in the backend response → not rendered.
    expect(screen.queryByText('Agent budget tripped')).not.toBeInTheDocument()
    expect(screen.queryByText('New member invited')).not.toBeInTheDocument()
  })

  it('initial checked state mirrors the loaded matrix', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))
    expect(screen.getByLabelText('Run failed — in-app notifications')).toBeChecked()
    expect(screen.getByLabelText('Run failed — email notifications')).not.toBeChecked()
    expect(screen.getByLabelText(/Scheduled run failed to dispatch.*email/i)).toBeChecked()
  })

  it('Save + Reset are disabled until the user toggles something', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /reset/i })).toBeDisabled()
  })

  it('toggling stages locally and does NOT fire a PUT until Save', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    const emailCheckbox = screen.getByLabelText('Run failed — email notifications')
    expect(emailCheckbox).not.toBeChecked()
    fireEvent.click(emailCheckbox)

    // Local state flips immediately.
    expect(screen.getByLabelText('Run failed — email notifications')).toBeChecked()
    // Save + Reset enable.
    expect(screen.getByRole('button', { name: /save changes/i })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /reset/i })).not.toBeDisabled()
    // PUT has NOT fired.
    expect(apiMock.setPreferences).not.toHaveBeenCalled()
  })

  it('Save sends only the changed entries and shows Saved confirmation', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    fireEvent.click(screen.getByLabelText('Run failed — email notifications'))
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    await waitFor(() => expect(apiMock.setPreferences).toHaveBeenCalled())
    // Only the touched event is in the patch — untouched ones are absent.
    expect(apiMock.setPreferences).toHaveBeenCalledWith({
      'run.failed': { inApp: true, email: true },
    })
    expect(await screen.findByText('Saved.')).toBeInTheDocument()
    // Buttons return to disabled once the dirty diff clears.
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled()
  })

  it('Reset reverts local edits to the saved baseline', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    fireEvent.click(screen.getByLabelText('Run failed — email notifications'))
    expect(screen.getByLabelText('Run failed — email notifications')).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: /reset/i }))
    expect(screen.getByLabelText('Run failed — email notifications')).not.toBeChecked()
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled()
    expect(apiMock.setPreferences).not.toHaveBeenCalled()
  })

  it('surfaces inline error on save failure and keeps local edits', async () => {
    apiMock.setPreferences.mockRejectedValueOnce(new Error('mongo down'))
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    fireEvent.click(screen.getByLabelText('Run failed — email notifications'))
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/mongo down/i)
    })
    // Local edit stays so the user can retry without re-toggling.
    expect(screen.getByLabelText('Run failed — email notifications')).toBeChecked()
    expect(screen.getByRole('button', { name: /save changes/i })).not.toBeDisabled()
  })

  it('renders inline error on initial-load failure', async () => {
    apiMock.getPreferences.mockRejectedValueOnce(new Error('mongo down'))
    render(<AccountNotifications />)
    await waitFor(() => {
      expect(screen.getByText(/Failed to load notification preferences/i)).toBeInTheDocument()
    })
  })

  it('renders empty-state when backend returns no scoped events', async () => {
    apiMock.getPreferences.mockResolvedValueOnce({
      events: [],
      roleContext: { workspaces: [], orgs: [], isGlobalAdmin: false },
    })
    render(<AccountNotifications />)
    await waitFor(() => {
      expect(screen.getByText(/No notification preferences to manage yet/i)).toBeInTheDocument()
    })
  })

  // ── role-context strip + fenced Platform group ──

  it('strip names only the roles the viewer holds (workspace tester, no Platform)', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    const strip = screen.getByTestId('role-context-strip')
    expect(strip).toHaveTextContent(/You're seeing these options because you're/i)
    expect(strip).toHaveTextContent(/Workspace Tester · Acme Web/i)
    // A tester holds no org role and isn't a Global Admin → no org or
    // platform badge in the strip.
    expect(strip).not.toHaveTextContent(/Org/i)
    expect(strip).not.toHaveTextContent(/Global Admin/i)
    // …and no fenced Platform section appears for them.
    expect(screen.queryByTestId('platform-group')).not.toBeInTheDocument()
    expect(screen.queryByText('Agent budget tripped')).not.toBeInTheDocument()
  })

  it('per-group badges describe who sees each group', async () => {
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))
    // Runs is workspace-scoped to all three roles; Schedule is creator+team.
    expect(screen.getByText('Workspace · all roles')).toBeInTheDocument()
    expect(screen.getByText('Creator & team')).toBeInTheDocument()
  })

  it('Global Admin viewer: strip shows all three tiers and Platform group is fenced + labeled', async () => {
    apiMock.getPreferences.mockResolvedValueOnce({
      events: ADMIN_EVENTS,
      roleContext: ADMIN_ROLE_CONTEXT,
    })
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    const strip = screen.getByTestId('role-context-strip')
    expect(strip).toHaveTextContent(/Workspace Admin · Acme Web/i)
    expect(strip).toHaveTextContent(/Org Owner · Acme Inc/i)
    expect(strip).toHaveTextContent(/Global Admin/i)

    // The fenced Platform section exists, carries the internal-ops
    // note, and gathers BOTH superadmin events — including
    // `agent.budget_tripped`, whose `group` is 'Agents' but whose
    // scope routes it into the fenced section.
    const platform = screen.getByTestId('platform-group')
    expect(platform).toHaveTextContent(/only Global Admins see these/i)
    expect(platform).toHaveTextContent('Agent budget tripped')
    expect(platform).toHaveTextContent('Model health check failed')
  })

  it('with email off, hides the Email column and PDF picker and keeps saved email choices', async () => {
    emailStatus.value = 'off'
    apiMock.getPreferences.mockResolvedValue({
      events: [
        ...TESTER_EVENTS,
        {
          type: 'run.completed',
          label: 'Run completed (with PDF report)',
          description: 'Every test run that finishes — pass or fail.',
          group: 'Runs',
          scope: WORKSPACE_SCOPE,
          prefs: { inApp: false, email: true, settings: { pdfType: 'summary' } },
        },
      ],
      roleContext: TESTER_ROLE_CONTEXT,
    })
    render(<AccountNotifications />)
    await waitFor(() => screen.getByText('Run failed'))

    expect(screen.getByText(/This installation can't send email/)).toBeInTheDocument()
    expect(screen.queryByText('Email')).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/email notifications/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/PDF attached/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Run failed — in-app notifications'))
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
    await waitFor(() => expect(apiMock.setPreferences).toHaveBeenCalled())
    // Only the touched row is sent, so the saved email choice on
    // run.completed is left alone.
    expect(Object.keys(apiMock.setPreferences.mock.calls[0]![0] as object)).toEqual(['run.failed'])
  })
})
