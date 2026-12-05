/**
 * PersonPicker — finding a colleague without knowing their id.
 *
 * The behaviors worth pinning are the ones an admin hits in practice:
 * searching by email when you don't know how someone spells their name,
 * and getting a straight answer about a person who is already a member
 * instead of an empty result.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const orgsAPIMock = { listMembers: vi.fn() }

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, orgsAPI: orgsAPIMock }
})

const { PersonPicker } = await import('@/components/PersonPicker')

function member(userId: string, name: string | undefined, email: string) {
  return {
    id: `om-${userId}`,
    organizationId: 'org-1',
    userId,
    role: 'member',
    createdAt: '2026-01-01T00:00:00.000Z',
    user: { id: userId, name, email },
  }
}

const MEMBERS = [
  member('u-ada', 'Ada Lovelace', 'ada@example.com'),
  member('u-charles', 'Charles Babbage', 'charles@example.com'),
  member('u-noname', undefined, 'noname@example.com'),
]

function Harness({ alreadyHasIds }: { alreadyHasIds?: string[] } = {}) {
  const [v, setV] = useState('')
  return (
    <div>
      <PersonPicker
        orgId="org-1"
        value={v}
        onChange={setV}
        alreadyHasIds={alreadyHasIds}
        alreadyHasLabel="Already has access"
        aria-label="person picker"
      />
      <div data-testid="picked">{v}</div>
    </div>
  )
}

async function openPicker() {
  await waitFor(() =>
    expect(screen.getByLabelText('person picker')).not.toBeDisabled(),
  )
  fireEvent.click(screen.getByLabelText('person picker'))
  return screen.findByPlaceholderText('Type a name or email')
}

beforeEach(() => {
  vi.clearAllMocks()
  orgsAPIMock.listMembers.mockResolvedValue({ members: MEMBERS })
})

describe('PersonPicker', () => {
  it('lists the organization members by name', async () => {
    render(<Harness />)
    await openPicker()
    const labels = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('Ada Lovelace'))).toBe(true)
    expect(labels.some((t) => t.includes('Charles Babbage'))).toBe(true)
  })

  it('reads the org member list rather than a bespoke search endpoint', async () => {
    render(<Harness />)
    await openPicker()
    expect(orgsAPIMock.listMembers).toHaveBeenCalledWith('org-1')
  })

  it('finds someone by email address', async () => {
    render(<Harness />)
    const search = await openPicker()
    fireEvent.change(search, { target: { value: 'charles@ex' } })
    const labels = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('Charles Babbage'))).toBe(true)
    expect(labels.some((t) => t.includes('Ada Lovelace'))).toBe(false)
  })

  it('emits the user id when someone is picked, never showing it', async () => {
    render(<Harness />)
    await openPicker()
    fireEvent.mouseDown(screen.getByText('Ada Lovelace'))
    await waitFor(() => expect(screen.getByTestId('picked').textContent).toBe('u-ada'))
    // The value handed to the caller is the id, but the control itself
    // shows the person — the admin never sees or handles an id.
    const trigger = screen.getByLabelText('person picker')
    expect(trigger.textContent).toContain('Ada Lovelace')
    expect(trigger.textContent).not.toContain('u-ada')
  })

  it('falls back to the email when a member has no name', async () => {
    render(<Harness />)
    await openPicker()
    expect(screen.getByText('noname@example.com')).toBeInTheDocument()
  })

  it('shows an existing member marked, and refuses to pick them', async () => {
    render(<Harness alreadyHasIds={['u-ada']} />)
    await openPicker()

    // Visible, with the reason — an empty result would not tell the
    // admin why their colleague is missing.
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText(/Already has access/)).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByText('Ada Lovelace'))
    expect(screen.getByTestId('picked').textContent).toBe('')
  })

  it('still allows picking someone who is not already a member', async () => {
    render(<Harness alreadyHasIds={['u-ada']} />)
    await openPicker()
    fireEvent.mouseDown(screen.getByText('Charles Babbage'))
    await waitFor(() => expect(screen.getByTestId('picked').textContent).toBe('u-charles'))
  })

  it('drops the previous organization\'s people when the org changes', async () => {
    // Otherwise the picker keeps offering the old org's members until
    // the new request resolves, briefly showing people from an
    // organization the admin is no longer working in.
    const OTHER = [member('u-grace', 'Grace Hopper', 'grace@other.com')]
    orgsAPIMock.listMembers.mockResolvedValueOnce({ members: MEMBERS })

    function Switcher({ orgId }: { orgId: string }) {
      return (
        <PersonPicker orgId={orgId} value="" onChange={() => {}} aria-label="person picker" />
      )
    }
    const { rerender } = render(<Switcher orgId="org-1" />)
    await waitFor(() =>
      expect(screen.getByLabelText('person picker')).not.toBeDisabled(),
    )

    // Second org's fetch never settles, so the picker is observed mid-transition.
    orgsAPIMock.listMembers.mockReturnValueOnce(new Promise(() => {}))
    rerender(<Switcher orgId="org-2" />)

    // Disabled again (loading), and the first org's people are gone.
    await waitFor(() => expect(screen.getByLabelText('person picker')).toBeDisabled())
    fireEvent.click(screen.getByLabelText('person picker'))
    expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument()
    expect(OTHER).toHaveLength(1)
  })

  it('surfaces a plain message when the member list cannot be loaded', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    orgsAPIMock.listMembers.mockRejectedValueOnce(new Error('ECONNREFUSED 10.0.0.1:443'))
    render(<Harness />)
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        "We couldn't load the people in this organization",
      ),
    )
    // The thrown text is developer wording — it belongs in the console,
    // not in front of someone trying to add a teammate.
    expect(screen.getByRole('alert').textContent).not.toContain('ECONNREFUSED')
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('says so when the organization has nobody else in it', async () => {
    orgsAPIMock.listMembers.mockResolvedValueOnce({ members: [] })
    render(<Harness />)
    await waitFor(() =>
      expect(
        screen.getByText(/There is nobody else in this organization yet/),
      ).toBeInTheDocument(),
    )
  })
})
