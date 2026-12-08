/**
 * /admin/agents/pricing — model-pricing page tests.
 *
 * Coverage:
 *   - Table renders with rows from the API + provenance badges.
 *   - Editing a numeric field + clicking Save calls `update` with the
 *     correct id + the changed field only.
 *   - Filter input narrows the visible rows by namePattern substring.
 *   - PUT failure surfaces an inline error message instead of "Saved."
 *
 * Mock pattern mirrors `Config.test.tsx` — the API client is mocked
 * at module scope so no network harness is needed.
 */
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { chooseOption } from '@/__tests__/chooseOption'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  coverage: vi.fn(),
  setCapabilityOverride: vi.fn(),
  appSettings: vi.fn(),
  runNow: vi.fn(),
  jobDetail: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminPricingAPI: {
      // `list()` now resolves `{ rows, retired }`. Adapting here rather
      // than at every fixture keeps the existing `mockResolvedValue([...])`
      // calls meaningful; a test that cares about retired models resolves the
      // full object and passes straight through.
      list: async () => {
        const r = await apiState.list()
        return Array.isArray(r) ? { rows: r, retired: [] } : r
      },
      coverage: apiState.coverage,
      setCapabilityOverride: apiState.setCapabilityOverride,
    },
    // The catalog reads the generator's bar for "Fits every agent".
    adminAppSettingsAPI: { get: () => apiState.appSettings() },
    // The suppliers card's Refresh now runs a job and waits for it.
    adminScheduledJobsAPI: { runNow: apiState.runNow, get: apiState.jobDetail },
    // Sub-nav fetches model-verification on mount; stub a clean
    // response so the pricing-page tests don't trip on a missing
    // network mock.
    adminModelVerificationAPI: {
      list: vi.fn().mockResolvedValue({ targets: [], anyNotWorking: false }),
      verify: vi.fn(),
      runAllNow: vi.fn(),
    },
  }
})

const { PricingPage } = await import('../index')

function makeRow(
  partial: Partial<import('@/lib/api').ModelPricingRow> & { _id: string; namePattern: string },
): import('@/lib/api').ModelPricingRow {
  return {
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 200,
    effectiveFrom: '2026-05-01T00:00:00Z',
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-15T00:00:00Z',
    ...partial,
  } as import('@/lib/api').ModelPricingRow
}

/** The catalog keeps its view in this browser. Tests start from a clean store,
 * with every column shown so the column-by-column tests below keep reading the
 * cells they were written for. The default ten-column view has its own tests. */
function startWithAllColumns(on = true): void {
  localStorage.clear()
  if (on) localStorage.setItem('ottotester.modelCatalog.showAllColumns', 'true')
}

beforeEach(() => {
  startWithAllColumns()
  apiState.appSettings.mockReset()
  apiState.appSettings.mockResolvedValue({
    agentCapabilityRequirements: {
      generator: {
        required: ['toolCalling'],
        bar: { minContextTokens: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] },
      },
    },
  })
  apiState.list.mockReset()
  apiState.setCapabilityOverride.mockReset()
  // Default coverage: empty (no in-use models). Tests can override
  // via apiState.coverage.mockResolvedValue(...) for the banner /
  // in-use filter / last-used column.
  apiState.coverage.mockReset()
  apiState.coverage.mockResolvedValue({ models: [], unpricedInUseCount: 0 })
  apiState.list.mockResolvedValue([
    makeRow({
      _id: 'r1',
      namePattern: 'anthropic:claude-3-5-sonnet',
      provider: 'anthropic',
      inputCentsPer1M: 300,
      outputCentsPer1M: 1500,
      _source: 'litellm',
    }),
    makeRow({
      _id: 'r2',
      namePattern: 'openai:gpt-5.4-mini',
      provider: 'openai',
      inputCentsPer1M: 25,
      outputCentsPer1M: 100,
      _source: 'litellm',
    }),
    makeRow({
      _id: 'r3',
      namePattern: 'discovered:unknown-model',
      _source: 'discovery',
      _unpriced: true,
      inputCentsPer1M: 0,
      outputCentsPer1M: 0,
    }),
  ])
})

/** Type into a controlled input and wait for React to have processed it.
 *
 * Mixing `fireEvent.change` (synchronous) with a following action that assumes
 * the resulting state update has landed is a real race. Applying the wait once,
 * here, means a new test cannot reintroduce it by copying a neighbor.
 *
 * Waiting on the input's own value is deliberate: it is the state update we
 * actually depend on, unlike a timer, which would only make the race rarer. */
async function typeInto(el: HTMLElement, value: string): Promise<void> {
  fireEvent.change(el, { target: { value } })
  await waitFor(() => expect((el as HTMLInputElement).value).toBe(value))
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PricingPage />
    </MemoryRouter>,
  )
}

/* The async budget this file used to set for itself now lives in
 * `vitest.setup.ts`, applied to the whole suite. Two places setting one
 * knob is how they drift, and the local value was set against a 5000ms
 * `testTimeout` it happened to equal — so every failure here surfaced as a bare
 * runner timeout instead of an assertion.
 *
 * The comment that stood here blamed this file's history on CI contention. That
 * was wrong, and worth recording because it sent more than one investigation
 * the wrong way: the file failed 2-in-8 running ALONE on an idle machine. The
 * real cause was a mount effect in `PricingRow` canceling the Edit click —
 * fixed in the component, not worked around here. */

describe('PricingPage — render contract', () => {
  it('renders the table with one row per pricing entry plus provenance badges', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: /Model catalog/i, level: 1 })).toBeInTheDocument()
    // Each row's namePattern shows up.
    expect(screen.getByText('anthropic:claude-3-5-sonnet')).toBeInTheDocument()
    expect(screen.getByText('openai:gpt-5.4-mini')).toBeInTheDocument()
    expect(screen.getByText('discovered:unknown-model')).toBeInTheDocument()
    // Provenance badges per row (each `_source` value visible). Two rows are
    // `litellm` now that nothing sits at `override`.
    expect(screen.getAllByText('litellm')).toHaveLength(2)
    expect(screen.getByText('discovery')).toBeInTheDocument()
    // No row can be pinned any more, so the badge is gone with the flag.
    expect(screen.queryByText('pinned')).not.toBeInTheDocument()
    // The `_unpriced: true` row shows the "unpriced" badge.
    expect(screen.getByText('unpriced')).toBeInTheDocument()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.list.mockReset()
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('PricingPage — filter', () => {
  it('narrows visible rows by namePattern substring (case-insensitive)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')

    const filter = screen.getByLabelText(/Filter by name pattern/i)
    await user.type(filter, 'CLAUDE')

    expect(screen.getByText('anthropic:claude-3-5-sonnet')).toBeInTheDocument()
    expect(screen.queryByText('openai:gpt-5.4-mini')).toBeNull()
    expect(screen.queryByText('discovered:unknown-model')).toBeNull()

    // Clearing the filter restores everything.
    await user.clear(filter)
    expect(screen.getByText('openai:gpt-5.4-mini')).toBeInTheDocument()
  })

  it('shows "No rows match" copy when the filter excludes everything', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')

    await user.type(screen.getByLabelText(/Filter by name pattern/i), 'zzznomatch')
    expect(screen.getByText(/No rows match the filter/i)).toBeInTheDocument()
  })
})

