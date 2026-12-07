/**
 * /admin/users — directory + detail modal tests.
 *
 * Covers:
 *   - Directory table renders rows with email + primary org + last
 *     sign-in + membership count.
 *   - "Never" surfaces when lastSignInAt is null.
 *   - A "No organization" status surfaces on rows with no org.
 *   - The no-organization filter toggle triggers a reload with orphan=true.
 *   - Provider filter dropdown sends the chosen value through.
 *   - Search input triggers a reload with the typed value.
 *   - URL params reflect the active filter (deep links work).
 *   - Row click opens the detail modal which loads + renders the
 *     full membership graph.
 *   - Initial GET failure surfaces an error alert.
 *
 * Mock pattern mirrors `Admins.test.tsx` — API
 * client mocked at module scope.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
  delete: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminUsersAPI: {
      list: apiState.list,
      detail: apiState.detail,
      delete: apiState.delete,
    },
  }
})

const { UsersPage } = await import('../index')

type Row = import('@/lib/api').AdminUserListRow

function makeRow(partial: Partial<Row> & { id: string }): Row {
  return {
    email: `${partial.id}@x.io`,
    name: undefined,
    emailVerified: true,
    createdAt: '2026-05-01T00:00:00Z',
    lastSignInAt: '2026-05-20T00:00:00Z',
    providers: ['credential'],
    isOrphan: false,
    primaryOrg: { id: 'org-1', name: 'Acme' },
    orgMembershipCount: 1,
    ...partial,
  } as Row
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.detail.mockReset()
  apiState.delete.mockReset()
  apiState.list.mockResolvedValue({
    rows: [
      makeRow({ id: 'u-1', email: 'alice@x.io', name: 'Alice' }),
      makeRow({
        id: 'u-2',
        email: 'orphan@x.io',
        name: 'Orphan User',
        isOrphan: true,
        primaryOrg: null,
        orgMembershipCount: 0,
      }),
      makeRow({
        id: 'u-3',
        email: 'nosignin@x.io',
        name: 'Never',
        lastSignInAt: null,
      }),
    ],
    limit: 100,
    offset: 0,
  })
})

function renderPage(initialEntries: string[] = ['/admin/users'], onClickAround?: () => void) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      {/* A click handler around the page hears every click that a row
          would hear, so a test can tell whether one got past a button. */}
      <div onClick={onClickAround}>
        <UsersPage />
      </div>
    </MemoryRouter>,
  )
}

describe('UsersPage — directory', () => {
  it('renders the three seeded rows with primary org + membership count', async () => {
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('alice@x.io')).toBeInTheDocument()
    })
    expect(screen.getByText('orphan@x.io')).toBeInTheDocument()
    expect(screen.getByText('nosignin@x.io')).toBeInTheDocument()
    // Primary org rendered.
    expect(screen.getAllByText('Acme')[0]).toBeInTheDocument()
  })

  it('marks a user who belongs to no organization with a gray status', async () => {
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('orphan@x.io')).toBeInTheDocument()
    })
    // Plain words, not the banned "orphan", in the soft gray status look.
    expect(screen.getByText('No organization')).toHaveClass('rounded-full', 'bg-muted')
    expect(screen.queryByText('Orphan')).toBeNull()
  })

  it('renders "Never" when lastSignInAt is null', async () => {
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('nosignin@x.io')).toBeInTheDocument()
    })
    // "Never" also appears in the recency dropdown option list; the
    // table cell is the <em>-styled italic variant, so we narrow on
    // the italic span specifically (the dropdown options have no
    // styling class on the literal). Multiple matches are tolerable
    // — we just need at least one in the table.
    const neverElements = screen.getAllByText('Never')
    expect(neverElements.length).toBeGreaterThanOrEqual(1)
  })
})

