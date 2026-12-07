/**
 * /admin/scheduled-jobs catalog page tests.
 *
 * Mocks the API client at module scope so no network harness is
 * needed. Coverage:
 *   - Page heading + the read-from-Mongo guidance copy renders.
 *   - Catalog rows render with the schedule, status pill, and
 *     timestamps.
 *   - "Code-owned" badge appears for code-owned-schedule rows.
 *   - "No longer registered" banner appears for un-registered rows
 *     and Delete is the only action shown for that row.
 *   - Pause / Resume / Run now buttons trigger the API and refetch.
 *   - Audit-toast confirmations fire on every successful mutation.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { chooseOption, optionLabels, selectedValue } from '@/__tests__/chooseOption'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  patch: vi.fn(),
  runNow: vi.fn(),
  delete: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminScheduledJobsAPI: {
      list: apiState.list,
      get: apiState.get,
      patch: apiState.patch,
      runNow: apiState.runNow,
      delete: apiState.delete,
    },
  }
})

const toastState = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('@/hooks/useToast', () => ({
  useToast: () => toastState.toast,
}))

vi.mock('@/hooks/useUserTimezone', () => ({
  useUserTimezone: () => 'America/New_York',
}))

const { ScheduledJobsPage } = await import('../index')
const { ScheduledJobDetailPage } = await import('../Detail')
const { ScheduledJobConfigureDialog } = await import('../ConfigureDialog')

const baseRow = {
  jobId: 'a',
  cron: '0 */6 * * *',
  timezone: 'UTC',
  status: 'active' as const,
  onFailure: 'silent' as const,
  maxDurationSec: 60,
  displayName: 'Candidate-embedding backfill',
  description: 'retries candidate-tests whose embed call failed',
  definitionHash: 'h',
  editPolicy: 'schedule-editable' as const,
  registered: true,
  lastRunAt: null,
  lastRunStatus: null,
  nextRunAt: '2026-06-09T18:00:00.000Z',
  runInProgress: false,
}

beforeEach(() => {
  apiState.list.mockReset().mockResolvedValue({ jobs: [] })
  apiState.get.mockReset()
  apiState.patch.mockReset()
  apiState.runNow.mockReset()
  apiState.delete.mockReset()
  toastState.toast.mockReset()
  // Suppress confirm dialogs during tests.
  window.confirm = () => true
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/admin/scheduled-jobs']}>
      <ScheduledJobsPage />
    </MemoryRouter>,
  )
}

describe('ScheduledJobsPage', () => {
  it('renders the heading + guidance + table after fetch', async () => {
    apiState.list.mockResolvedValueOnce({ jobs: [baseRow] })
    renderPage()
    expect(screen.getByRole('heading', { name: 'Scheduled Jobs' })).toBeInTheDocument()
    expect(screen.getByText(/recurring background jobs/i)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText('Candidate-embedding backfill')).toBeInTheDocument()
    })
  })

  it('links the job name and the View details icon to the job\'s own page', async () => {
    apiState.list.mockResolvedValueOnce({ jobs: [baseRow] })
    renderPage()
    const name = await screen.findByRole('link', { name: /Candidate-embedding backfill/ })
    expect(name).toHaveAttribute('href', '/admin/scheduled-jobs/a')
    expect(screen.getByRole('link', { name: 'View details' })).toHaveAttribute('href', '/admin/scheduled-jobs/a')
  })

  it('shows the "Code-owned" badge for code-owned-schedule rows', async () => {
    apiState.list.mockResolvedValueOnce({
      jobs: [{ ...baseRow, jobId: 'sweep', displayName: 'Hard delete sweep', editPolicy: 'code-owned-schedule' }],
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Hard delete sweep')).toBeInTheDocument()
    })
    expect(screen.getByText('Code-owned')).toBeInTheDocument()
  })

  it('shows the "no longer registered" banner + Delete-only action for un-registered rows', async () => {
    apiState.list.mockResolvedValueOnce({
      jobs: [{ ...baseRow, registered: false, displayName: 'Orphan job' }],
    })
    renderPage()
    await waitFor(() => {
      expect(screen.getAllByText('Orphan job').length).toBeGreaterThan(0)
    })
    expect(screen.getByText(/no longer registered in code/i)).toBeInTheDocument()
    // Only Delete renders for unregistered rows; the other actions are absent.
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
  })

  it('pause click hits the API and fires a confirmation toast', async () => {
    apiState.list.mockResolvedValueOnce({ jobs: [baseRow] })
    apiState.patch.mockResolvedValueOnce({ ...baseRow, status: 'paused' })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Candidate-embedding backfill')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => {
      expect(apiState.patch).toHaveBeenCalledWith('a', { status: 'paused' })
    })
    await waitFor(() => {
      expect(toastState.toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: 'success' }),
      )
    })
  })

  it('Run now click hits the API and fires a confirmation toast', async () => {
    apiState.list.mockResolvedValue({ jobs: [baseRow] })
    apiState.runNow.mockResolvedValueOnce({ runId: 'run-123' })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Candidate-embedding backfill')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }))
    await waitFor(() => {
      expect(apiState.runNow).toHaveBeenCalledWith('a')
    })
    await waitFor(() => {
      expect(toastState.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'success',
          title: 'Run started',
        }),
      )
    })
  })

  it('Run now is disabled when a run is already in progress', async () => {
    apiState.list.mockResolvedValueOnce({ jobs: [{ ...baseRow, runInProgress: true }] })
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('Candidate-embedding backfill')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  })

  it('surfaces an API error via the error banner', async () => {
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    await waitFor(() => {
      expect(screen.getByText('boom')).toBeInTheDocument()
    })
  })
})