describe('PricingPage — the price is not editable', () => {
  it('offers no way to change a rate', async () => {
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')

    const rowEl = screen.getByText('anthropic:claude-3-5-sonnet').closest('tr')!
    // The three controls the removed flow needed. Asserting all three
    // because removing only the button would leave the inputs typeable and
    // the removal would look done.
    expect(within(rowEl).queryByRole('button', { name: /^Edit$/i })).toBeNull()
    expect(within(rowEl).queryByRole('button', { name: /^Save$/i })).toBeNull()
    expect(within(rowEl).queryByRole('spinbutton')).toBeNull()
  })

  it('still shows every rate', async () => {
    // The screen is a reference for what models cost. Removing the edit must
    // not remove the numbers, which is the failure mode of deleting a form.
    renderPage()
    const rowEl = (await screen.findByText('anthropic:claude-3-5-sonnet')).closest('tr')!
    expect(within(rowEl).getByText('300')).toBeInTheDocument()
    expect(within(rowEl).getByText('1500')).toBeInTheDocument()
  })

  it('saves a vision correction on the click, through the capability route', async () => {
    // The vision flag used to ride along with the rate edit. It moved to the
    // capability route, which cannot touch a price, so the row keeps
    // refreshing from upstream after a correction.
    apiState.setCapabilityOverride.mockResolvedValueOnce(
      makeRow({
        _id: 'r1',
        namePattern: 'anthropic:claude-3-5-sonnet',
        provider: 'anthropic',
        inputCentsPer1M: 300,
        outputCentsPer1M: 1500,
        imageInput: true,
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')

    const rowEl = screen.getByText('anthropic:claude-3-5-sonnet').closest('tr')!
    const toggle = within(rowEl).getByRole('checkbox', { name: /vision enabled/i })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)

    await waitFor(() =>
      expect(apiState.setCapabilityOverride).toHaveBeenCalledWith('r1', 'imageInput', true),
    )
    // And no second click: there is no Save button to look for.
    expect(within(rowEl).queryByRole('button', { name: /^Save$/i })).toBeNull()
  })

  it('surfaces a failed correction inline, and does not claim it saved', async () => {
    apiState.setCapabilityOverride.mockRejectedValueOnce(new Error('forbidden'))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')

    const rowEl = screen.getByText('anthropic:claude-3-5-sonnet').closest('tr')!
    await user.click(within(rowEl).getByRole('checkbox', { name: /vision enabled/i }))

    expect(await within(rowEl).findByRole('alert')).toHaveTextContent('forbidden')
    expect(within(rowEl).queryByText('Saved.')).toBeNull()
  })
})

describe('PricingPage — coverage banner + in-use filter', () => {
  it('renders the red banner when in-use models lack pricing', async () => {
    apiState.coverage.mockResolvedValue({
      models: [
        {
          modelSpec: 'anthropic:claude-3-7-sonnet',
          provider: 'anthropic',
          model: 'claude-3-7-sonnet',
          totalTokens: 12345,
          runCount: 3,
          lastSeenAt: '2026-05-22T10:00:00Z',
          isPriced: false,
        },
      ],
      unpricedInUseCount: 1,
    })
    renderPage()
    expect(await screen.findByText(/1 model in use has no pricing/)).toBeInTheDocument()
  })

  it('renders the green banner when every in-use model is priced', async () => {
    apiState.coverage.mockResolvedValue({
      models: [
        {
          modelSpec: 'anthropic:claude-3-5-sonnet',
          provider: 'anthropic',
          model: 'claude-3-5-sonnet',
          totalTokens: 12345,
          runCount: 3,
          lastSeenAt: '2026-05-22T10:00:00Z',
          isPriced: true,
        },
      ],
      unpricedInUseCount: 0,
    })
    renderPage()
    expect(await screen.findByText(/Every in-use model has pricing assigned/)).toBeInTheDocument()
  })

  it('the In use preset scopes the table to in-use rows', async () => {
    // r1 is in use, r2 is not. Both are in the catalog (r2 is a stale
    // row nothing is consuming) — the toggle hides r2.
    apiState.coverage.mockResolvedValue({
      models: [
        {
          modelSpec: 'anthropic:claude-3-5-sonnet',
          provider: 'anthropic',
          model: 'claude-3-5-sonnet',
          totalTokens: 12345,
          runCount: 3,
          lastSeenAt: '2026-05-22T10:00:00Z',
          isPriced: true,
        },
      ],
      unpricedInUseCount: 0,
    })
    renderPage()
    // Both rows visible before toggling.
    expect(await screen.findByText('anthropic:claude-3-5-sonnet')).toBeInTheDocument()
    expect(screen.getByText('openai:gpt-5.4-mini')).toBeInTheDocument()
    // Pick the preset — r2 disappears.
    fireEvent.click(within(screen.getByTestId('catalog-presets')).getByRole('button', { name: /In use/i }))
    expect(screen.getByText('anthropic:claude-3-5-sonnet')).toBeInTheDocument()
    expect(screen.queryByText('openai:gpt-5.4-mini')).not.toBeInTheDocument()
  })
})

describe('PricingPage — cost category', () => {
  it('renders the cost-category pill, and — for an unpriced model', async () => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'c1', namePattern: 'anthropic:opus', provider: 'anthropic', costCategory: 'premium' }),
      makeRow({ _id: 'c2', namePattern: 'openai:mini', provider: 'openai', costCategory: 'low' }),
      makeRow({ _id: 'c3', namePattern: 'discovered:x', _unpriced: true }), // no costCategory
    ])
    renderPage()
    await screen.findByText('anthropic:opus')
    // Scoped to each model's own row. The band words also appear
    // in the toggle row above the table, so an unscoped `getByText('Premium')`
    // matches twice — this asserts the COLUMN, which is what the test is about.
    const opusRow = screen.getByText('anthropic:opus').closest('tr')!
    expect(within(opusRow).getByText('Premium')).toBeInTheDocument()
    const miniRow = screen.getByText('openai:mini').closest('tr')!
    expect(within(miniRow).getByText('Low')).toBeInTheDocument()
    // The unpriced row's Cost cell shows "—" (the pill's absent state).
    const unpriced = screen.getByText('discovered:x').closest('tr')!
    expect(within(unpriced).getAllByText('—').length).toBeGreaterThanOrEqual(1)
  })

  it('sorts by cost category Low → Premium', async () => {
    const user = userEvent.setup()
    // Alphabetical order (default sort) is the REVERSE of cost order, so the
    // click must actually reorder for this to pass.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 's1', namePattern: 'm:aaa', provider: 'x', costCategory: 'premium' }),
      makeRow({ _id: 's2', namePattern: 'm:zzz', provider: 'x', costCategory: 'low' }),
      makeRow({ _id: 's3', namePattern: 'm:mmm', provider: 'x', costCategory: 'high' }),
    ])
    renderPage()
    await screen.findByText('m:aaa')
    await user.click(screen.getByRole('columnheader', { name: /^Cost$/ }))
    const order = screen.getAllByText(/^m:/).map((el) => el.textContent)
    expect(order).toEqual(['m:zzz', 'm:mmm', 'm:aaa'])
  })

  it('sorts by cost from the keyboard: Enter on the column head', async () => {
    const user = userEvent.setup()
    apiState.list.mockResolvedValue([
      makeRow({ _id: 's1', namePattern: 'm:aaa', provider: 'x', costCategory: 'premium' }),
      makeRow({ _id: 's2', namePattern: 'm:zzz', provider: 'x', costCategory: 'low' }),
      makeRow({ _id: 's3', namePattern: 'm:mmm', provider: 'x', costCategory: 'high' }),
    ])
    renderPage()
    await screen.findByText('m:aaa')
    const head = screen.getByRole('columnheader', { name: /^Cost$/ })
    expect(head).toHaveAttribute('aria-sort', 'none')
    act(() => head.focus())
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(screen.getAllByText(/^m:/).map((el) => el.textContent)).toEqual(['m:zzz', 'm:mmm', 'm:aaa']),
    )
    expect(screen.getByRole('columnheader', { name: /^Cost/ })).toHaveAttribute('aria-sort', 'ascending')
  })
})

/**
 * Sortable rates, capability columns, and a Provider column that
 * finally says something.
 */