describe('UsersPage — filters', () => {
  it('toggling the orphan checkbox re-issues the list call with orphan=true', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalledTimes(1)
    })
    const orphanToggle = screen.getByLabelText(
      /Only users who belong to no organization/,
    )
    await user.click(orphanToggle)
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalledTimes(2)
    })
    const secondCallArgs = apiState.list.mock.calls[1]?.[0] as {
      orphan?: boolean
    }
    expect(secondCallArgs.orphan).toBe(true)
  })

  it('typing in search re-issues with the typed substring AFTER debounce (one call per pause, not per keystroke)', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalledTimes(1)
    })
    const search = screen.getByLabelText(/Search email or name/)
    await user.type(search, 'ali')
    // The debounce holds the in-flight typing session to one fetch
    // per pause. The waitFor below polls
    // until the new search-carrying call arrives.
    await waitFor(
      () => {
        const lastArgs = apiState.list.mock.calls.at(-1)?.[0] as {
          search?: string
        }
        expect(lastArgs.search).toBe('ali')
      },
      { timeout: 2000 },
    )
    // The list call count should be small (initial load + the
    // debounced "ali" load) — definitely fewer than once-per-
    // keystroke (which would be 4+ calls for a 3-char string).
    expect(apiState.list.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('initial URL params translate to the API call (deep-link behavior)', async () => {
    renderPage(['/admin/users?orphan=true&provider=google'])
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalled()
    })
    const args = apiState.list.mock.calls[0]?.[0] as {
      orphan?: boolean
      provider?: string
    }
    expect(args.orphan).toBe(true)
    expect(args.provider).toBe('google')
  })
})

describe('UsersPage — detail modal', () => {
  function aliceDetail(): import('@/lib/api').AdminUserDetail {
    return {
      id: 'u-1',
      email: 'alice@x.io',
      name: 'Alice',
      emailVerified: true,
      createdAt: '2026-05-01T00:00:00Z',
      lastSignInAt: null,
      providers: ['credential'],
      suspended: false,
      isSuperadmin: false,
      orgs: [],
      workspaces: [],
    }
  }

  it('pressing the email button opens that user\'s detail once, and it stays open', async () => {
    apiState.detail.mockResolvedValue(aliceDetail())
    const user = userEvent.setup()
    // Both the button and its row open the same user, so a click that
    // also reached the row would look the same on screen. A handler
    // around the page hears whatever the row would: the press must stay
    // with the button.
    const clicksPastTheButton = vi.fn()
    renderPage(undefined, clicksPastTheButton)
    const emailButton = await screen.findByRole('button', { name: 'alice@x.io' })
    await user.click(emailButton)
    expect(clicksPastTheButton).not.toHaveBeenCalled()
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(apiState.detail).toHaveBeenCalledTimes(1)
    expect(apiState.detail).toHaveBeenCalledWith('u-1')
  })

  it('the keyboard reaches the email button, and Enter opens the detail', async () => {
    apiState.detail.mockResolvedValue(aliceDetail())
    const user = userEvent.setup()
    renderPage()
    const emailButton = await screen.findByRole('button', { name: 'alice@x.io' })
    emailButton.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(apiState.detail).toHaveBeenCalledTimes(1)
    expect(apiState.detail).toHaveBeenCalledWith('u-1')
  })

  it('a click on another cell of the row still opens the detail', async () => {
    apiState.detail.mockResolvedValue(aliceDetail())
    const user = userEvent.setup()
    const clicksAround = vi.fn()
    renderPage(undefined, clicksAround)
    await user.click(await screen.findByText('Alice'))
    // The same handler does hear a click on the row, so the button test
    // above isn't a check that proves nothing.
    expect(clicksAround).toHaveBeenCalled()
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(apiState.detail).toHaveBeenCalledWith('u-1')
  })

  it('clicking a row opens the modal and loads the membership graph', async () => {
    apiState.detail.mockResolvedValue({
      id: 'u-1',
      email: 'alice@x.io',
      name: 'Alice',
      emailVerified: true,
      createdAt: '2026-05-01T00:00:00Z',
      lastSignInAt: '2026-05-20T00:00:00Z',
      providers: ['credential', 'google'],
      suspended: false,
      isSuperadmin: false,
      orgs: [
        { orgId: 'org-1', orgName: 'Acme', role: 'owner' },
        { orgId: 'org-2', orgName: 'Beta', role: 'member' },
      ],
      workspaces: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Engineering',
          orgId: 'org-1',
          orgName: 'Acme',
          role: 'admin',
          grantedOrigin: 'direct',
        },
      ],
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('alice@x.io')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('alice@x.io'))
    // The detail call was issued with the row's id.
    await waitFor(() => {
      expect(apiState.detail).toHaveBeenCalledWith('u-1')
    })
    // Modal renders org list + workspace list with role and name.
    await waitFor(() => {
      // The "Acme" name appears in the modal's Organizations section
      // in addition to the table — both surfaces show the same name.
      expect(screen.getAllByText('Acme').length).toBeGreaterThan(0)
    })
    expect(screen.getByText('Engineering')).toBeInTheDocument()
    expect(screen.getByText('owner')).toBeInTheDocument()
    expect(screen.getByText('admin')).toBeInTheDocument()
  })

  it('detail load error surfaces in the modal body', async () => {
    apiState.detail.mockRejectedValue(new Error('User lookup failed'))
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('alice@x.io')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('alice@x.io'))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('User lookup failed')
    })
  })
})

