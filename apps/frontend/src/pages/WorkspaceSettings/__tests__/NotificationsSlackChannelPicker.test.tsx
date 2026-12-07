/**
 * The Slack channel picker: a disconnect that fails shows why in its
 * dialog. The page behind an open dialog is hidden from screen readers,
 * so an error shown there would never be read out. Its way back to
 * Integrations is a link, carrying the channel just added.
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
  addIntegration: vi.fn(),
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

function renderPicker() {
  return render(
    <MemoryRouter initialEntries={['/x?install=inst-1']}>
      <ConfirmProvider>
        <NotificationsSlackChannelPicker workspace={{ _id: 'ws-1', name: 'QA' } as never} />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

const INTEGRATIONS = '/workspaces/ws-1/settings/workspace/integrations'

describe('NotificationsSlackChannelPicker — back to Integrations', () => {
  it('links back to Integrations when the channels fail to load', async () => {
    slack.listInstalls.mockRejectedValue(new Error('Slack is down'))
    slack.listIntegrations.mockResolvedValue([])
    slack.listChannels.mockResolvedValue([])
    renderPicker()
    const back = await screen.findByRole('link', { name: 'Back to Integrations' })
    expect(back).toHaveAttribute('href', INTEGRATIONS)
  })

  it('links to Integrations, with the channel just added as wizardChannel', async () => {
    slack.listInstalls.mockResolvedValue([{ _id: 'inst-1', slackTeamName: 'Acme', slackTeamDomain: 'acme' }])
    slack.listIntegrations.mockResolvedValue([])
    slack.listChannels.mockResolvedValue([{ id: 'C1', name: 'general', is_private: false, num_members: 3 }])
    slack.addIntegration.mockResolvedValue({ _id: 'int-9' })
    renderPicker()
    const skip = await screen.findByRole('link', { name: 'Skip — finish setup' })
    expect(skip).toHaveAttribute('href', INTEGRATIONS)

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const next = await screen.findByRole('link', { name: 'Next: configure routing →' })
    expect(next).toHaveAttribute('href', `${INTEGRATIONS}?wizardChannel=int-9`)
  })
})
