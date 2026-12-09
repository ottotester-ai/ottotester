/**
 * Editing a schedule from the Runs page: the Edit Schedule dialog keeps its
 * own Settings and Schedule tabs, and the page's Completed and Scheduled
 * tabs stay its own.
 *
 * The dialog used to sit inside the page's tabs but outside a panel. React
 * Aria builds a tab row from everything inside the tabs that isn't in a
 * panel, so the page's row took the dialog's two tabs, and the dialog's own
 * row drew none. Its Schedule tab couldn't be reached.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ToastProvider } from '@/hooks/useToast'
import { ConfirmProvider } from '@/hooks/useConfirm'

const api = vi.hoisted(() => ({
  getAllRuns: vi.fn(),
  getAllSuites: vi.fn(),
  getAllSchedules: vi.fn(),
  getByApp: vi.fn(),
  listForVariant: vi.fn(),
  getActiveRuns: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testRunsAPI: { getAll: api.getAllRuns, update: vi.fn(), getLogs: vi.fn().mockResolvedValue({ logs: [], total: 0 }) },
    testSuitesAPI: { getAll: api.getAllSuites },
    scheduledRunsAPI: { getAll: api.getAllSchedules },
    variantsAPI: { getByApp: api.getByApp },
    runTemplatesAPI: { listForVariant: api.listForVariant },
    getActiveRuns: api.getActiveRuns,
    getTestRunStatus: vi.fn().mockResolvedValue(null),
    createWebSocketConnection: () => ({ close: vi.fn() }),
  }
})

vi.mock('@/hooks/useAppContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAppContext: () => ({ selectedAppId: 'app-1', selectedVariantId: 'v-1', apps: [{ id: 'app-1' }], appsLoaded: true }),
}))

const updateSuiteSchedule = vi.hoisted(() => vi.fn())
vi.mock('@/lib/createSuiteSchedule', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  updateSuiteSchedule,
}))

const Results = (await import('../Results')).default

const schedule = {
  _id: 'sched-1',
  variantId: 'v-1',
  applicationId: 'app-1',
  templateId: 'tpl-sched',
  name: 'Nightly suite',
  status: 'active',
  frequency: 'daily',
  cronExpression: '0 9 * * *',
  timezone: 'America/New_York',
  startDate: '2026-12-09T00:00:00.000Z',
  daysOfWeek: [],
}

beforeEach(() => {
  updateSuiteSchedule.mockReset().mockResolvedValue(undefined)
  api.getAllRuns.mockReset().mockResolvedValue({ runs: [] })
  api.getAllSuites.mockReset().mockResolvedValue([])
  api.getAllSchedules.mockReset().mockResolvedValue([schedule])
  api.getByApp.mockReset().mockResolvedValue([{ id: 'v-1', name: 'Default', applicationId: 'app-1' }])
  api.getActiveRuns.mockReset().mockResolvedValue([])
  api.listForVariant.mockReset().mockImplementation(async (_variantId: string, pool?: string) =>
    pool === 'scheduler'
      ? [{ id: 'tpl-sched', kind: 'replay', name: 'Nightly suite', phases: ['execute'] }]
      : [{ id: 'tpl-rep', kind: 'replay', isDefault: true }])
})

describe('editing a schedule on the Runs page', () => {
  it("keeps the dialog's tabs in the dialog, so its Schedule tab opens the timetable", async () => {
    const user = userEvent.setup()
    render(<ToastProvider><ConfirmProvider><MemoryRouter initialEntries={['/results']}><Results /></MemoryRouter></ConfirmProvider></ToastProvider>)

    await user.click(await screen.findByRole('tab', { name: /Scheduled/ }))
    await user.click(await screen.findByTitle('Edit'))
    const dialog = await screen.findByRole('dialog')

    // The page's row has only its own two tabs. (The open dialog hides the
    // page from screen readers, hence `hidden`.)
    const pageRow = screen.getByRole('tablist', { name: 'Runs', hidden: true })
    expect(within(pageRow).getAllByRole('tab', { hidden: true }).map((t) => t.textContent)).toEqual([expect.stringMatching(/^Completed/), expect.stringMatching(/^Scheduled/)])

    // The dialog's row has Settings and Schedule, and Schedule opens the timetable.
    const dialogRow = within(dialog).getByRole('tablist', { name: 'Run settings or schedule' })
    expect(within(dialogRow).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Settings', 'Schedule'])
    await user.click(within(dialogRow).getByRole('tab', { name: 'Schedule' }))
    expect(await within(dialog).findByText('Frequency')).toBeInTheDocument()
    expect(within(pageRow).getByRole('tab', { name: /Scheduled/, hidden: true })).toHaveAttribute('aria-selected', 'true')

    // Change it to weekly and save: the update carries the new timetable.
    await user.click(within(dialog).getByRole('radio', { name: 'Weekly' }))
    await user.click(within(dialog).getByRole('button', { name: 'Update Schedule' }))
    expect(updateSuiteSchedule).toHaveBeenCalledTimes(1)
    expect(updateSuiteSchedule.mock.calls[0][0]).toMatchObject({
      scheduleId: 'sched-1',
      templateId: 'tpl-sched',
      schedule: { frequency: 'weekly', timezone: 'America/New_York', startDate: '2026-12-09' },
    })
    // The dialog closes, and the page is still on Scheduled.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('tab', { name: /Scheduled/ })).toHaveAttribute('aria-selected', 'true')
  })
})
