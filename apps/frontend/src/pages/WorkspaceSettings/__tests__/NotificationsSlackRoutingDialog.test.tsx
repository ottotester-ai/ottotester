/**
 * The Slack routing dialog's two tables: the channel's rows, and the
 * picker of app and variant pairs. Each is a named table, a head keeps
 * its hover text, and each switch, checkbox and button in a row does
 * only its own job.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const slack = vi.hoisted(() => ({
  listEligibleEvents: vi.fn(),
  listRoutingRules: vi.fn(),
  updateRoutingRow: vi.fn(),
  updateRoutingRowRunTypes: vi.fn(),
  removeRoutingRow: vi.fn(),
  addRoutingRows: vi.fn(),
}))
const apps = vi.hoisted(() => ({ getAll: vi.fn() }))
const variants = vi.hoisted(() => ({ getAll: vi.fn() }))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, slackAPI: slack, applicationsAPI: apps, variantsAPI: variants }
})

const { NotificationsSlackRoutingDialog } = await import('../NotificationsSlackRoutingDialog')

const RULE = {
  _id: 'rule-1', workspaceId: 'ws-1', integrationId: 'int-1',
  applicationId: 'app-1', variantId: 'var-1', runTypes: ['replay'],
  events: { 'run.failed': true }, createdAt: '', updatedAt: '',
}

function setUp() {
  slack.listEligibleEvents.mockResolvedValue([
    { type: 'run.failed', label: 'Run failed', description: 'A run ended with a failed test', group: 'runs', defaultOn: true },
  ])
  slack.listRoutingRules.mockResolvedValue([RULE])
  slack.updateRoutingRow.mockResolvedValue({})
  slack.updateRoutingRowRunTypes.mockResolvedValue({})
  slack.removeRoutingRow.mockResolvedValue({})
  apps.getAll.mockResolvedValue([{ _id: 'app-1', name: 'Shop' }])
  variants.getAll.mockResolvedValue([
    { _id: 'var-1', applicationId: 'app-1', name: 'Staging' },
    { _id: 'var-2', applicationId: 'app-1', name: 'Prod' },
  ])
  const onSaved = vi.fn()
  render(
    <NotificationsSlackRoutingDialog
      open
      workspaceId="ws-1"
      integration={{ _id: 'int-1', channelName: 'qa', channelIsPrivate: false } as never}
      onClose={() => {}}
      onSaved={onSaved}
      onToast={() => {}}
    />,
  )
}

describe('NotificationsSlackRoutingDialog tables', () => {
  it("names the routing table, keeps a head's hover text, and each control in a row does its own job", async () => {
    const user = userEvent.setup()
    setUp()
    const table = await screen.findByRole('grid', { name: 'Channel routing' })
    await within(table).findByText('Shop')
    expect(within(table).getByRole('columnheader', { name: /Run failed/ })).toHaveAttribute('title', 'A run ended with a failed test')

    await user.click(within(table).getByRole('switch', { name: 'Toggle Run failed for Shop / Staging' }))
    await waitFor(() => expect(slack.updateRoutingRow).toHaveBeenCalledTimes(1))
    expect(slack.updateRoutingRow).toHaveBeenCalledWith('ws-1', 'int-1', 'rule-1', { 'run.failed': false })

    await user.click(within(table).getByRole('checkbox', { name: /Toggle Generation for Shop \/ Staging/ }))
    await waitFor(() => expect(slack.updateRoutingRowRunTypes).toHaveBeenCalledTimes(1))

    await user.click(within(table).getByRole('button', { name: 'Remove row Shop / Staging' }))
    await waitFor(() => expect(slack.removeRoutingRow).toHaveBeenCalledWith('ws-1', 'int-1', 'rule-1'))
    expect(slack.updateRoutingRow).toHaveBeenCalledTimes(1)
  })

  it('names the picker table, marks a pair already added, and ticks a new one', async () => {
    const user = userEvent.setup()
    setUp()
    await screen.findByRole('grid', { name: 'Channel routing' })
    await user.click(screen.getByRole('button', { name: '+ Add a row' }))
    const picker = await screen.findByRole('grid', { name: 'App and variant pairs' })
    const rows = within(picker).getAllByRole('rowheader').map((c) => c.textContent)
    expect(rows).toEqual(['Shop', 'Shop'])
    expect(within(picker).getAllByText('already added')).toHaveLength(1)
    const box = within(picker).getByRole('checkbox', { name: /Add row for Shop \/ Prod \/ Replay/ })
    await user.click(box)
    expect(box).toBeChecked()
  })
})
