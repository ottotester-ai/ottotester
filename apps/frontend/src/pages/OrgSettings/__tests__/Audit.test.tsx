/**
 * Org Settings → Audit tab tests.
 *
 * Coverage: renders server-redacted rows (actor / category badge /
 * description / result), the empty state, and the permission notice
 * (the API is not called without `audit.read`).
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi, beforeEach } from 'vitest'
import type { OrgAuditPage, OrgAuditRow, OrgWithRole } from '@/lib/api'

const apiState = vi.hoisted(() => ({ getAuditLog: vi.fn() }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, orgsAPI: { ...actual.orgsAPI, getAuditLog: apiState.getAuditLog } }
})

const canIState = vi.hoisted(() => ({ value: true }))
vi.mock('@/hooks/useCanI', () => ({ useCanI: () => canIState.value }))

// The reader's profile zone. UTC unless a test sets another.
const tzState = vi.hoisted(() => ({ value: 'UTC' }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => tzState.value }))

const { OrgAudit } = await import('../Audit')

const ACME: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}

function page(rows: OrgAuditRow[]): OrgAuditPage {
  return { rows, limit: 50, offset: 0 }
}

beforeEach(() => {
  canIState.value = true
  tzState.value = 'UTC'
  apiState.getAuditLog.mockReset()
})

it('renders a row with actor, category badge, and description', async () => {
  apiState.getAuditLog.mockResolvedValue(
    page([
      {
        id: 'e1',
        ts: '2026-06-03T14:32:00Z',
        actor: 'Alice Chen',
        category: 'members',
        action: 'member.role_changed',
        description: "Changed Dana Lee's role from Tester to Admin",
        result: 'success',
      },
    ]),
  )
  render(<OrgAudit org={ACME} />)
  await waitFor(() => expect(screen.getByText('Alice Chen')).toBeInTheDocument())
  expect(screen.getByText(/Changed Dana Lee's role from Tester to Admin/)).toBeInTheDocument()
  // "Members" appears as both the filter-bar facet chip and the row's
  // category badge — ≥2 confirms the row badge rendered (chip alone = 1).
  expect(screen.getAllByText('Members').length).toBeGreaterThanOrEqual(2)
})

it('shows the empty state when there is no activity', async () => {
  apiState.getAuditLog.mockResolvedValue(page([]))
  render(<OrgAudit org={ACME} />)
  await waitFor(() => expect(screen.getByText(/No activity yet/)).toBeInTheDocument())
})

it('shows a permission notice and never calls the API without audit.read', async () => {
  canIState.value = false
  render(<OrgAudit org={ACME} />)
  expect(screen.getByText(/Only owners and admins/)).toBeInTheDocument()
  expect(apiState.getAuditLog).not.toHaveBeenCalled()
})

it.each([
  ['UTC', '2026-06-06 12:34 UTC'],
  ['America/Los_Angeles', '2026-06-06 05:34 PDT'],
])("renders the row timestamp in the reader's profile zone (%s), named", async (zone, expected) => {
  // The forensic-surface convention: the stamp names its zone, so support
  // tickets and cross-team reads can still anchor on the same moment.
  tzState.value = zone
  apiState.getAuditLog.mockResolvedValue(
    page([
      {
        id: 'e2',
        ts: '2026-06-06T12:34:00Z',
        actor: 'Alice Chen',
        category: 'members',
        action: 'member.role_changed',
        description: 'Some action',
        result: 'success',
      },
    ]),
  )
  render(<OrgAudit org={ACME} />)
  await waitFor(() => expect(screen.getByText(expected)).toBeInTheDocument())
})

it('shows each result as a soft status: green when it worked, red when it failed', async () => {
  apiState.getAuditLog.mockResolvedValue(
    page([
      { id: 'ok', ts: '2026-06-06T12:34:00Z', actor: 'Alice Chen', category: 'members', action: 'member.role_changed', description: 'Changed a role', result: 'success' },
      { id: 'no', ts: '2026-06-06T12:35:00Z', actor: 'Alice Chen', category: 'members', action: 'member.role_changed', description: 'Tried a role', result: 'failure' },
    ]),
  )
  render(<OrgAudit org={ACME} />)
  expect(await screen.findByText('● OK')).toHaveClass('rounded-full', 'bg-green-100')
  expect(screen.getByText('● Fail')).toHaveClass('rounded-full', 'bg-red-100')
})

it('applies the actor filter on Enter, with the typed email trimmed', async () => {
  apiState.getAuditLog.mockResolvedValue(page([]))
  render(<OrgAudit org={ACME} />)
  const box = await screen.findByRole('searchbox', { name: 'Filter by actor email' })
  await userEvent.type(box, '  ada@example.com  {Enter}')
  await waitFor(() =>
    expect(apiState.getAuditLog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: 'ada@example.com' }),
    ),
  )
})

it('shows the categories as a radio group, and picking one filters by it', async () => {
  apiState.getAuditLog.mockResolvedValue(page([]))
  render(<OrgAudit org={ACME} />)
  const group = await screen.findByRole('radiogroup', { name: 'Category' })
  expect(group).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: 'All' })).toBeChecked()

  await userEvent.click(screen.getByRole('radio', { name: 'Teams' }))
  expect(screen.getByRole('radio', { name: 'Teams' })).toBeChecked()
  expect(screen.getByRole('radio', { name: 'All' })).not.toBeChecked()
  await waitFor(() =>
    expect(apiState.getAuditLog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ category: 'teams' }),
    ),
  )

  await userEvent.click(screen.getByRole('radio', { name: 'All' }))
  await waitFor(() =>
    expect(apiState.getAuditLog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ category: undefined }),
    ),
  )
})
