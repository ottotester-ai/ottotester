/**
 * The Slack channel picker: a disconnect that fails shows why in its
 * dialog. The page behind an open dialog is hidden from screen readers,
 * so an error shown there would never be read out.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ConfirmProvider } from '@/hooks/useConfirm'

const slack = vi.hoisted(() => ({
  listInstalls: vi.fn(),
  listIntegrations: vi.fn(),
  listChannels: vi.fn(),
  disconnectInstall: vi.fn(),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, slackAPI: slack }
})

const { NotificationsSlackChannelPicker } = await import('../NotificationsSlackChannelPicker')

describe('NotificationsSlackChannelPicker — a failed disconnect', () => {
  it('shows why the disconnect failed in its dialog', async () => {
    slack.listInstalls.mockResolvedValue([{ _id: 'inst-1', slackTeamName: 'Acme', slackTeamDomain: 'acme' }])
    slack.listIntegrations.mockResolvedValue([])
    slack.listChannels.mockResolvedValue([])
    slack.disconnectInstall.mockRejectedValue(new Error('Slack did not answer'))
    render(
      <MemoryRouter initialEntries={['/x?install=inst-1']}>
        <ConfirmProvider>
          <NotificationsSlackChannelPicker workspace={{ _id: 'ws-1', name: 'QA' } as never} />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    const dialog = screen.getByRole('dialog', { name: 'Disconnect Slack workspace?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Failed to disconnect: Slack did not answer')
  })
})