describe('PricingPage — sortable rates, capabilities, derived provider', () => {
  /** Model names in the order they appear, so a sort assertion reads as the
   * order an operator would see rather than as DOM archaeology. */
  function renderedOrder(): string[] {
    return screen
      .getAllByRole('row')
      .slice(1) // drop the header row
      .map((r) => r.querySelector('td')?.textContent?.trim() ?? '')
      .filter(Boolean)
  }

  /** Click a sort header, settling between clicks.
   *
   * The second click of a descending sort used to fire before React had
   * processed the first, so the column could end up ascending while the test
   * asserted descending. Waiting on the header's own `aria-sort` is the
   * state change we actually depend on. */
  async function sortBy(name: RegExp, times = 1): Promise<void> {
    for (let i = 0; i < times; i++) {
      const header = await screen.findByRole('columnheader', { name })
      const before = header.getAttribute('aria-sort') ?? null
      fireEvent.click(header)
      await waitFor(() =>
        expect(
          screen.getByRole('columnheader', { name }).getAttribute('aria-sort') ?? null,
        ).not.toBe(before),
      )
    }
  }

  it('sorts a rate column ascending and descending', async () => {
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')
    await sortBy(/Input ¢\/1M/)
    // 0 (discovered) < 25 (gpt-5.4-mini) < 300 (claude)
    await waitFor(() => {
      expect(renderedOrder()[0]).toContain('discovered:unknown-model')
      expect(renderedOrder()[2]).toContain('anthropic:claude-3-5-sonnet')
    })
    await sortBy(/Input ¢\/1M/)
    await waitFor(() => {
      expect(renderedOrder()[0]).toContain('anthropic:claude-3-5-sonnet')
    })
  })

  it('sorts a model with no rate to the BOTTOM in both directions', async () => {
    // The reason this comparator does not reuse the cost-category shape:
    // folding the missing check into the direction flip would float unpriced
    // models to the top of a descending sort, reading as the most expensive
    // rather than the unknown ones.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'a', namePattern: 'x:cheap', cacheReadCentsPer1M: 5 }),
      makeRow({ _id: 'b', namePattern: 'x:dear', cacheReadCentsPer1M: 900 }),
      // No cache-read rate at all.
      makeRow({ _id: 'c', namePattern: 'x:silent' }),
    ])
    renderPage()
    await screen.findByText('x:cheap')

    await sortBy(/Cache read/)
    await waitFor(() => expect(renderedOrder().at(-1)).toContain('x:silent'))
    await sortBy(/Cache read/)
    await waitFor(() => {
      expect(renderedOrder()[0]).toContain('x:dear')
      expect(renderedOrder().at(-1), 'unrated must stay last when descending too')
        .toContain('x:silent')
    })
  })

  it('keeps a pending-swing row above the list whatever the rate sort', async () => {
    // Deliberate, not a bug: a rate sort is not globally pure while swings
    // exist, because an operator must see a proposed change without scrolling.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'a', namePattern: 'x:cheapest', inputCentsPer1M: 1 }),
      makeRow({
        _id: 'b',
        namePattern: 'x:swinging',
        inputCentsPer1M: 9999,
        pendingProposedAt: '2026-07-01T00:00:00Z',
        pendingInputCentsPer1M: 12345,
      }),
    ])
    renderPage()
    await screen.findByText('x:cheapest')
    await sortBy(/Input ¢\/1M/)
    await waitFor(() => {
      // Ascending by input rate would put the 9999 row last; the pending flag
      // outranks the sort key.
      expect(renderedOrder()[0]).toContain('x:swinging')
    })
  })

  it('does not disturb the filter when sorting', async () => {
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')
    await typeInto(screen.getByPlaceholderText(/claude-haiku/i), 'openai')
    await waitFor(() => expect(screen.queryByText('anthropic:claude-3-5-sonnet')).toBeNull())
    await sortBy(/Output ¢\/1M/)
    await waitFor(() => {
      expect(screen.getByText('openai:gpt-5.4-mini')).toBeInTheDocument()
      expect(screen.queryByText('anthropic:claude-3-5-sonnet')).toBeNull()
    })
  })

  it('shows all THREE capability states distinguishably', async () => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'y', namePattern: 'x:can', toolCalling: true }),
      makeRow({ _id: 'n', namePattern: 'x:cannot', toolCalling: false }),
      // Catalog silent — no `toolCalling` key at all.
      makeRow({ _id: 'u', namePattern: 'x:unknown' }),
    ])
    renderPage()
    await screen.findByText('x:can')
    const rowFor = (name: string) =>
      screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes(name))!

    const yes = within(rowFor('x:can')).getByText(/tool calling/i)
    expect(yes.className).not.toMatch(/line-through/)
    const no = within(rowFor('x:cannot')).getByText(/tool calling/i)
    expect(no.className).toMatch(/line-through/)
    // Unknown shows NOTHING — never a fabricated "no".
    expect(within(rowFor('x:unknown')).queryByText(/tool calling/i)).toBeNull()
  })

  it('exposes no editable control in the capability columns', async () => {
    // Unlike the shipping Vision checkbox: upstream owns these on this tab.
    // Vision itself stays editable, so this asserts the count rather than the
    // absence of every checkbox.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'y', namePattern: 'x:can', toolCalling: true, reasoning: true }),
    ])
    renderPage()
    await screen.findByText('x:can')
    const row = screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes('x:can'))!
    // Exactly one: the pre-existing vision override.
    expect(within(row).getAllByRole('checkbox')).toHaveLength(1)
  })

  it('does not call a non-reasoning model an always-on reasoner', async () => {
    // The trap: `reasoningEffortReducible` answers "can thinking be
    // turned down", not "does it think". OpenRouter reports a definitive
    // `false` for every ordinary model, so reading it alone mislabels most of
    // the catalog.
    apiState.list.mockResolvedValue([
      makeRow({
        _id: 'p',
        namePattern: 'x:plain',
        reasoning: false,
        reasoningEffortReducible: false,
      }),
      makeRow({
        _id: 'a',
        namePattern: 'x:always',
        reasoning: true,
        reasoningEffortReducible: false,
      }),
    ])
    renderPage()
    await screen.findByText('x:plain')
    const rowFor = (name: string) =>
      screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes(name))!
    expect(rowFor('x:plain').textContent ?? '').not.toMatch(/reasoning/i)
    expect(rowFor('x:always').textContent ?? '').toMatch(/reasoning · always on/i)
  })

  it('shows when a model was added, and nothing when we never learned it', async () => {
    // OpenRouter publishes a listing date for every model it carries; LiteLLM
    // publishes none at all. So most rows are blank, and blank must read as
    // 'we do not know' rather than as a date of zero.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'd', namePattern: 'openrouter:x/dated', listedAt: '2025-07-31T00:00:00.000Z' }),
      makeRow({ _id: 'u', namePattern: 'litellm:x/undated' }),
    ])
    renderPage()
    await screen.findByText('openrouter:x/dated')
    const rowFor = (n: string) =>
      screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes(n))!
    expect(rowFor('x/dated').textContent ?? '').toMatch(/2025/)
    expect(rowFor('x/undated').textContent ?? '').not.toMatch(/2025|1970/)
  })

  it('sorts by when a model was added, undated last in both directions', async () => {
    // Same rule as the rate columns, and it matters more here: most of the
    // catalog has no date, so floating the undated rows to the top of a
    // newest-first sort would bury the column's only real content.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'o', namePattern: 'x:older', listedAt: '2024-01-15T00:00:00.000Z' }),
      makeRow({ _id: 'n', namePattern: 'x:newer', listedAt: '2026-06-01T00:00:00.000Z' }),
      makeRow({ _id: 'q', namePattern: 'x:undated' }),
    ])
    renderPage()
    await screen.findByText('x:older')

    await sortBy(/Added/)
    await waitFor(() => {
      expect(renderedOrder()[0]).toContain('x:older')
      expect(renderedOrder().at(-1)).toContain('x:undated')
    })
    await sortBy(/Added/)
    await waitFor(() => {
      expect(renderedOrder()[0]).toContain('x:newer')
      expect(renderedOrder().at(-1), 'undated must stay last when newest-first too')
        .toContain('x:undated')
    })
  })

  it('shows context size readably, and an em dash when unpublished', async () => {
    // The cell carries the magnitude only — the column header already says
    // Context, so repeating the word wrapped the cell onto two lines and made
    // every row taller. The picker still says '1.0M context', because a bare
    // magnitude beside a cost pill would not say what it measures.
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'b', namePattern: 'x:big', maxInputTokens: 1_000_000 }),
      makeRow({ _id: 'n', namePattern: 'x:none' }),
    ])
    renderPage()
    await screen.findByText('x:big')
    const rowFor = (n: string) =>
      screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes(n))!
    expect(rowFor('x:big').textContent ?? '').toMatch(/1M/)
    expect(rowFor('x:big').textContent ?? '').not.toMatch(/context/i)
    // Absent is an em dash, matching Added and Last used beside it — never a
    // fabricated zero.
    expect(rowFor('x:none').textContent ?? '').toMatch(/—/)
  })

  it('shows the derived provider for a row whose stored provider is null', async () => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'd', namePattern: 'openrouter:moonshotai/kimi-k2.6', provider: null }),
    ])
    renderPage()
    await screen.findByText('openrouter:moonshotai/kimi-k2.6')
    const row = screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes('kimi'))!
    // The column used to read "(any)" on every row in the catalog.
    expect(row.textContent ?? '').not.toMatch(/\(any\)/)
    expect(within(row).getByText('openrouter')).toBeInTheDocument()
  })

  it('sorts by the derived provider, grouping the catalog', async () => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: '1', namePattern: 'zzz:model', provider: null }),
      makeRow({ _id: '2', namePattern: 'aaa:model', provider: null }),
      // No colon — nothing to derive, so it sorts last rather than grouping
      // under an empty string.
      makeRow({ _id: '3', namePattern: 'bare-model', provider: null }),
    ])
    renderPage()
    await screen.findByText('aaa:model')
    await sortBy(/Provider/)
    await waitFor(() => {
      const order = renderedOrder()
      expect(order[0]).toContain('aaa:model')
      expect(order[1]).toContain('zzz:model')
      expect(order.at(-1)).toContain('bare-model')
    })
  })

  it('renders an openrouter source badge by name', async () => {
    // Regression cover for a type that excluded `'openrouter'` until it was fixed,
    // while 61% of rows carried it. The color is intentionally shared with
    // LiteLLM; the label is what distinguishes them.
    apiState.list.mockResolvedValue([
      // A namePattern whose derived provider is NOT "openrouter", so the
      // assertion lands on the source badge rather than the Provider cell —
      // both would otherwise render that word in the same row.
      makeRow({ _id: 'o', namePattern: 'moonshotai:kimi-k2.6', _source: 'openrouter' }),
    ])
    renderPage()
    await screen.findByText('moonshotai:kimi-k2.6')
    const row = screen.getAllByRole('row').find((r) => (r.textContent ?? '').includes('kimi'))!
    expect(within(row).getByText('openrouter')).toBeInTheDocument()
    expect(within(row).getByText('moonshotai')).toBeInTheDocument()
  })

})

/** Rates read as numbers. That is permanent now that the edit they used
 * to reveal is gone. */
describe('PricingPage — rates read as numbers', () => {
  it('spans the empty-state row across every column', async () => {
    // COLUMN_COUNT is a hand-counted constant, and this row only renders when
    // a filter empties the table — the one path nobody exercises while adding
    // columns, which is exactly how the previous hard-coded 11 went stale.
    // Asserting it against the real header count makes the next column change
    // fail loudly instead of quietly mis-spanning.
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')
    const headerCells = screen.getAllByRole('row')[0]!.querySelectorAll('th').length
    await typeInto(screen.getByPlaceholderText(/claude-haiku/i), 'no-such-model-anywhere')
    const empty = await screen.findByText(/No rows match the filter/i)
    expect(empty.closest('td')!.getAttribute('colspan')).toBe(String(headerCells))
  })

  it('renders rates as plain numbers, with no input boxes anywhere', async () => {
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')
    const row = screen.getByText('anthropic:claude-3-5-sonnet').closest('tr')!
    // ~600 rows x 4 live inputs was a readability problem, once fixed by
    // hiding them behind Edit. The inputs are now removed outright.
    expect(row.querySelectorAll("input[type='number']")).toHaveLength(0)
    expect(row.textContent ?? '').toContain('300')
  })

  it('keeps the swing controls and proposed values, and says a rejection is not final', async () => {
    // The two writes that survived. Neither types a number: Approve
    // takes what upstream proposed, Reject keeps today's price. Reject is
    // temporary now that nothing pins a row, and the row has to say so.
    apiState.list.mockResolvedValue([
      makeRow({
        _id: 's',
        namePattern: 'x:swinging',
        inputCentsPer1M: 10,
        pendingProposedAt: '2026-07-01T00:00:00Z',
        pendingInputCentsPer1M: 4000,
      }),
    ])
    renderPage()
    await screen.findByText('x:swinging')
    const rowEl = screen.getByText('x:swinging').closest('tr')!
    expect(rowEl.textContent ?? '').toContain('proposed: 4000')
    expect(within(rowEl).getByRole('button', { name: /^Approve$/i })).toBeEnabled()
    expect(within(rowEl).getByRole('button', { name: /^Reject$/i })).toBeEnabled()
    expect(rowEl.textContent ?? '').toMatch(/may suggest it again/i)
  })

  it('shows an em dash for an unset rate, never a zero', async () => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'n', namePattern: 'x:norate', inputCentsPer1M: 7 }),
    ])
    renderPage()
    await screen.findByText('x:norate')
    const rowEl = screen.getByText('x:norate').closest('tr')!
    // Cache read / cache write are unset on this row: a model with no rate is
    // not a free model.
    const cells = Array.from(rowEl.querySelectorAll('td')).map((c) => c.textContent?.trim())
    expect(cells).toContain('—')
  })
})