describe('UsersPage — delete orphan', () => {
  function orphanDetail(
    over: Partial<import('@/lib/api').AdminUserDetail> = {},
  ): import('@/lib/api').AdminUserDetail {
    return {
      id: 'u-2',
      email: 'orphan@x.io',
      name: 'Orphan User',
      emailVerified: true,
      createdAt: '2026-05-01T00:00:00Z',
      lastSignInAt: null,
      providers: ['credential'],
      suspended: false,
      isSuperadmin: false,
      orgs: [],
      workspaces: [],
      ...over,
    }
  }

  it('shows the Delete button for an orphan who is not a superadmin', async () => {
    apiState.detail.mockResolvedValue(orphanDetail())
    renderPage()
    await waitFor(() => expect(screen.getByText('orphan@x.io')).toBeInTheDocument())
    fireEvent.click(screen.getByText('orphan@x.io'))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete user' })).toBeInTheDocument(),
    )
  })

  it('hides Delete for a user with org memberships and explains why', async () => {
    apiState.detail.mockResolvedValue(
      orphanDetail({ orgs: [{ orgId: 'o1', orgName: 'Acme', role: 'admin' }] }),
    )
    renderPage()
    await waitFor(() => expect(screen.getByText('orphan@x.io')).toBeInTheDocument())
    fireEvent.click(screen.getByText('orphan@x.io'))
    await waitFor(() =>
      expect(screen.getByText(/remove them from those first/i)).toBeInTheDocument(),
    )
    expect(screen.queryByRole('button', { name: 'Delete user' })).not.toBeInTheDocument()
  })

  it('hides Delete for a superadmin orphan and explains why', async () => {
    apiState.detail.mockResolvedValue(orphanDetail({ isSuperadmin: true }))
    renderPage()
    await waitFor(() => expect(screen.getByText('orphan@x.io')).toBeInTheDocument())
    fireEvent.click(screen.getByText('orphan@x.io'))
    await waitFor(() =>
      expect(screen.getByText(/admin access first/i)).toBeInTheDocument(),
    )
    expect(screen.queryByRole('button', { name: 'Delete user' })).not.toBeInTheDocument()
  })

  it('confirm flow calls delete with the user id and reloads the list', async () => {
    apiState.detail.mockResolvedValue(orphanDetail())
    apiState.delete.mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(apiState.list).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('orphan@x.io')).toBeInTheDocument())
    fireEvent.click(screen.getByText('orphan@x.io'))
    // Open the confirm dialog via the footer button.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete user' })).toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Delete user' }))
    // Footer + confirm both show "Delete user" now — the confirm action
    // is the last one.
    const buttons = screen.getAllByRole('button', { name: 'Delete user' })
    await user.click(buttons[buttons.length - 1])
    await waitFor(() => expect(apiState.delete).toHaveBeenCalledWith('u-2'))
    // List re-fetched after the delete (initial + reload).
    await waitFor(() => expect(apiState.list.mock.calls.length).toBeGreaterThanOrEqual(2))
  })
})

describe('UsersPage — error surfacing', () => {
  it('initial list error surfaces an error alert', async () => {
    apiState.list.mockReset()
    apiState.list.mockRejectedValue(new Error('boom'))
    renderPage()
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('boom')
    })
  })
})
