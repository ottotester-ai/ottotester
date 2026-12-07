/**
 * Org Settings → Members, on an installation that can't send email.
 *
 * The invite form says so and hands back the invitation link instead of
 * pretending an email went out, and every pending invitation offers its
 * link again. With email on, the form is the one that shipped before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const h = vi.hoisted(() => ({
  emailStatus: 'off' as 'loading' | 'on' | 'off',
  listMembers: vi.fn(),
  listInvitations: vi.fn(),
  createInvitation: vi.fn(),
  removeMember: vi.fn(),
  leave: vi.fn(),
}))

vi.mock('@/hooks/usePublicSettings', () => ({ useEmailStatus: () => h.emailStatus }))
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({
    state: { status: 'ready', identity: { user: { id: 'u-owner' } } },
    refreshIdentity: vi.fn(),
  }),
}))
vi.mock('@/hooks/useCanI', () => ({ useCanI: () => true }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    orgsAPI: {
      listMembers: h.listMembers,
      listInvitations: h.listInvitations,
      createInvitation: h.createInvitation,
      removeMember: h.removeMember,
      leave: h.leave,
    },
  }
})

import { OrgMembers } from '../Members'
import type { OrgWithRole } from '@/lib/api'

const org = { _id: 'org-1', name: 'Acme QA', role: 'owner' } as unknown as OrgWithRole

const samInvite = {
  id: 'inv-sam',
  email: 'sam@acme.test',
  role: 'member',
  status: 'pending',
  expiresAt: '2026-10-18T12:00:00.000Z',
  organizationId: 'org-1',
  inviterId: 'u-owner',
}

const writeText = vi.fn<(s: string) => Promise<void>>()

beforeEach(() => {
  h.emailStatus = 'off'
  h.listMembers.mockResolvedValue({ members: [] })
  h.listInvitations.mockResolvedValue([])
  h.createInvitation.mockResolvedValue(samInvite)
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderMembers() {
  return render(
    <MemoryRouter>
      <OrgMembers org={org} />
    </MemoryRouter>,
  )
}

async function invite(email: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'Invite member' }))
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } })
}

describe('Members with email off', () => {
  it('says no email can be sent and offers a link instead', async () => {
    renderMembers()
    await invite('sam@acme.test')

    expect(screen.getByText('Invite a teammate')).toBeTruthy()
    expect(screen.getByText(/This installation can't send email/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Send invitation' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create invite link' }))

    const link = (await screen.findByLabelText('Invitation link')) as HTMLInputElement
    expect(link.value).toBe(`${window.location.origin}/accept-invitation/inv-sam`)
    expect(screen.getByText('Invitation created for sam@acme.test')).toBeTruthy()
    expect(screen.getByText(/No email was sent/)).toBeTruthy()
  })

  it('copies the link and reads "Copied"', async () => {
    renderMembers()
    await invite('sam@acme.test')
    fireEvent.click(screen.getByRole('button', { name: 'Create invite link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy link' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy())
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/accept-invitation/inv-sam`)
  })

  it('closes the panel and reloads the list on Done', async () => {
    renderMembers()
    await invite('sam@acme.test')
    fireEvent.click(screen.getByRole('button', { name: 'Create invite link' }))
    h.listInvitations.mockResolvedValue([samInvite])
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }))

    await waitFor(() => expect(screen.queryByLabelText('Invitation link')).toBeNull())
    expect(await screen.findByRole('button', { name: 'Copy link for sam@acme.test' })).toBeTruthy()
  })

  it('offers Copy link on every pending invitation', async () => {
    h.listInvitations.mockResolvedValue([
      samInvite,
      { ...samInvite, id: 'inv-priya', email: 'priya@acme.test' },
    ])
    renderMembers()

    expect(await screen.findByRole('button', { name: 'Copy link for sam@acme.test' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy link for priya@acme.test' })).toBeTruthy()
  })
})

describe('Members when the clipboard is refused', () => {
  it('shows the pending invitation link as selectable text', async () => {
    h.emailStatus = 'off'
    writeText.mockRejectedValue(new Error('denied'))
    h.listInvitations.mockResolvedValue([samInvite])
    renderMembers()

    fireEvent.click(await screen.findByRole('button', { name: 'Copy link for sam@acme.test' }))

    const field = (await screen.findByLabelText(/Link to copy by hand/)) as HTMLInputElement
    expect(field.value).toBe(`${window.location.origin}/accept-invitation/inv-sam`)
  })
})

describe('Members with email on', () => {
  beforeEach(() => {
    h.emailStatus = 'on'
  })

  it('sends the invitation and shows no link', async () => {
    h.listInvitations.mockResolvedValue([samInvite])
    renderMembers()
    await invite('sam@acme.test')

    expect(screen.getByText('Invite by email')).toBeTruthy()
    expect(screen.queryByText(/This installation can't send email/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }))

    await waitFor(() => expect(screen.queryByLabelText('Email')).toBeNull())
    expect(screen.queryByLabelText('Invitation link')).toBeNull()
    expect(screen.queryByRole('button', { name: /Copy link/ })).toBeNull()
  })
})

describe('OrgMembers — a failed remove or leave', () => {
  const member = (id: string, role: string, email: string) => ({
    id: `m-${id}`, organizationId: 'org-1', userId: id, role, createdAt: '2026-10-01T00:00:00.000Z',
    user: { id, email },
  })
  beforeEach(() => {
    h.listMembers.mockResolvedValue({ members: [
      member('u-owner', 'admin', 'me@acme.test'),
      member('u-boss', 'owner', 'boss@acme.test'),
      member('u-sam', 'member', 'sam@acme.test'),
    ] })
  })

  it("names each row's role drop-down for its person", async () => {
    renderMembers()
    expect(await screen.findByRole('button', { name: /Role for sam@acme\.test/ })).toBeInTheDocument()
  })

  // The page behind an open dialog is hidden from screen readers, so the
  // error has to show in the dialog, which stays open.
  it('shows why a remove failed in its dialog', async () => {
    h.removeMember.mockRejectedValue(new Error('Only an owner can remove members'))
    renderMembers()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    const dialog = screen.getByRole('dialog', { name: 'Remove member' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Only an owner can remove members')
  })

  it('shows why leaving failed in its dialog', async () => {
    h.leave.mockRejectedValue(new Error('Server unavailable'))
    renderMembers()
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }))
    const dialog = screen.getByRole('dialog', { name: 'Leave organization' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Server unavailable')
  })
})