/** The filter builder wired into the page. */
describe('PricingPage — additive filters', () => {
  /** Add one condition through the UI, the way an operator does. */
  async function addFilter(field: string, value: string): Promise<void> {
    if (!screen.queryByLabelText(/^Add a filter$/i)) {
      fireEvent.click(screen.getByRole('button', { name: /More filters/i }))
    }
    await chooseOption(screen.getByLabelText(/^Add a filter$/i), field)
    await waitFor(() => expect(screen.getByLabelText(value)).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText(value))
    fireEvent.click(screen.getByRole('button', { name: /^Add filter$/i }))
  }

  const names = () =>
    screen.getAllByRole('row').slice(1).map(r => r.querySelector('td')?.textContent?.trim() ?? '')

  beforeEach(() => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'a', namePattern: 'x:tools-low', toolCalling: true, costCategory: 'low' }),
      makeRow({ _id: 'b', namePattern: 'x:tools-premium', toolCalling: true, costCategory: 'premium' }),
      makeRow({ _id: 'c', namePattern: 'x:no-tools', toolCalling: false, costCategory: 'low' }),
      makeRow({ _id: 'd', namePattern: 'x:unknown-tools', costCategory: 'low' }),
    ])
  })

  it('narrows the list and shows a chip naming the condition', async () => {
    renderPage()
    await screen.findByText('x:tools-low')
    await addFilter('toolCalling', 'Yes')
    await waitFor(() => {
      expect(names()).toEqual(expect.arrayContaining(['x:tools-low', 'x:tools-premium']))
      expect(names()).not.toContain('x:no-tools')
      expect(screen.getByText(/Tool calling is Yes/)).toBeInTheDocument()
      expect(screen.getByText(/Showing 2 of 4 rows/)).toBeInTheDocument()
    })
  })

  it('each added condition narrows further, never widens', async () => {
    renderPage()
    await screen.findByText('x:tools-low')
    await addFilter('toolCalling', 'Yes')
    await waitFor(() => expect(names()).toHaveLength(2))
    await addFilter('cost', 'Low')
    await waitFor(() => {
      expect(names()).toEqual(['x:tools-low'])
      // Two chips, joined. Asserting on the chip container rather than the word
      // 'and', which appears all over the page copy.
      const chips = screen.getByTestId('filter-chips')
      expect(chips.textContent).toMatch(/Tool calling is Yes/)
      expect(chips.textContent).toMatch(/Cost is Low/)
    })
  })

  it('removing a chip restores exactly what it excluded', async () => {
    renderPage()
    await screen.findByText('x:tools-low')
    await addFilter('toolCalling', 'Yes')
    await waitFor(() => expect(names()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: /Remove filter Tool calling is Yes/i }))
    await waitFor(() => expect(names()).toHaveLength(4))
  })

  it('Clear all returns to the unfiltered list', async () => {
    renderPage()
    await screen.findByText('x:tools-low')
    await addFilter('toolCalling', 'Yes')
    await addFilter('cost', 'Low')
    await waitFor(() => expect(names()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /^Clear all$/i }))
    await waitFor(() => {
      expect(names()).toHaveLength(4)
      expect(screen.queryByText(/Showing \d+ of \d+ rows/)).toBeNull()
    })
  })

  it('the name box and its chip are one piece of state', async () => {
    // Not two mechanisms kept in sync by an effect — one list underneath.
    renderPage()
    await screen.findByText('x:tools-low')
    await typeInto(screen.getByPlaceholderText(/claude-haiku/i), 'no-tools')
    await waitFor(() => expect(names()).toEqual(['x:no-tools']))

    fireEvent.click(screen.getByRole('button', { name: /Remove filter Name contains/i }))
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/claude-haiku/i)).toHaveValue('')
      expect(names()).toHaveLength(4)
    })
  })

  it('the In use preset writes the ordinary Status chip, and removing it clears the highlight', async () => {
    apiState.coverage.mockResolvedValue({
      models: [{ modelSpec: 'x:tools-low', lastSeenAt: '2026-07-01T00:00:00Z' }],
      unpricedInUseCount: 0,
    })
    renderPage()
    await screen.findByText('x:tools-low')
    const preset = within(screen.getByTestId('catalog-presets')).getByRole('button', { name: /In use/i })
    fireEvent.click(preset)
    await waitFor(() => {
      expect(names()).toEqual(['x:tools-low'])
      expect(screen.getByText(/Status is In use/)).toBeInTheDocument()
      expect(preset).toHaveAttribute('aria-pressed', 'true')
    })
    fireEvent.click(screen.getByRole('button', { name: /Remove filter Status is In use/i }))
    await waitFor(() => {
      expect(preset).toHaveAttribute('aria-pressed', 'false')
      expect(names()).toHaveLength(4)
    })
  })

  it('renders one row per row shown, not one per row loaded', async () => {
    // The property behind the sluggishness: a filter leaving one row renders
    // one row. Asserted as rows rather than a DOM-node budget, which would
    // couple this to the markup.
    renderPage()
    await screen.findByText('x:tools-low')
    expect(names()).toHaveLength(4)
    await addFilter('toolCalling', 'Yes')
    await addFilter('cost', 'Low')
    await waitFor(() => expect(names()).toHaveLength(1))
  })

  it('a filter and a sort do not disturb each other', async () => {
    renderPage()
    await screen.findByText('x:tools-low')
    await addFilter('toolCalling', 'Yes')
    await waitFor(() => expect(names()).toHaveLength(2))
    // The sortable headers are column heads named by the column; 'Model'
    // also appears in the card title, so scope the lookup to the header row.
    const header = screen.getAllByRole('row')[0]!
    fireEvent.click(within(header).getByRole('columnheader', { name: /^Model/i }))
    await waitFor(() => {
      // Order may change; membership must not.
      expect(names()).toHaveLength(2)
      expect(names()).toEqual(expect.arrayContaining(['x:tools-low', 'x:tools-premium']))
    })
  })
})

/**
 * The other half of the re-seed guard.
 *
 * `PricingRow` skips its re-seed effect while the row it is showing has not
 * changed, so that the effect's `setEditing(false)` cannot cancel an Edit click
 * that lands before React flushes passive effects. This pins the property that
 * guard could plausibly be broken to obtain: a row that genuinely CHANGES must
 * still leave edit mode and show the persisted values.
 *
 * A note on what is not tested here. The race itself — click, then the mount
 * effect cancels it — is not reachable deterministically from a test: it lives
 * in the window between commit and effect flush, and both `render` and
 * `findBy*` close that window before a test can act. A StrictMode variant was
 * tried and passed against the unfixed component, so it would have been a test
 * that could not fail. The race is covered by repeat runs instead: the file
 * fails 3-in-12 without the guard and 0-in-12 with it.
 */