/**
 * A job that does not apply to this install (a price list for a supplier
 * with no key) reads Off, says what it waits for, and offers no Run now.
 */
describe('jobs that do not apply here', () => {
  const off = {
    reason: 'Off until this install has an Anthropic key.',
    turnsOnWhen: 'It turns on by itself once the key is set and the server restarts.',
  }
  const offRow = { ...baseRow, displayName: 'Anthropic model list', editPolicy: 'code-owned-schedule' as const, off }

  async function rendered(row: Record<string, unknown>) {
    apiState.list.mockResolvedValue({ jobs: [row] })
    renderPage()
    await screen.findByText('Anthropic model list')
  }

  it('reads Off in place of Active, says why, shows off for the next run, and has no Run now', async () => {
    await rendered(offRow)
    expect(screen.getByText('Off')).toBeInTheDocument()
    expect(screen.queryByText('Active')).not.toBeInTheDocument()
    expect(screen.getByText('Off until this install has an Anthropic key.')).toBeInTheDocument()
    expect(screen.getByText('off')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
    // Pause stays: the operator can still decide it should stay off.
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()
  })

  it('reads Off in place of a failed last run', async () => {
    await rendered({ ...offRow, lastRunStatus: 'failed', lastRunAt: '2026-06-09T06:00:00.000Z' })
    expect(screen.getByText('Off')).toBeInTheDocument()
    expect(screen.queryByText(/Last run failed/)).not.toBeInTheDocument()
  })

  it('keeps a paused job Paused, with the sentence beside it', async () => {
    await rendered({ ...offRow, status: 'paused' })
    expect(screen.getByText('Paused')).toBeInTheDocument()
    expect(screen.queryByText('Off')).not.toBeInTheDocument()
    expect(screen.getByText('Off until this install has an Anthropic key.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
  })

  it('keeps a disabled job Disabled, with the sentence and Re-enable', async () => {
    await rendered({ ...offRow, status: 'disabled' })
    expect(screen.getByText('Disabled')).toBeInTheDocument()
    expect(screen.getByText('Off until this install has an Anthropic key.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Re-enable' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
  })

  it('still shows Running while a run is under way', async () => {
    await rendered({ ...offRow, runInProgress: true })
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('says why and what turns it on under the title of its own page, with no Run now', async () => {
    apiState.get.mockResolvedValue({ job: offRow, recentRuns: [] })
    render(
      <MemoryRouter initialEntries={['/admin/scheduled-jobs/a']}>
        <Routes>
          <Route path="/admin/scheduled-jobs/:jobId" element={<ScheduledJobDetailPage />} />
        </Routes>
      </MemoryRouter>,
    )
    const line = await screen.findByTestId('job-off')
    expect(line).toHaveTextContent(
      'Off Off until this install has an Anthropic key. It turns on by itself once the key is set and the server restarts.',
    )
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()
  })

  it('shows no turn-on sentence when nothing an operator adds would turn it on', async () => {
    apiState.get.mockResolvedValue({
      job: { ...offRow, off: { reason: 'Off because this job does not apply to this install.' } },
      recentRuns: [],
    })
    render(
      <MemoryRouter initialEntries={['/admin/scheduled-jobs/a']}>
        <Routes>
          <Route path="/admin/scheduled-jobs/:jobId" element={<ScheduledJobDetailPage />} />
        </Routes>
      </MemoryRouter>,
    )
    const line = await screen.findByTestId('job-off')
    expect(line.textContent).not.toMatch(/turns on/)
  })
})

describe('the failure alert setting', () => {
  // Both stored values tell the Global Admins; each admin's own settings
  // pick how. So both show as one choice, and neither is rewritten.
  it.each(['email', 'slack'] as const)('shows a job stored as %s as Notify Global Admins', async (onFailure) => {
    apiState.get.mockResolvedValue({ job: { ...baseRow, onFailure }, recentRuns: [] })
    render(
      <MemoryRouter initialEntries={['/admin/scheduled-jobs/a']}>
        <Routes>
          <Route path="/admin/scheduled-jobs/:jobId" element={<ScheduledJobDetailPage />} />
        </Routes>
      </MemoryRouter>,
    )
    expect((await screen.findAllByText('Notify Global Admins')).length).toBeGreaterThan(0)
    expect(screen.queryByText(/email someone|slack/i)).not.toBeInTheDocument()
  })

  function renderDialog(onFailure: 'silent' | 'email' | 'slack') {
    apiState.get.mockResolvedValue({ job: { ...baseRow, onFailure }, recentRuns: [] })
    apiState.patch.mockResolvedValue({ job: baseRow })
    render(<ScheduledJobConfigureDialog jobId="a" open onClose={() => {}} onSaved={() => {}} />)
  }

  it('offers two choices and keeps a stored slack value when saved', async () => {
    renderDialog('slack')
    const select = await screen.findByLabelText('On failure')
    await waitFor(() => expect(selectedValue(select)).toBe('notify'))
    expect(optionLabels(select)).toEqual([
      'Silent (only the run record carries the failure)',
      'Notify Global Admins',
    ])
    await chooseOption(screen.getByLabelText('Status'), 'paused')
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(apiState.patch).toHaveBeenCalled())
    expect(apiState.patch.mock.calls[0][1]).not.toHaveProperty('onFailure')
  })

  it('saves email when a silent job starts notifying', async () => {
    renderDialog('silent')
    const select = await screen.findByLabelText('On failure')
    await waitFor(() => expect(selectedValue(select)).toBe('silent'))
    await chooseOption(select, 'notify')
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(apiState.patch).toHaveBeenCalledWith('a', { onFailure: 'email' }))
  })
})
