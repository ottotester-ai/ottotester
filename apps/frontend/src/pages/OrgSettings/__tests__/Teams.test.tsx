/**
 * Org Settings → Teams tab tests.
 *
 * Coverage: a team's "members" button shows and hides its member list,
 * names that list for a screen reader, and loads the members the first
 * time it opens.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi, beforeEach } from 'vitest'
import type { OrgWithRole, Team } from '@/lib/api'

const apiState = vi.hoisted(() => ({ list: vi.fn(), listMembers: vi.fn() }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    teamsAPI: { ...actual.teamsAPI, list: apiState.list, listMembers: apiState.listMembers },
  }
})

const canState = vi.hoisted(() => ({ manage: false }))
vi.mock('@/hooks/useCanI', () => ({ useCanI: () => canState.manage }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn() }))

const { OrgTeams } = await import('../Teams')

const ACME: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'member',
  createdAt: '2026-01-01T00:00:00Z',
}

const QA: Team = {
  _id: 'team-qa',
  orgId: 'org-acme',
  name: 'QA',
  createdBy: 'u0',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}

beforeEach(() => {
  canState.manage = false
  apiState.list.mockReset().mockResolvedValue([QA])
  apiState.listMembers.mockReset().mockResolvedValue({
    members: [{ _id: 'm1', teamId: 'team-qa', userId: 'u1', addedBy: 'u0', addedAt: '2026-01-01T00:00:00Z' }],
    users: { u1: { name: 'Dana Lee', email: 'dana@example.com' } },
  })
})

it('opens the member list from the members button, which names the list it controls', async () => {
  render(<OrgTeams org={ACME} />)
  const trigger = await screen.findByRole('button', { name: /members/ })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  expect(apiState.listMembers).not.toHaveBeenCalled()

  await userEvent.click(trigger)

  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const panelId = trigger.getAttribute('aria-controls')
  expect(panelId).toBeTruthy()
  const panel = document.getElementById(panelId!)
  expect(panel).not.toBeNull()
  await waitFor(() => expect(panel).toHaveTextContent('Dana Lee'))
  expect(screen.getByRole('list')).toBeInTheDocument()
  expect(panel).toContainElement(screen.getByRole('list'))
  expect(apiState.listMembers).toHaveBeenCalledTimes(1)
  expect(trigger).toHaveTextContent('▾ 1 member(s)')

  // Closing hides the list, and opening again doesn't reload it.
  await userEvent.click(trigger)
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText('Dana Lee')).not.toBeInTheDocument()
  await userEvent.click(trigger)
  expect(await screen.findByText('Dana Lee')).toBeInTheDocument()
  expect(apiState.listMembers).toHaveBeenCalledTimes(1)
})

it('keeps the members button while the team is edited, so the open list stays named and can be closed', async () => {
  canState.manage = true
  render(<OrgTeams org={ACME} />)
  const trigger = await screen.findByRole('button', { name: /members/ })
  await userEvent.click(trigger)
  await screen.findByText('Dana Lee')

  await userEvent.click(screen.getByRole('button', { name: 'Edit' }))

  // The list is still open, and the button that names it is still there.
  const during = screen.getByRole('button', { name: /member\(s\)/ })
  expect(during).toHaveAttribute('aria-expanded', 'true')
  expect(document.getElementById(during.getAttribute('aria-controls')!)).toHaveTextContent('Dana Lee')
  await userEvent.click(during)
  expect(screen.queryByText('Dana Lee')).not.toBeInTheDocument()
})