describe('PricingPage — the re-seed guard still re-seeds', () => {
  it('clears the saved note once the row actually changes', async () => {
    // The guard keys on `_id` + `updatedAt`. A save moves `updatedAt`, and the
    // parent hands the post-write row back down, which is what must clear the
    // note rather than leaving one model's confirmation over another's numbers.
    apiState.setCapabilityOverride.mockResolvedValue(
      makeRow({
        _id: 'r1',
        namePattern: 'anthropic:claude-3-5-sonnet',
        provider: 'anthropic',
        inputCentsPer1M: 300,
        outputCentsPer1M: 1500,
        _source: 'litellm',
        imageInput: true,
        updatedAt: '2026-06-01T00:00:00Z',
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('anthropic:claude-3-5-sonnet')
    const rowEl = screen.getByText('anthropic:claude-3-5-sonnet').closest('tr')!

    await user.click(within(rowEl).getByRole('checkbox', { name: /vision enabled/i }))

    // The write lands and the row comes back checked, from the returned
    // payload rather than from local state.
    await waitFor(() =>
      expect(within(rowEl).getByRole('checkbox', { name: /vision enabled/i })).toBeChecked(),
    )
    expect(within(rowEl).getByText('Saved.')).toBeInTheDocument()
  })
})
/**
 * The cost band toggles.
 *
 * They are a shortcut into the ONE cost condition the filter builder writes,
 * not a second filter — so the assertions below are mostly about the two
 * agreeing. A toggle holding its own state would pass a naive "clicking filters
 * the table" test while leaving the chip row, the count and Clear all telling a
 * different story.
 */
describe('PricingPage — cost band toggles', () => {
  /** Four models, one per band, so each toggle has exactly one row to show and
   * a count of 1. `costCategory` arrives from the server as an overlay. */
  function bandRows() {
    return [
      makeRow({ _id: '1', namePattern: 'p:cheap', costCategory: 'low' }),
      makeRow({ _id: '2', namePattern: 'p:mid', costCategory: 'medium' }),
      makeRow({ _id: '3', namePattern: 'p:dear', costCategory: 'high' }),
      makeRow({ _id: '4', namePattern: 'p:flagship', costCategory: 'premium' }),
    ]
  }

  function toggle(name: RegExp) {
    return within(screen.getByTestId('cost-band-toggles')).getByRole('button', { name })
  }

  beforeEach(() => {
    apiState.list.mockResolvedValue(bandRows())
    apiState.coverage.mockResolvedValue({ models: [], unpricedInUseCount: 0 })
  })

  it('narrows the table to one band in a single click', async () => {
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(toggle(/^Low/))

    await waitFor(() => expect(screen.queryByText('p:flagship')).toBeNull())
    expect(screen.getByText('p:cheap')).toBeInTheDocument()
  })

  it('shows either band when two are selected', async () => {
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(toggle(/^Low/))
    fireEvent.click(toggle(/^Medium/))

    await waitFor(() => expect(screen.getByText('p:mid')).toBeInTheDocument())
    expect(screen.getByText('p:cheap')).toBeInTheDocument()
    expect(screen.queryByText('p:dear')).toBeNull()
  })

  it('writes ONE chip that the toggles and the builder share', async () => {
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(toggle(/^Low/))
    fireEvent.click(toggle(/^Medium/))

    // One condition carrying both values — not two chips AND'd together,
    // which would match nothing.
    const chips = await screen.findByTestId('filter-chips')
    expect(within(chips).getByText(/Cost is Low or Medium/i)).toBeInTheDocument()
  })

  it('clicking a selected band again deselects it', async () => {
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(toggle(/^Low/))
    await waitFor(() => expect(screen.queryByText('p:mid')).toBeNull())

    fireEvent.click(toggle(/^Low/))
    // Back to every row, and no cost condition left behind.
    await waitFor(() => expect(screen.getByText('p:mid')).toBeInTheDocument())
    expect(screen.queryByTestId('filter-chips')).toBeNull()
  })

  it('removing the chip clears the toggles — no orphan state', async () => {
    renderPage()
    await screen.findByText('p:cheap')
    fireEvent.click(toggle(/^Low/))

    const chips = await screen.findByTestId('filter-chips')
    fireEvent.click(within(chips).getByRole('button', { name: /Remove filter/i }))

    await waitFor(() => expect(toggle(/^Low/)).toHaveAttribute('aria-pressed', 'false'))
    expect(screen.getByText('p:flagship')).toBeInTheDocument()
  })

  it('lights the matching toggles when Cost is added from the filter builder', async () => {
    // The other direction of the same agreement. Two values, so this also
    // covers a multi-value condition arriving from the dropdown.
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(screen.getByRole('button', { name: /More filters/i }))
    await chooseOption(screen.getByLabelText(/^Add a filter$/i), 'cost')
    const lowOption = await screen.findByLabelText(/^Low$/i)
    fireEvent.click(lowOption)
    fireEvent.click(await screen.findByLabelText(/^Medium$/i))
    fireEvent.click(screen.getByRole('button', { name: /^Add filter$/i }))

    await waitFor(() => expect(toggle(/^Low/)).toHaveAttribute('aria-pressed', 'true'))
    expect(toggle(/^Medium/)).toHaveAttribute('aria-pressed', 'true')
    expect(toggle(/^High/)).toHaveAttribute('aria-pressed', 'false')
  })

  it('reads cheapest-first however the selection was built', async () => {
    // The builder appends each value as its box is ticked, so picking Medium
    // BEFORE Low used to produce a chip reading "Medium or Low" — and toggling
    // a third band carried that order back out. Bands are
    // read cheapest-first, whatever order they were chosen in.
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(screen.getByRole('button', { name: /More filters/i }))
    await chooseOption(screen.getByLabelText(/^Add a filter$/i), 'cost')
    fireEvent.click(await screen.findByLabelText(/^Medium$/i))
    fireEvent.click(await screen.findByLabelText(/^Low$/i))
    fireEvent.click(screen.getByRole('button', { name: /^Add filter$/i }))

    const chips = await screen.findByTestId('filter-chips')
    expect(within(chips).getByText(/Cost is Low or Medium/i)).toBeInTheDocument()

    // And it survives a toggle interaction on top of that selection. Three
    // values read "A, B or C" — the chip's own joining rule, not this test's.
    fireEvent.click(toggle(/^High/))
    await waitFor(() =>
      expect(within(screen.getByTestId('filter-chips')).getByText(/Cost is Low, Medium or High/i))
        .toBeInTheDocument(),
    )
  })

  it('counts what clicking would actually show, given the other filters', async () => {
    // The load-bearing one. With a name condition active that only `p:cheap`
    // satisfies, Premium would show nothing — so it must say 0 and refuse the
    // click, rather than advertising 1 and emptying the table.
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.change(screen.getByLabelText(/Filter by name pattern/i), {
      target: { value: 'cheap' },
    })

    await waitFor(() => expect(toggle(/^Premium/)).toBeDisabled())
    expect(toggle(/^Low/)).toBeEnabled()
    expect(toggle(/^Low/)).toHaveTextContent('1')
    expect(toggle(/^Premium/)).toHaveTextContent('0')
  })

  it('keeps a selected band clickable even once it is the only one left', async () => {
    // A selected band whose count drops to zero must stay clickable, or the
    // operator cannot undo their own filter.
    renderPage()
    await screen.findByText('p:cheap')

    fireEvent.click(toggle(/^Premium/))
    fireEvent.change(screen.getByLabelText(/Filter by name pattern/i), {
      target: { value: 'cheap' },
    })

    await waitFor(() => expect(toggle(/^Premium/)).toBeEnabled())
    fireEvent.click(toggle(/^Premium/))
    await waitFor(() => expect(screen.getByText('p:cheap')).toBeInTheDocument())
  })
})

/**
 * Hiding models by their maker's country.
 *
 * The control must not imply that anyone approved anything, so the assertions
 * below cover the wording as carefully as the filtering — a US-built model is
 * not *approved*, it is simply not on the 15 CFR § 791.4 list.
 */
describe('PricingPage — country of origin', () => {
  function originRows() {
    return [
      makeRow({ _id: 'us', namePattern: 'openai:gpt-5.4-mini', origin: { maker: 'openai', makerLabel: 'OpenAI', country: 'US' } }),
      makeRow({ _id: 'cn', namePattern: 'openrouter:qwen/qwen3-max', origin: { maker: 'qwen', makerLabel: 'Alibaba', country: 'CN' } }),
      makeRow({ _id: 'fr', namePattern: 'mistral:mistral-large', origin: { maker: 'mistral', makerLabel: 'Mistral AI', country: 'FR' } }),
      makeRow({ _id: 'unk', namePattern: 'openrouter:sao10k/l3', origin: { maker: 'sao10k', makerLabel: 'sao10k', country: 'unknown' } }),
    ]
  }

  function toggle() {
    return within(screen.getByTestId('origin-toggle')).getByRole('button', { name: /Hide excluded/i })
  }

  beforeEach(() => {
    apiState.list.mockResolvedValue(originRows())
    apiState.coverage.mockResolvedValue({ models: [], unpricedInUseCount: 0 })
  })

  it('shows every model, and its maker and country, before the filter is on', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4-mini')
    expect(screen.getByText('openrouter:qwen/qwen3-max')).toBeInTheDocument()
    // The company, not the slug — the mockup shows "Alibaba · China".
    expect(screen.getByText(/Alibaba/)).toBeInTheDocument()
    expect(screen.getByText(/China/)).toBeInTheDocument()
    // And one muted `unknown` where we cannot place the model, rather than a
    // slug beside the word Unknown.
    expect(screen.getAllByText('unknown').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/sao10k · /)).toBeNull()
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
  })

  it('hides excluded-country models in one click', async () => {
    renderPage()
    await screen.findByText('openrouter:qwen/qwen3-max')

    fireEvent.click(toggle())

    await waitFor(() => expect(screen.queryByText('openrouter:qwen/qwen3-max')).toBeNull())
    expect(screen.getByText('openai:gpt-5.4-mini')).toBeInTheDocument()
    expect(screen.getByText('mistral:mistral-large')).toBeInTheDocument()
  })

  it('hides a model whose maker it could not identify', async () => {
    // Fail closed. The origin map trails upstream, so an unclassified maker is
    // not evidence of anything.
    renderPage()
    await screen.findByText('openrouter:sao10k/l3')

    fireEvent.click(toggle())

    await waitFor(() => expect(screen.queryByText('openrouter:sao10k/l3')).toBeNull())
  })

  it('counts what it would hide, and the count matches the rows that vanish', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4-mini')
    // One Chinese maker plus one unknown.
    expect(toggle()).toHaveTextContent('2')

    fireEvent.click(toggle())
    await waitFor(() => expect(screen.getByText(/Showing 2 of 4 rows/i)).toBeInTheDocument())
  })

  it('writes a chip, and removing it turns the toggle back off', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4-mini')
    fireEvent.click(toggle())

    const chips = await screen.findByTestId('filter-chips')
    expect(within(chips).getByText(/Excluded countries hidden/i)).toBeInTheDocument()
    // The double negative it replaced must not survive anywhere on the screen
    //  — the chip was the only place it appeared, so this is the guard
    // against the generic sentence builder quietly reclaiming the field.
    expect(screen.queryByText(/Not excluded/i)).not.toBeInTheDocument()

    fireEvent.click(within(chips).getByRole('button', { name: /Remove filter/i }))
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-pressed', 'false'))
    expect(screen.getByText('openrouter:qwen/qwen3-max')).toBeInTheDocument()
  })

  it('never says the remaining models are approved', async () => {
    // The single most important assertion here. The catalog has no basis for
    // a compliance claim, and a control implying one is worse than none.
    renderPage()
    await screen.findByText('openai:gpt-5.4-mini')
    const strip = screen.getByTestId('origin-toggle')
    for (const word of [/approved/i, /authori[sz]ed/i, /certified/i, /compliant/i, /cleared/i, /FedRAMP/i]) {
      expect(strip.textContent ?? '').not.toMatch(word)
    }
  })
})

