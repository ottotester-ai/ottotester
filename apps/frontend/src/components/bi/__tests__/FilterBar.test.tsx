/**
 * FilterBar — admin-cascade + per-tab dim gating.
 *
 * Now the FilterBar drops its dependency on
 * `useAppContextOptional` for the cross-org mount entirely — every
 * picker source is an `/api/admin/bi-pickers/*` fetch keyed off the
 * cascade parents (org → workspace → app → variant → typeahead).
 *
 * These tests mock the api modules at file scope so the FilterBar's
 * `useQuery` calls resolve against stubbed picker data, and pin:
 *
 *   - **Cascade gating** — child pickers only render after their
 *     parent is set; clearing the parent clears the child.
 *   - **Per-tab dim gating** — `supportedDims` hides pickers for
 *     dims the active tab doesn't support; URL state survives the
 *     hide (the parent already has the value, the picker just
 *     isn't rendered).
 *   - **DateRangePicker presets + custom inputs** — picking a
 *     preset clears `from/to`; picking a custom date clears
 *     `sinceDays`.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'

import { FilterBar, ALL_DIMS } from '../FilterBar'
import { AnalyticsScopeProvider } from '../scope'
import { optionValues, optionLabels } from '@/__tests__/chooseOption'

// Mock the admin picker + admin-orgs APIs at module scope. Each test
// reseeds the mock returns.
const mockListOrgs = vi.fn<() => Promise<unknown[]>>(() => Promise.resolve([]))
const mockListWorkspaces = vi.fn<() => Promise<unknown[]>>(() => Promise.resolve([]))
const mockListApplications = vi.fn<() => Promise<unknown[]>>(() => Promise.resolve([]))
const mockListVariants = vi.fn<() => Promise<unknown[]>>(() => Promise.resolve([]))
const mockListTestCases = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(() => Promise.resolve([]))
const mockListRuns = vi.fn<(opts?: unknown) => Promise<unknown[]>>(() => Promise.resolve([]))
const mockListModels = vi.fn<(opts?: unknown) => Promise<string[]>>(() => Promise.resolve([]))

// The rest of the module stays real, so the run kinds' names come from
// the same `runTypeDisplayLabel` the screens use.
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  adminOrgsAPI: {
    list: () => mockListOrgs(),
  },
  adminBiPickersAPI: {
    listWorkspaces: () => mockListWorkspaces(),
    listApplications: () => mockListApplications(),
    listVariants: () => mockListVariants(),
    listTestCases: (...args: unknown[]) => mockListTestCases(...args),
    listRuns: (opts: unknown) => mockListRuns(opts),
    listModels: (opts: unknown) => mockListModels(opts),
  },
}))

beforeEach(() => {
  mockListOrgs.mockReset().mockResolvedValue([])
  mockListWorkspaces.mockReset().mockResolvedValue([])
  mockListApplications.mockReset().mockResolvedValue([])
  mockListVariants.mockReset().mockResolvedValue([])
  mockListTestCases.mockReset().mockResolvedValue([])
  mockListRuns.mockReset().mockResolvedValue([])
  mockListModels.mockReset().mockResolvedValue([])
})

function wrap(ui: ReactNode): ReactNode {
  // Each test gets a fresh QueryClient — retries disabled so a
  // missed mock surfaces immediately. MemoryRouter kept for any
  // router-aware child primitive (the run picker itself no longer
  // navigates — it calls the `onOpenRun` callback the host supplies).
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  )
}

describe('FilterBar — admin cross-org cascade', () => {
  it('renders org + date-range + run-id when no org is set; hides downstream pickers', () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.getByText('Organization')).toBeInTheDocument()
    expect(screen.getByText('Date range')).toBeInTheDocument()
    expect(screen.getByText('Run')).toBeInTheDocument()
    // Workspace/app/variant/testCase pickers depend on a parent
    // being picked. None are picked yet.
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText('Application')).not.toBeInTheDocument()
    expect(screen.queryByText('Variant')).not.toBeInTheDocument()
    expect(screen.queryByText('Test case')).not.toBeInTheDocument()
  })

  it('shows workspace + application pickers when org is set', () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ orgId: 'org-1', sinceDays: 30 }} onChange={() => {}} />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.getByText('Workspace')).toBeInTheDocument()
    expect(screen.getByText('Application')).toBeInTheDocument()
    // variant + testCase still hidden — application not picked yet.
    expect(screen.queryByText('Variant')).not.toBeInTheDocument()
    expect(screen.queryByText('Test case')).not.toBeInTheDocument()
  })

  it('shows variant picker only when application is picked', () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{ orgId: 'org-1', workspaceId: 'ws-1', applicationId: 'app-1', sinceDays: 30 }}
            onChange={() => {}}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.getByText('Variant')).toBeInTheDocument()
    expect(screen.queryByText('Test case')).not.toBeInTheDocument()
  })

  it('shows test-case typeahead only when variant is picked', () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{
              orgId: 'org-1', workspaceId: 'ws-1',
              applicationId: 'app-1', variantId: 'v-1',
              sinceDays: 30,
            }}
            onChange={() => {}}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.getByText('Test case')).toBeInTheDocument()
  })
})

describe('FilterBar — test case picker', () => {
  const VARIANT_FILTER = {
    orgId: 'org-1', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1', sinceDays: 30,
  }

  it('is the shared combobox: the arrow keys and Enter pick a case, and "All test cases" clears it', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    mockListTestCases.mockResolvedValue([
      { id: 'tc-1', name: 'Checkout' },
      { id: 'tc-2', name: 'Login' },
    ])
    render(wrap(<AnalyticsScopeProvider scope={{ orgId: null }}><FilterBar filter={VARIANT_FILTER} onChange={onChange} /></AnalyticsScopeProvider>))
    const box = screen.getByRole('combobox', { name: 'Test case' })
    await user.click(box)
    await screen.findByRole('option', { name: 'Login' })
    // First is "All test cases", then the cases.
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}')
    expect(onChange).toHaveBeenLastCalledWith({ ...VARIANT_FILTER, testCaseId: 'tc-2' })
    expect(box).toHaveFocus()
    // Right after Enter, the box shows the picked case's name.
    expect(box).toHaveValue('Login')
    await user.click(screen.getByRole('option', { name: 'All test cases' }))
    expect(onChange).toHaveBeenLastCalledWith({ ...VARIANT_FILTER, testCaseId: undefined })
  })

  it('shows every case the server sends, 50 of them, under "All test cases"', async () => {
    const user = userEvent.setup()
    mockListTestCases.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({ id: `tc-${i}`, name: `Case ${i}` })))
    render(wrap(<AnalyticsScopeProvider scope={{ orgId: null }}><FilterBar filter={VARIANT_FILTER} onChange={() => {}} /></AnalyticsScopeProvider>))
    await user.click(screen.getByRole('combobox', { name: 'Test case' }))
    expect(await screen.findByRole('option', { name: 'Case 49' })).toBeInTheDocument()
    expect(screen.getAllByRole('option')).toHaveLength(51)
  })

  it('searches once typing pauses, not once per key', async () => {
    const user = userEvent.setup()
    mockListTestCases.mockResolvedValue([])
    render(wrap(<AnalyticsScopeProvider scope={{ orgId: null }}><FilterBar filter={VARIANT_FILTER} onChange={() => {}} /></AnalyticsScopeProvider>))
    await user.click(screen.getByRole('combobox', { name: 'Test case' }))
    await waitFor(() => expect(mockListTestCases).toHaveBeenCalled())
    mockListTestCases.mockClear()
    await user.keyboard('check')
    await waitFor(() => expect(mockListTestCases).toHaveBeenCalledWith('v-1', 'check'))
    // The four shorter words typed on the way weren't each searched.
    expect(mockListTestCases.mock.calls.filter(([, q]) => q !== '' && q !== 'check')).toHaveLength(0)
  })

  it("keeps the chosen case's name in the box, even when it sorts past the first 50", async () => {
    mockListTestCases.mockImplementation((_v: unknown, _q: unknown, pinned?: unknown) =>
      Promise.resolve(pinned === 'tc-77' ? [{ id: 'tc-77', name: 'Zebra export' }] : []))
    render(wrap(<AnalyticsScopeProvider scope={{ orgId: null }}><FilterBar filter={{ ...VARIANT_FILTER, testCaseId: 'tc-77' }} onChange={() => {}} /></AnalyticsScopeProvider>))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Test case' })).toHaveValue('Zebra export'))
  })
})

describe('FilterBar — per-tab dim gating', () => {
  it('hides every dim absent from supportedDims, even when its value is set', () => {
    // Tab supports only date-range. Org + workspace + application
    // values are in the URL/state but their pickers stay hidden —
    // URL state survives the tab switch.
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{ orgId: 'org-1', workspaceId: 'ws-1', applicationId: 'app-1', sinceDays: 30 }}
            onChange={() => {}}
            supportedDims={new Set(['dateRange'])}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.queryByText('Organization')).not.toBeInTheDocument()
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText('Application')).not.toBeInTheDocument()
    expect(screen.queryByText('Run')).not.toBeInTheDocument()
    expect(screen.getByText('Date range')).toBeInTheDocument()
  })

  it('renders every dim when supportedDims is ALL_DIMS (default behavior parity)', () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{ orgId: 'org-1', sinceDays: 30 }}
            onChange={() => {}}
            supportedDims={ALL_DIMS}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.getByText('Organization')).toBeInTheDocument()
    expect(screen.getByText('Workspace')).toBeInTheDocument()
    expect(screen.getByText('Application')).toBeInTheDocument()
    expect(screen.getByText('Date range')).toBeInTheDocument()
    expect(screen.getByText('Run')).toBeInTheDocument()
  })

  it('null supportedDims renders every dim (full filter bar)', () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{ orgId: 'org-1', sinceDays: 30 }}
            onChange={() => {}}
            supportedDims={null}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    expect(screen.getByText('Organization')).toBeInTheDocument()
    expect(screen.getByText('Workspace')).toBeInTheDocument()
  })
})

describe('FilterBar — DateRangePicker preset / custom mode switching', () => {
  it('picking a preset chip dispatches `sinceDays` and clears from/to', () => {
    const onChange = vi.fn()
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{ from: '2026-01-01', to: '2026-02-01' }}
            onChange={onChange}
            supportedDims={new Set(['dateRange'])}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    expect(onChange).toHaveBeenCalledWith({
      from: undefined,
      to: undefined,
      sinceDays: 7,
    })
  })

  it('typing a custom from-date clears sinceDays', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar
            filter={{ sinceDays: 30 }}
            onChange={onChange}
            supportedDims={new Set(['dateRange'])}
          />
        </AnalyticsScopeProvider>,
      ),
    )
    const from = screen.getAllByRole('group', { name: 'From date' })[0]!
    await user.click(within(from).getByRole('spinbutton', { name: /^month/ }))
    await user.keyboard('0315202')
    // Not a full date yet: the filter is left alone.
    expect(onChange).not.toHaveBeenCalled()
    await user.keyboard('6')
    expect(onChange).toHaveBeenCalledWith({
      from: '2026-03-15',
      sinceDays: undefined,
    })
  })
})

describe('FilterBar — clearing a custom date', () => {
  it('clears the From date from the filter when its year is deleted', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ from: '2026-03-15' }} onChange={onChange} supportedDims={new Set(['dateRange'])} />
        </AnalyticsScopeProvider>,
      ),
    )
    const from = screen.getAllByRole('group', { name: 'From date' })[0]!
    await user.click(within(from).getByRole('spinbutton', { name: /^year/ }))
    await user.keyboard('{Backspace}')
    expect(onChange).toHaveBeenLastCalledWith({ from: undefined, sinceDays: undefined })
  })
})

describe('FilterBar — run picker (with drill-down drawer)', () => {
  it('lists recent runs on focus and opens the drill-down drawer when one is picked', async () => {
    const onOpenRun = vi.fn()
    mockListRuns.mockResolvedValue([
      {
        runId: 'run-abc12345',
        completedAt: '2026-06-19T14:00:00Z',
        runType: 'replay',
        testsPassed: 12,
        testsFailed: 0,
        testsSkipped: 0,
      },
    ])
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} onOpenRun={onOpenRun} />
        </AnalyticsScopeProvider>,
      ),
    )
    // Focus opens the dropdown and triggers the recent-runs fetch.
    const user = userEvent.setup()
    const box = screen.getByPlaceholderText('Search recent runs…')
    await user.click(box)
    const optionText = await screen.findByText('✓ 12/12')
    // An option of the shared combobox: a real click picks it, and focus
    // stays in the box.
    await user.click(optionText.closest('[role=option]')!)
    expect(box).toHaveFocus()
    // Hands the runId to the host, which opens the drawer via `?run=`
    // without leaving the (filtered) dashboard.
    expect(onOpenRun).toHaveBeenCalledWith('run-abc12345')
  })

  it('names each recent run\'s kind as the rest of the app does', async () => {
    mockListRuns.mockResolvedValue([
      { runId: 'run-gen00001', completedAt: '2026-06-19T14:00:00Z', runType: 'discovery', testsPassed: 4, testsFailed: 0, testsSkipped: 0 },
      { runId: 'run-rep00002', completedAt: '2026-06-19T13:00:00Z', runType: 'replay', testsPassed: 17, testsFailed: 2, testsSkipped: 0 },
    ])
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} />
        </AnalyticsScopeProvider>,
      ),
    )
    await userEvent.setup().click(screen.getByPlaceholderText('Search recent runs…'))
    // Read each run's row, not the page: the Run type filter beside the
    // picker has its own "Generation" and "Replay" choices.
    const genRow = (await screen.findByText('✓ 4/4')).closest('[role=option]')!
    const repRow = screen.getByText('✕ 17/19').closest('[role=option]')!
    expect(genRow.firstElementChild?.firstElementChild?.textContent).toBe('Generation')
    expect(repRow.firstElementChild?.firstElementChild?.textContent).toBe('Replay')
    expect(genRow.textContent).not.toMatch(/discovery/i)
    // What a screen reader hears for the row says it in words.
    expect(genRow).toHaveAccessibleName(/^Generation, 4 of 4 passed, .+, run-gen0$/)
  })

  it('opens directly when a run id is pasted and Enter is pressed (paste fallback)', async () => {
    const user = userEvent.setup()
    const onOpenRun = vi.fn()
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} onOpenRun={onOpenRun} />
        </AnalyticsScopeProvider>,
      ),
    )
    const input = screen.getByPlaceholderText('Search recent runs…')
    await user.click(input)
    await user.paste('pasted-run-id-9000')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onOpenRun).toHaveBeenCalledWith('pasted-run-id-9000'))
    expect(onOpenRun).toHaveBeenCalledTimes(1)
  })

  it('Tab leaves the run picker without opening the highlighted run', async () => {
    const user = userEvent.setup()
    const onOpenRun = vi.fn()
    mockListRuns.mockResolvedValue([
      { runId: 'run-first001', completedAt: '2026-06-19T14:00:00Z', runType: 'replay', testsPassed: 1, testsFailed: 0, testsSkipped: 0 },
    ])
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} onOpenRun={onOpenRun} />
        </AnalyticsScopeProvider>,
      ),
    )
    const input = screen.getByPlaceholderText('Search recent runs…')
    await user.click(input)
    await screen.findByText('✓ 1/1')
    await user.keyboard('{ArrowDown}{Tab}')
    await new Promise((r) => setTimeout(r, 10))
    expect(onOpenRun).not.toHaveBeenCalled()
    expect(input).not.toHaveFocus()
  })

  it('picks a run with the arrow keys and Enter, opening it once', async () => {
    const user = userEvent.setup()
    const onOpenRun = vi.fn()
    mockListRuns.mockResolvedValue([
      { runId: 'run-first001', completedAt: '2026-06-19T14:00:00Z', runType: 'replay', testsPassed: 1, testsFailed: 0, testsSkipped: 0 },
      { runId: 'run-second02', completedAt: '2026-06-19T13:00:00Z', runType: 'replay', testsPassed: 2, testsFailed: 0, testsSkipped: 0 },
    ])
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} onOpenRun={onOpenRun} />
        </AnalyticsScopeProvider>,
      ),
    )
    const input = screen.getByPlaceholderText('Search recent runs…')
    await user.click(input)
    expect(await screen.findByRole('combobox', { name: 'Run' })).toBe(input)
    await screen.findByText('✓ 2/2')
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    // Enter picked from the list, so the paste fallback stays out of it.
    await new Promise((r) => setTimeout(r, 10))
    expect(onOpenRun).toHaveBeenCalledTimes(1)
    expect(onOpenRun).toHaveBeenCalledWith('run-second02')
  })

  it('scopes the recent-runs fetch to the custom date range (from/to) when set', async () => {
    render(
      wrap(
        <AnalyticsScopeProvider scope={{ orgId: null }}>
          <FilterBar filter={{ from: '2026-03-01', to: '2026-03-31' }} onChange={() => {}} />
        </AnalyticsScopeProvider>,
      ),
    )
    fireEvent.focus(screen.getByPlaceholderText('Search recent runs…'))
    await waitFor(() => expect(mockListRuns).toHaveBeenCalled())
    const arg = mockListRuns.mock.calls[0]?.[0] as { from?: string; to?: string }
    expect(arg.from).toBe('2026-03-01')
    expect(arg.to).toBe('2026-03-31')
  })
})

describe('FilterBar — run/agent/model filters', () => {
  it('renders Run type, Agent, and Model pickers (all run-grained tabs / ALL_DIMS)', async () => {
    mockListModels.mockResolvedValue(['anthropic:claude-3-5-sonnet', 'gpt-5.4-mini'])
    render(wrap(<FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} supportedDims={ALL_DIMS} />))
    expect(screen.getByText('Run type')).toBeInTheDocument()
    expect(screen.getByText('Agent')).toBeInTheDocument()
    expect(screen.getByText('Model')).toBeInTheDocument()
    // The model picker fetches its distinct-options list.
    await waitFor(() => expect(mockListModels).toHaveBeenCalled())
  })

  it('the Run type choices name the run kinds as the rest of the app does', () => {
    render(wrap(<FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} supportedDims={ALL_DIMS} />))
    const select = screen.getByText('Run type').parentElement!.querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!
    expect(optionLabels(select)).toEqual([
      'All run types', 'Generation', 'Generation (resumed)', 'Replay',
    ])
    // The values the server decodes stay as they were.
    expect(optionValues(select)).toEqual(['', 'discovery', 'discovery_resume', 'replay'])
  })

  it('the model picker is scoped by the active filter (org/app/runType/agent)', async () => {
    render(wrap(
      <FilterBar
        filter={{ orgId: 'org-1', applicationId: 'app-1', runType: 'replay', agent: 'generator', sinceDays: 30 }}
        onChange={() => {}}
        supportedDims={ALL_DIMS}
      />,
    ))
    await waitFor(() => expect(mockListModels).toHaveBeenCalled())
    const opts = mockListModels.mock.calls[0][0] as Record<string, unknown>
    expect(opts.applicationId).toBe('app-1')
    expect(opts.runType).toBe('replay')
    expect(opts.agent).toBe('generator')
  })

  it('hides the three filters when the tab does not support them', () => {
    const noNewDims = new Set([...ALL_DIMS].filter(d => d !== 'runType' && d !== 'agent' && d !== 'model'))
    render(wrap(<FilterBar filter={{ sinceDays: 30 }} onChange={() => {}} supportedDims={noNewDims} />))
    expect(screen.queryByText('Run type')).toBeNull()
    expect(screen.queryByText('Agent')).toBeNull()
    expect(screen.queryByText('Model')).toBeNull()
  })
})
