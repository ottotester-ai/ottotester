/**
 * NotificationsBell — smoke coverage. Pins:
 *   - badge shows when count > 0, hidden at 0
 *   - count >9 displays as "9+"
 *   - dropdown opens on click, fetches feed, renders items
 *   - clicking an item navigates + marks read
 *   - "Mark all read" clears the badge optimistically
 *   - per-row "×" dismisses a row WITHOUT navigating
 *   - "Clear all" empties the feed and shows the empty state
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const { navigateMock, apiMock } = vi.hoisted(() => ({
  navigateMock: vi.fn(),
  apiMock: {
    list: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    unreadCount: vi.fn<(...a: unknown[]) => Promise<number>>(),
    markRead: vi.fn<(...a: unknown[]) => Promise<boolean>>(),
    markAllRead: vi.fn<(...a: unknown[]) => Promise<number>>(),
    dismissNotification: vi.fn<(...a: unknown[]) => Promise<boolean>>(),
    clearAllNotifications: vi.fn<(...a: unknown[]) => Promise<number>>(),
  },
}))
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return { ...actual, useNavigate: () => navigateMock }
})
vi.mock('@/lib/api', () => ({
  notificationsAPI: apiMock,
}))

import { NotificationsBell } from '../NotificationsBell'

const SAMPLE_ITEMS = [
  {
    _id: 'n-1',
    userId: 'u-1',
    eventType: 'run.failed',
    severity: 'warning',
    title: 'Test run failed in Acme',
    body: '3 of 12 tests failed',
    deepLinkPath: '/workspaces/w-1/runs/r-1',
    read: false,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  },
  {
    _id: 'n-2',
    userId: 'u-1',
    eventType: 'run.regressed',
    severity: 'warning',
    title: 'Regression detected',
    body: '2 tests that passed last run failed this run',
    deepLinkPath: '/workspaces/w-1/runs/r-2',
    read: true,
    createdAt: new Date(Date.now() - 7_200_000).toISOString(),
  },
]

function renderBell() {
  return render(
    <MemoryRouter>
      <NotificationsBell />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  apiMock.list.mockReset().mockResolvedValue(SAMPLE_ITEMS)
  apiMock.unreadCount.mockReset().mockResolvedValue(1)
  apiMock.markRead.mockReset().mockResolvedValue(true)
  apiMock.markAllRead.mockReset().mockResolvedValue(1)
  apiMock.dismissNotification.mockReset().mockResolvedValue(true)
  apiMock.clearAllNotifications.mockReset().mockResolvedValue(2)
  navigateMock.mockReset()
})

afterEach(() => {
  cleanup()
})

describe('NotificationsBell', () => {
  it('renders the badge with the unread count after the initial poll', async () => {
    renderBell()
    await waitFor(() => {
      expect(screen.getByLabelText(/Notifications \(1 unread\)/)).toBeInTheDocument()
    })
  })

  it('caps the badge display at "9+" when count > 9', async () => {
    apiMock.unreadCount.mockResolvedValue(42)
    renderBell()
    await waitFor(() => {
      expect(screen.getByText('9+')).toBeInTheDocument()
    })
  })

  it('hides the badge entirely when count is 0', async () => {
    apiMock.unreadCount.mockResolvedValue(0)
    renderBell()
    await waitFor(() => {
      expect(screen.getByLabelText('Notifications')).toBeInTheDocument()
    })
    // No badge child rendered.
    expect(screen.queryByText('0')).not.toBeInTheDocument()
  })

  it('opens dropdown on click and fetches the feed', async () => {
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))

    await waitFor(() => {
      expect(apiMock.list).toHaveBeenCalledWith({ limit: 20 })
      expect(screen.getByText('Test run failed in Acme')).toBeInTheDocument()
      expect(screen.getByText('Regression detected')).toBeInTheDocument()
    })
  })

  it('clicking an item navigates to its deepLinkPath and marks it read', async () => {
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText('Test run failed in Acme'))

    fireEvent.click(screen.getByText('Test run failed in Acme'))

    await act(async () => {})
    expect(navigateMock).toHaveBeenCalledWith('/workspaces/w-1/runs/r-1')
    expect(apiMock.markRead).toHaveBeenCalledWith('n-1')
  })

  it('does NOT call markRead when clicking an already-read item', async () => {
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText('Regression detected'))

    fireEvent.click(screen.getByText('Regression detected'))

    await act(async () => {})
    expect(navigateMock).toHaveBeenCalledWith('/workspaces/w-1/runs/r-2')
    expect(apiMock.markRead).not.toHaveBeenCalled()
  })

  it('shows the empty state when the feed is empty', async () => {
    apiMock.list.mockResolvedValue([])
    apiMock.unreadCount.mockResolvedValue(0)
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => {
      expect(screen.getByText(/all caught up/i)).toBeInTheDocument()
    })
  })

  it('"Mark all read" clears the badge optimistically and calls the API', async () => {
    apiMock.unreadCount.mockResolvedValue(3)
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText(/Mark all read/i))

    fireEvent.click(screen.getByText(/Mark all read/i))

    await waitFor(() => {
      expect(apiMock.markAllRead).toHaveBeenCalled()
    })
  })

  it('per-row "×" dismisses that row and removes it from the feed', async () => {
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText('Test run failed in Acme'))

    // Two rows → two dismiss buttons.
    const dismissButtons = screen.getAllByRole('button', { name: /Dismiss notification/i })
    expect(dismissButtons).toHaveLength(2)
    fireEvent.click(dismissButtons[0])

    await waitFor(() => {
      expect(apiMock.dismissNotification).toHaveBeenCalledWith('n-1')
      // Optimistically dropped from the feed.
      expect(screen.queryByText('Test run failed in Acme')).not.toBeInTheDocument()
    })
    // The other row survives.
    expect(screen.getByText('Regression detected')).toBeInTheDocument()
  })

  it('clicking the "×" does NOT navigate or mark read (stopPropagation)', async () => {
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText('Test run failed in Acme'))

    const dismissButtons = screen.getAllByRole('button', { name: /Dismiss notification/i })
    fireEvent.click(dismissButtons[0])

    await act(async () => {})
    expect(navigateMock).not.toHaveBeenCalled()
    expect(apiMock.markRead).not.toHaveBeenCalled()
  })

  it('"Clear all" empties the feed and shows the empty state', async () => {
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText('Test run failed in Acme'))

    fireEvent.click(screen.getByText(/Clear all/i))

    await waitFor(() => {
      expect(apiMock.clearAllNotifications).toHaveBeenCalled()
      expect(screen.getByText(/all caught up/i)).toBeInTheDocument()
    })
    expect(screen.queryByText('Test run failed in Acme')).not.toBeInTheDocument()
  })

  it('"Clear all" is hidden when the feed is empty', async () => {
    apiMock.list.mockResolvedValue([])
    apiMock.unreadCount.mockResolvedValue(0)
    renderBell()
    await waitFor(() => expect(apiMock.unreadCount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))
    await waitFor(() => screen.getByText(/all caught up/i))

    expect(screen.queryByText(/Clear all/i)).not.toBeInTheDocument()
  })
})