/**
 * With the origin policy on, excluded models are not in this catalog.
 *
 * There is then nothing to filter, so the button is replaced by a statement of
 * what the deployment does. Not a disabled button: a permanently-zero count is
 * a puzzle, and disabled implies the policy could be switched back on from
 * here when it is deploy configuration.
 */
describe('PricingPage — origin policy in force', () => {
  it('replaces the toggle with a statement, and keeps the country column', async () => {
    // Same rows the default fixture serves; only the flag differs.
    const rows = await apiState.list()
    apiState.list.mockResolvedValue({ rows, retired: [], originPolicyActive: true })
    renderPage()
    await screen.findByText('openai:gpt-5.4-mini')

    const control = screen.getByTestId('origin-toggle')
    expect(within(control).getByText(/aren't in this catalog/i)).toBeInTheDocument()
    // Nothing to press.
    expect(within(control).queryByRole('button', { name: /Hide excluded/i })).toBeNull()
    // The column stays: once the filter is gone it is the evidence, so the
    // posture reads off the table instead of being inferred from absence.
    // Twice: once labeling the control, once as the table column header.
    expect(screen.getAllByText('Country of origin').length).toBeGreaterThanOrEqual(2)
  })

  it('shows the toggle exactly as today when no policy is set', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4-mini')
    const control = screen.getByTestId('origin-toggle')
    expect(within(control).getByRole('button', { name: /Hide excluded/i })).toBeInTheDocument()
    expect(within(control).queryByText(/aren't in this catalog/i)).toBeNull()
  })
})

/**
 * Presets, the shorter default table, capability sorting, and the view kept
 * between visits.
 */
describe('PricingPage — presets, columns and kept view', () => {
  const names = () =>
    screen.getAllByRole('row').slice(1).map(r => r.querySelector('td')?.textContent?.trim() ?? '')
  const presetButton = (name: RegExp) =>
    within(screen.getByTestId('catalog-presets')).getByRole('button', { name })

  beforeEach(() => {
    apiState.list.mockResolvedValue([
      makeRow({
        _id: 'fit', namePattern: 'x:fits', toolCalling: true, reasoning: true, imageInput: true,
        maxInputTokens: 400_000, costCategory: 'high', collections: ['otto-curated'],
      }),
      makeRow({
        _id: 'small', namePattern: 'x:small-window', toolCalling: true, reasoning: true, imageInput: true,
        maxInputTokens: 128_000, costCategory: 'low',
      }),
      makeRow({
        _id: 'blind', namePattern: 'x:blind', toolCalling: true, reasoning: true, imageInput: false,
        maxInputTokens: 400_000, costCategory: 'medium',
      }),
      makeRow({ _id: 'unk', namePattern: 'x:unknown', costCategory: 'low' }),
    ])
  })

  it('"Fits every agent" fills in the generator bar as ordinary chips', async () => {
    renderPage()
    await screen.findByText('x:fits')
    // The count predicts what clicking shows.
    expect(presetButton(/Fits every agent/i).textContent).toMatch(/1$/)
    fireEvent.click(presetButton(/Fits every agent/i))
    await waitFor(() => expect(names()).toEqual(['x:fits']))
    const chips = screen.getByTestId('filter-chips').textContent ?? ''
    expect(chips).toMatch(/Tool calling is Yes/)
    expect(chips).toMatch(/Reasoning is Yes/)
    expect(chips).toMatch(/Vision is Yes/)
    expect(chips).toMatch(/Context is at least 200K/)
    expect(presetButton(/Fits every agent/i)).toHaveAttribute('aria-pressed', 'true')
  })

  it('leaves "Fits every agent" out when the bar is not available', async () => {
    apiState.appSettings.mockRejectedValue(new Error('no settings'))
    renderPage()
    await screen.findByText('x:fits')
    expect(within(screen.getByTestId('catalog-presets')).queryByRole('button', { name: /Fits every agent/i })).toBeNull()
    expect(presetButton(/Otto Curated/i)).toBeInTheDocument()
  })

  it('replaces earlier chips but keeps the name search', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(within(screen.getByTestId('cost-band-toggles')).getByRole('button', { name: /^Premium/ }))
    await typeInto(screen.getByPlaceholderText(/claude-haiku/i), 'x:')
    fireEvent.click(presetButton(/Frontier/i))
    await waitFor(() => {
      const chips = screen.getByTestId('filter-chips').textContent ?? ''
      expect(chips).toMatch(/Shortlist is Frontier/)
      expect(chips).toMatch(/Name contains "x:"/)
      expect(chips).not.toMatch(/Cost is/)
    })
  })

  it('clears its conditions when the highlighted preset is clicked again', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(presetButton(/Otto Curated/i))
    await waitFor(() => expect(names()).toEqual(['x:fits']))
    fireEvent.click(presetButton(/Otto Curated/i))
    await waitFor(() => {
      expect(names()).toHaveLength(4)
      expect(presetButton(/Otto Curated/i)).toHaveAttribute('aria-pressed', 'false')
    })
  })

  it('opens on ten columns and shows all seventeen on request', async () => {
    startWithAllColumns(false)
    renderPage()
    await screen.findByText('x:fits')
    const header = () => screen.getAllByRole('row')[0]!
    // Ten columns of facts, plus the row actions.
    expect(within(header()).getAllByRole('columnheader')).toHaveLength(11)
    expect(within(header()).queryByText('Source')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Show all columns/i }))
    await waitFor(() => expect(within(header()).getAllByRole('columnheader')).toHaveLength(18))
  })

  it('shows every column while a price change waits for review', async () => {
    startWithAllColumns(false)
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'p', namePattern: 'x:pending', pendingProposedAt: '2026-07-01T00:00:00Z' }),
    ])
    renderPage()
    await screen.findByText('x:pending')
    expect(within(screen.getAllByRole('row')[0]!).getAllByRole('columnheader')).toHaveLength(18)
    expect(screen.getByText(/while a price change waits for review/i)).toBeInTheDocument()
  })

  it('sorts by context with unknown last in both directions', async () => {
    renderPage()
    await screen.findByText('x:fits')
    const header = screen.getAllByRole('row')[0]!
    fireEvent.click(within(header).getByRole('columnheader', { name: /Context/i }))
    await waitFor(() => expect(names()[0]).toBe('x:small-window'))
    expect(names()[3]).toBe('x:unknown')
    fireEvent.click(within(screen.getAllByRole('row')[0]!).getByRole('columnheader', { name: /Context/i }))
    await waitFor(() => expect(names()[3]).toBe('x:unknown'))
  })

  it('sorts by tool calling, unknown last', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(within(screen.getAllByRole('row')[0]!).getByRole('columnheader', { name: /Tool calling/i }))
    await waitFor(() => expect(names()[3]).toBe('x:unknown'))
  })

  it('keeps the view for the next visit, and Reset returns to the first-open state', async () => {
    const first = renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(presetButton(/Otto Curated/i))
    await waitFor(() => expect(names()).toEqual(['x:fits']))
    first.unmount()

    renderPage()
    await screen.findByText('x:fits')
    expect(names()).toEqual(['x:fits'])
    expect(screen.getByTestId('kept-view').textContent).toMatch(/Kept from your last visit/)
    fireEvent.click(within(screen.getByTestId('kept-view')).getByRole('button', { name: /Reset/i }))
    await waitFor(() => {
      expect(names()).toHaveLength(4)
      expect(screen.queryByTestId('kept-view')).toBeNull()
    })
  })
})

describe('PricingPage — preset highlight follows the click, not the chips', () => {
  const presetButton = (name: RegExp) =>
    within(screen.getByTestId('catalog-presets')).getByRole('button', { name })

  beforeEach(() => {
    apiState.list.mockResolvedValue([
      makeRow({
        _id: 'fit', namePattern: 'x:fits', toolCalling: true, reasoning: true, imageInput: true,
        maxInputTokens: 400_000, collections: ['otto-curated', 'frontier'],
      }),
      makeRow({ _id: 'unk', namePattern: 'x:unknown' }),
    ])
  })

  it('does not light a preset whose chips were built by hand', async () => {
    apiState.coverage.mockResolvedValue({
      models: [{ modelSpec: 'x:fits', lastSeenAt: '2026-07-01T00:00:00Z' }],
      unpricedInUseCount: 0,
    })
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(presetButton(/Fits every agent/i))
    await waitFor(() => expect(presetButton(/Fits every agent/i)).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.click(screen.getByRole('button', { name: /^Clear all$/i }))
    // Build exactly what the In use preset would write, by hand.
    fireEvent.click(screen.getByRole('button', { name: /More filters/i }))
    await chooseOption(screen.getByLabelText(/^Add a filter$/i), 'status')
    fireEvent.click(await screen.findByLabelText('In use'))
    fireEvent.click(screen.getByRole('button', { name: /^Add filter$/i }))
    await waitFor(() => expect(screen.getByTestId('filter-chips').textContent).toMatch(/Status is In use/))
    expect(presetButton(/In use/i)).toHaveAttribute('aria-pressed', 'false')
    expect(presetButton(/Fits every agent/i)).toHaveAttribute('aria-pressed', 'false')
    // And clicking it applies it rather than clearing.
    fireEvent.click(presetButton(/In use/i))
    await waitFor(() => expect(presetButton(/In use/i)).toHaveAttribute('aria-pressed', 'true'))
  })

  it('clears the highlight when the name search changes', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(presetButton(/Frontier/i))
    await waitFor(() => expect(presetButton(/Frontier/i)).toHaveAttribute('aria-pressed', 'true'))
    await typeInto(screen.getByPlaceholderText(/claude-haiku/i), 'x:')
    await waitFor(() => expect(presetButton(/Frontier/i)).toHaveAttribute('aria-pressed', 'false'))
  })

  it('offers Shortlist in More filters, with both values', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(screen.getByRole('button', { name: /More filters/i }))
    await chooseOption(screen.getByLabelText(/^Add a filter$/i), 'shortlist')
    fireEvent.click(await screen.findByLabelText('Otto Curated'))
    fireEvent.click(await screen.findByLabelText('Frontier'))
    fireEvent.click(screen.getByRole('button', { name: /^Add filter$/i }))
    await waitFor(() =>
      expect(screen.getByTestId('filter-chips').textContent).toMatch(/Shortlist is Otto Curated or Frontier/),
    )
  })
})

/**
 * Acting on a model from the catalog: copy its name, or open Assignments with
 * it filled in for an agent. Nothing here saves an assignment.
 */
describe('PricingPage — copy and Assign to', () => {
  const writeText = vi.fn()

  function settingsWithAgents() {
    const agent = (spec: string) => ({
      spec: null, source: 'unset', model: { spec, source: 'hardcoded' }, temperature: { value: null, source: 'unset' },
    })
    return {
      agentCapabilityRequirements: {
        generator: { required: ['toolCalling'], bar: { minContextTokens: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] } },
        auditor: { required: [], bar: { minContextTokens: 128_000, needs: [] } },
      },
      resolved: { agentModels: { generator: agent('openai:gpt-5.4'), auditor: agent('x:fits') } },
    }
  }

  function renderWithLocation() {
    function Where() {
      const loc = useLocation()
      return <div data-testid="where">{loc.pathname + loc.search}</div>
    }
    return render(
      <MemoryRouter initialEntries={['/admin/models/catalog']}>
        <Routes>
          <Route path="/admin/models/catalog" element={<PricingPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    )
  }

  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    apiState.appSettings.mockResolvedValue(settingsWithAgents())
    apiState.list.mockResolvedValue([
      makeRow({
        _id: 'fit', namePattern: 'x:fits', toolCalling: true, reasoning: true, imageInput: true,
        maxInputTokens: 400_000, available: true,
      }),
      makeRow({ _id: 'gone', namePattern: 'x:not-offered', available: false, unavailableReason: 'notListed' }),
    ])
  })

  it('copies the full model name', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(screen.getByRole('button', { name: 'Copy x:fits' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('x:fits'))
  })

  it('lists every agent with its current model and a mark where the model fits', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(screen.getByRole('button', { name: /Assign x:fits to an agent/i }))
    const menu = await screen.findByRole('menu')
    const generator = within(menu).getByRole('menuitem', { name: /Generator/ })
    expect(generator.textContent).toMatch(/now: openai:gpt-5\.4/)
    expect(generator.textContent).toMatch(/fits/)
    const auditor = within(menu).getByRole('menuitem', { name: /Auditor/ })
    expect(auditor.textContent).toMatch(/already using it/)
    // The note sits under the menu, and the menu is described by it.
    expect(menu).toHaveAccessibleDescription(/Nothing changes until you press Save agent models/)
  })

  it('opens Assignments with the model filled in for the picked agent', async () => {
    renderWithLocation()
    await screen.findByText('x:fits')
    fireEvent.click(screen.getByRole('button', { name: /Assign x:fits to an agent/i }))
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Generator/ }))
    await waitFor(() =>
      expect(screen.getByTestId('where').textContent).toBe('/admin/models/assignment?agent=generator&model=x%3Afits'),
    )
  })

  it('grays out Assign to on a model the suppliers do not offer, says why, and still copies it', async () => {
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(within(screen.getByTestId('availability-toggle')).getByRole('button', { name: /Hide models you can't use/ }))
    await screen.findByText('x:not-offered')
    expect(screen.getByRole('button', { name: /x:not-offered is not available on this install/i })).toBeDisabled()
    // No supplier is listed for `x`, so its id stands in for the name.
    expect(screen.getByRole('button', { name: 'No longer offered by X' })).toBeInTheDocument()
    expect(screen.queryByText('Not available')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Copy x:not-offered' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('x:not-offered'))
  })

  it('names the key a model needs, and where to put it on hover', async () => {
    apiState.list.mockResolvedValue({
      rows: [
        makeRow({ _id: 'fit', namePattern: 'x:fits', available: true }),
        makeRow({ _id: 'opus', namePattern: 'anthropic:claude-opus-5', available: false, unavailableReason: 'noKey' }),
      ],
      retired: [],
      suppliers: [{ supplier: 'anthropic', name: 'Anthropic', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_ANTHROPIC' }],
    })
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(within(screen.getByTestId('availability-toggle')).getByRole('button', { name: /Hide models you can't use/ }))
    const label = await screen.findByRole('button', { name: 'Needs an Anthropic key' })
    fireEvent.focus(label)
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Put an Anthropic key in MODEL_API_KEY_ANTHROPIC in your .env file, then restart.',
    )
    // Drawn outside the table's scroll box, so the last row's text is never cut off.
    expect(screen.getByRole('tooltip').closest('table')).toBeNull()
  })

  it('asks for a connection, naming no key setting, when OttoCloud is not set up', async () => {
    apiState.list.mockResolvedValue({
      rows: [
        makeRow({ _id: 'fit', namePattern: 'x:fits', available: true }),
        makeRow({ _id: 'oc', namePattern: 'ottocloud:anthropic/claude-opus-5', available: false, unavailableReason: 'noKey' }),
      ],
      retired: [],
      suppliers: [{ supplier: 'ottocloud', name: 'OttoCloud', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_OTTOCLOUD' }],
    })
    renderPage()
    await screen.findByText('x:fits')
    fireEvent.click(within(screen.getByTestId('availability-toggle')).getByRole('button', { name: /Hide models you can't use/ }))
    fireEvent.focus(await screen.findByRole('button', { name: 'Connect to OttoCloud' }))
    const tip = screen.getByRole('tooltip')
    expect(tip).toHaveTextContent("This install isn't connected to OttoCloud.")
    expect(tip.textContent).not.toMatch(/MODEL_API_KEY/)
  })
})

/**
 * Models this install cannot use are hidden unless asked for. Hiding is the
 * default and is the absence of a condition, so a view saved before the toggle
 * existed hides them too.
 */
describe('PricingPage — available models', () => {
  function toggle() {
    return within(screen.getByTestId('availability-toggle')).getByRole('button', { name: /Hide models you can't use/ })
  }

  beforeEach(() => {
    apiState.list.mockResolvedValue([
      makeRow({ _id: 'a', namePattern: 'openai:gpt-5.4', available: true, costCategory: 'high' }),
      makeRow({ _id: 'b', namePattern: 'openai:gpt-5.4-mini', available: true, costCategory: 'low' }),
      makeRow({ _id: 'c', namePattern: 'anthropic:claude-sonnet-4.6', available: false, unavailableReason: 'noKey', costCategory: 'high' }),
      makeRow({ _id: 'd', namePattern: 'openrouter:anthropic/claude-sonnet-4.6', available: false, unavailableReason: 'noKey', costCategory: 'high' }),
      makeRow({ _id: 'e', namePattern: 'openrouter:meta/llama-4', available: false, unavailableReason: 'noKey', costCategory: 'low' }),
      // An older backend sends no `available`; that row counts as usable.
      makeRow({ _id: 'f', namePattern: 'google:gemini-3-pro' }),
    ])
  })

  it('hides unusable models by default and counts them', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    expect(screen.getByText('google:gemini-3-pro')).toBeInTheDocument()
    expect(screen.queryByText('anthropic:claude-sonnet-4.6')).not.toBeInTheDocument()
    expect(toggle()).toHaveAttribute('aria-pressed', 'true')
    expect(toggle().textContent).toMatch(/3$/)
    expect(screen.getByText('Showing 3 of 6 rows')).toBeInTheDocument()
  })

  it('counts only unusable models matching the other filters, and brings only those back', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    fireEvent.change(screen.getByLabelText(/Filter by name pattern/i), { target: { value: 'claude-sonnet' } })
    await waitFor(() => expect(toggle().textContent).toMatch(/2$/))

    fireEvent.click(toggle())
    expect(await screen.findByText('anthropic:claude-sonnet-4.6')).toBeInTheDocument()
    expect(screen.getByText('openrouter:anthropic/claude-sonnet-4.6')).toBeInTheDocument()
    // The name filter still applies.
    expect(screen.queryByText('openrouter:meta/llama-4')).not.toBeInTheDocument()
    expect(screen.queryByText('openai:gpt-5.4')).not.toBeInTheDocument()
    expect(screen.getByText("Including models you can't use")).toBeInTheDocument()
  })

  it('stays off when a preset is applied', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    fireEvent.click(toggle())
    fireEvent.click(within(screen.getByTestId('catalog-presets')).getByRole('button', { name: /In use/ }))
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
  })

  it('keeps the toggle off across visits', async () => {
    const first = renderPage()
    await screen.findByText('openai:gpt-5.4')
    fireEvent.click(toggle())
    first.unmount()
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('anthropic:claude-sonnet-4.6')).toBeInTheDocument()
  })

  it('says which keys the shown models wait on, counted under the other filters', async () => {
    apiState.list.mockResolvedValue({
      rows: [
        makeRow({ _id: 'a', namePattern: 'openai:gpt-5.4', available: true }),
        makeRow({ _id: 'c', namePattern: 'anthropic:claude-sonnet-4.6', available: false, unavailableReason: 'noKey' }),
        makeRow({ _id: 'd', namePattern: 'openrouter:anthropic/claude-sonnet-4.6', available: false, unavailableReason: 'noKey' }),
        makeRow({ _id: 'e', namePattern: 'openrouter:meta/llama-4', available: false, unavailableReason: 'noKey' }),
        // No key would help this one, so it is not on the line.
        makeRow({ _id: 'g', namePattern: 'mistral:mistral-large-4', available: false, unavailableReason: 'unsupported' }),
      ],
      retired: [],
      suppliers: [
        { supplier: 'anthropic', name: 'Anthropic', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_ANTHROPIC' },
        { supplier: 'openrouter', name: 'OpenRouter', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_OPENROUTER' },
      ],
    })
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    // Hidden models: nothing to explain.
    expect(screen.queryByTestId('missing-setup')).not.toBeInTheDocument()

    fireEvent.click(toggle())
    expect(await screen.findByTestId('missing-setup')).toHaveTextContent('Needs a key: Anthropic (1), OpenRouter (2).')

    fireEvent.change(screen.getByLabelText(/Filter by name pattern/i), { target: { value: 'llama' } })
    await waitFor(() => expect(screen.getByTestId('missing-setup')).toHaveTextContent('Needs a key: OpenRouter (1).'))
    expect(screen.getByTestId('missing-setup').textContent).not.toMatch(/Anthropic/)
  })

  it('names OttoCloud apart, as not connected', async () => {
    apiState.list.mockResolvedValue({
      rows: [
        makeRow({ _id: 'a', namePattern: 'openai:gpt-5.4', available: true }),
        makeRow({ _id: 'c', namePattern: 'anthropic:claude-sonnet-4.6', available: false, unavailableReason: 'noKey' }),
        makeRow({ _id: 'o', namePattern: 'ottocloud:anthropic/claude-opus-5', available: false, unavailableReason: 'noKey' }),
      ],
      retired: [],
      suppliers: [
        { supplier: 'anthropic', name: 'Anthropic', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_ANTHROPIC' },
        { supplier: 'ottocloud', name: 'OttoCloud', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_OTTOCLOUD' },
      ],
    })
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    fireEvent.click(toggle())
    expect(await screen.findByTestId('missing-setup')).toHaveTextContent('Needs a key: Anthropic (1). Not connected: OttoCloud (1).')
  })

  it('leaves unusable models out of the cost-band counts while hidden', async () => {
    renderPage()
    await screen.findByText('openai:gpt-5.4')
    // Two usable High models would be four if the hidden ones were counted.
    expect(screen.getByRole('button', { name: /High/ }).textContent).toMatch(/1/)
  })
})

describe('PricingPage — where models come from', () => {
  it('shows the suppliers card above the catalog', async () => {
    apiState.list.mockResolvedValue({
      rows: [makeRow({ _id: 'a', namePattern: 'ottocloud:openai/gpt-5.4', available: true })],
      retired: [],
      suppliers: [{ supplier: 'ottocloud', name: 'OttoCloud', state: 'ready', listedCount: 419, keySetting: 'MODEL_API_KEY_OTTOCLOUD', listingJobId: 'ottocloudPricingRefresh' }],
    })
    renderPage()
    expect(await screen.findByText('Where models come from')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh now' })).toBeInTheDocument()
  })

  it('shows the new supplier state on the page after Refresh now finishes', async () => {
    const row = makeRow({ _id: 'a', namePattern: 'ottocloud:openai/gpt-5.4', available: true })
    const ottocloud = { supplier: 'ottocloud', name: 'OttoCloud', keySetting: 'MODEL_API_KEY_OTTOCLOUD', listingJobId: 'ottocloudPricingRefresh' }
    apiState.list
      .mockResolvedValueOnce({ rows: [row], retired: [], suppliers: [{ ...ottocloud, state: 'failed', listedCount: 0 }] })
      .mockResolvedValue({ rows: [row], retired: [], suppliers: [{ ...ottocloud, state: 'ready', listedCount: 419 }] })
    apiState.runNow.mockResolvedValue({ runId: 'r1' })
    apiState.jobDetail.mockResolvedValue({
      job: {},
      recentRuns: [{ runId: 'r1', status: 'succeeded', completedAt: new Date().toISOString(), errorSummary: null }],
    })
    renderPage()
    expect(await screen.findByText("Couldn't reach")).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }))

    expect(await screen.findByText('Updated.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(await screen.findByText('419 models', { exact: false })).toBeInTheDocument()
    expect(screen.queryByText("Couldn't reach")).not.toBeInTheDocument()
  })
})

/** A Free level for models at $0 for input and output, set aside by
 * the server before it ranks the paid models. */
describe('PricingPage — Free cost level', () => {
  function rows() {
    return [
      makeRow({ _id: 'f1', namePattern: 'p:free-a', costCategory: 'free' }),
      makeRow({ _id: 'f2', namePattern: 'p:free-b', costCategory: 'free' }),
      makeRow({ _id: 'l1', namePattern: 'p:cheap', costCategory: 'low' }),
      makeRow({ _id: 'h1', namePattern: 'p:dear', costCategory: 'high' }),
    ]
  }

  function toggle(name: RegExp) {
    return within(screen.getByTestId('cost-band-toggles')).getByRole('button', { name })
  }

  /** A model's cost label, found in its own row by the label's hover text. */
  function costLabel(namePattern: string, title: string): HTMLElement {
    return within(screen.getByText(namePattern).closest('tr')!).getByTitle(title)
  }

  beforeEach(() => {
    apiState.list.mockResolvedValue(rows())
    apiState.coverage.mockResolvedValue({ models: [], unpricedInUseCount: 0 })
  })

  it('labels a free model Free with no $, and each paid level with its own count of $', async () => {
    renderPage()
    await screen.findByText('p:free-a')

    expect(costLabel('p:free-a', 'Free: no charge for input or output')).toHaveTextContent(/^Free$/)
    // The signs alone show: one for Low, three for High, none grayed.
    const low = costLabel('p:cheap', 'Relative cost — Low')
    expect(low.querySelector('[aria-hidden="true"]')).toHaveTextContent(/^\$$/)
    expect(costLabel('p:dear', 'Relative cost — High').querySelector('[aria-hidden="true"]')).toHaveTextContent(/^\$\$\$$/)
    // The word stays for screen readers, hidden from sight.
    expect(within(low).getByText('Low')).toHaveClass('sr-only')
  })

  it('puts a Free button first, with its count', async () => {
    renderPage()
    await screen.findByText('p:free-a')

    const buttons = within(screen.getByTestId('cost-band-toggles')).getAllByRole('button')
    expect(buttons[0]).toHaveTextContent(/^Free\s*2$/)
    expect(buttons[0]).toHaveAttribute('title', 'Show only free models')
  })

  it('lists only free models when Free is clicked, and adds Low when Low is clicked too', async () => {
    renderPage()
    await screen.findByText('p:free-a')

    fireEvent.click(toggle(/^Free/))
    await waitFor(() => expect(screen.queryByText('p:cheap')).toBeNull())
    expect(screen.getByText('p:free-b')).toBeInTheDocument()
    expect(within(screen.getByTestId('filter-chips')).getByText(/Cost is Free/i)).toBeInTheDocument()

    fireEvent.click(toggle(/^Low/))
    await waitFor(() => expect(screen.getByText('p:cheap')).toBeInTheDocument())
    expect(screen.getByText('p:free-a')).toBeInTheDocument()
    expect(screen.queryByText('p:dear')).toBeNull()
  })

  it('sorts Free before Low when sorted by cost', async () => {
    const user = userEvent.setup()
    apiState.list.mockResolvedValue([
      makeRow({ _id: 's1', namePattern: 'm:aaa', costCategory: 'high' }),
      makeRow({ _id: 's2', namePattern: 'm:mmm', costCategory: 'low' }),
      makeRow({ _id: 's3', namePattern: 'm:zzz', costCategory: 'free' }),
    ])
    renderPage()
    await screen.findByText('m:aaa')
    await user.click(screen.getByRole('columnheader', { name: /^Cost$/ }))
    const order = screen.getAllByText(/^m:/).map((el) => el.textContent)
    expect(order).toEqual(['m:zzz', 'm:mmm', 'm:aaa'])
  })
})

describe('PricingPage — the Added filter', () => {
  beforeEach(() => {
    apiState.list.mockResolvedValue([makeRow({ _id: '1', namePattern: 'p:cheap' })])
    apiState.coverage.mockResolvedValue({ models: [], unpricedInUseCount: 0 })
  })

  it('turns Add filter on only once the date is typed in full', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('p:cheap')
    fireEvent.click(screen.getByRole('button', { name: /More filters/i }))
    await chooseOption(screen.getByLabelText(/^Add a filter$/i), 'added')
    const add = screen.getByRole('button', { name: /^Add filter$/i })
    expect(add).toBeDisabled()
    const date = screen.getAllByRole('group', { name: 'Date' })[0]!
    await user.click(within(date).getByRole('spinbutton', { name: /^month/ }))
    await user.keyboard('1001')
    expect(add).toBeDisabled()
    await user.keyboard('2026')
    expect(add).toBeEnabled()
    await user.click(add)
    const chips = await screen.findByTestId('filter-chips')
    expect(chips).toHaveTextContent(/Added is after Oct 1, 2026/)
  })
})
