/**
 * The health badge on a variant's Reports page, and its hover text.
 *
 * The badge says Healthy, Attention needed or Critical from the newest
 * five runs in the chosen window, type and suite. Its hover text gives
 * the rule with the page's own numbers, so a user can see why it says
 * what it says. The first block checks the badge and the text it builds;
 * the second renders the page and checks both forms of the badge carry
 * that text, and that it follows the filters.
 *
 * In the rendered cases every hook the page reads is stubbed, and the
 * cards and lists below the header are replaced with nothing, since this
 * file is about the header's badge only.
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { chooseOption } from '@/__tests__/chooseOption'

/** A run as the trends read returns it, with only the fields the badge
 * and the page header read. */
function run(passRate: number, failed: number, i = 0) {
  return {
    runId: `run-${i}`,
    createdAt: new Date(Date.UTC(2026, 10, 12 - i)).toISOString(),
    passRate,
    failed,
  }
}
type Run = ReturnType<typeof run>
function runs(...rows: [passRate: number, failed: number][]): Run[] {
  return rows.map(([passRate, failed], i) => run(passRate, failed, i))
}

const RULE =
  'Healthy means none of the last 5 runs had a failure. Critical means they averaged below 50%.'

/** The runs the stubbed trends read answers with, keyed on the filters
 * it was called with. Each test sets its own. */
const trendsFor = vi.hoisted(() => ({
  pick: (_opts: { window?: string; runType?: string; suite?: string }): unknown[] => [],
}))
/** The triage counts the stubbed overview answers with. */
const triage = vi.hoisted(() => ({ meta: {} as Record<string, number> }))

vi.mock('../hooks/useTrends', () => ({
  useTrends: (_variantId: string, opts: { window?: string; runType?: string; suite?: string }) => ({
    isLoading: false,
    error: null,
    data: { runs: trendsFor.pick(opts) },
  }),
}))
vi.mock('../hooks/useTriage', () => {
  const bucket = (n: number | undefined) => ({ total: n ?? 0, returned: 0 })
  return {
    useTriageOverview: () => {
      const m = triage.meta
      return {
        isLoading: false,
        error: null,
        data: {
          buckets: {},
          bucketMeta: {
            newFailures: bucket(m.newFailures),
            persistentFailures: bucket(m.persistentFailures),
            flaky: bucket(m.flaky),
            skipped: bucket(0),
            resolved: bucket(0),
            all: bucket(m.all),
          },
        },
      }
    },
    useTriageBucket: () => ({
      entries: [],
      meta: { total: 0, returned: 0 },
      isLoading: false,
      error: null,
      loadMore: async () => {},
    }),
  }
})
vi.mock('../hooks/useIssueCoverageTrend', () => ({ useIssueCoverageTrend: () => ({ data: undefined }) }))
vi.mock('@/hooks/useCoverage', () => ({
  useCoverage: () => ({ data: undefined, isLoading: false, isError: false }),
}))
vi.mock('@/hooks/useAppContext', () => {
  const ctx = {
    workspaceId: 'ws-1',
    allVariants: [{ id: 'v-1', name: 'Staging', applicationId: 'app-1' }],
  }
  return { useAppContext: () => ctx, useAppContextOptional: () => ctx }
})
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testSuitesAPI: {
      getByAppAndVariant: vi.fn(async () => [{ id: 'suite-smoke', name: 'Smoke' }]),
    },
  }
})
vi.mock('../components/SummaryCards', () => ({ SummaryCards: () => null }))
vi.mock('../components/IssueCoverageCard', () => ({ IssueCoverageCard: () => null }))
vi.mock('../components/IssueCoverageGapList', () => ({ IssueCoverageGapList: () => null }))
vi.mock('../components/RunOutcomeGrid', () => ({ RunOutcomeGrid: () => null }))
vi.mock('../components/TriageTestList', () => ({ TriageTestList: () => null }))
// The triage tabs show which tab is open, and offer one way to open
// another, so a test can tell whether the badge's click moved it.
vi.mock('../components/TriageTabs', () => ({
  TriageTabs: ({ active, onChange }: { active: string; onChange: (tab: string) => void }) => (
    <div>
      <span data-testid="open-triage-tab">{active}</span>
      <button type="button" onClick={() => onChange('all')}>Open the All tab</button>
    </div>
  ),
}))
vi.mock('@/components/DownloadPdfButton', () => ({ DownloadPdfButton: () => null }))
vi.mock('@/components/EmailPdfButton', () => ({ EmailPdfButton: () => null }))

const { computeHealthBadge, healthBadgeHoverText, default: VariantDashboard } =
  await import('../VariantDashboard')

function hoverText(trendRuns: Run[]) {
  const badge = computeHealthBadge({ runs: trendRuns })
  if (!badge) throw new Error('expected a badge')
  return { label: badge.label, text: healthBadgeHoverText(badge) }
}

describe('health badge hover text', () => {
  it('reads the agreed text for 5 runs, 2 with failed tests, averaging 64%', () => {
    expect(hoverText(runs([1, 0], [1, 0], [1, 0], [0.1, 9], [0.1, 9]))).toEqual({
      label: 'Attention needed',
      text: `Based on the last 5 runs: 2 had failed tests, and the 5 runs averaged a 64% pass rate. ${RULE}`,
    })
  })

  it('says none had failed tests on a Healthy badge', () => {
    expect(hoverText(runs([1, 0], [1, 0], [0.9, 0], [1, 0], [1, 0]))).toEqual({
      label: 'Healthy',
      text: `Based on the last 5 runs: none had failed tests. ${RULE}`,
    })
  })

  it('names the real number of runs when the window holds fewer than 5, and keeps 5 in the rule', () => {
    expect(hoverText(runs([1, 0], [0.5, 2], [0.8, 1]))).toEqual({
      label: 'Attention needed',
      text: `Based on the last 3 runs: 2 had failed tests, and the 3 runs averaged a 76% pass rate. ${RULE}`,
    })
  })

  it('words a single run with failed tests on its own', () => {
    expect(hoverText(runs([0.4, 6]))).toEqual({
      label: 'Critical',
      text: `Based on the last run: it had failed tests, and its pass rate was 40%. ${RULE}`,
    })
  })

  it('words a single run with no failed tests on its own', () => {
    expect(hoverText(runs([1, 0]))).toEqual({
      label: 'Healthy',
      text: `Based on the last run: it had no failed tests. ${RULE}`,
    })
  })

  it('says 1 had failed tests when exactly one of the 5 did', () => {
    expect(hoverText(runs([1, 0], [0.9, 1], [1, 0], [1, 0], [1, 0])).text).toBe(
      `Based on the last 5 runs: 1 had failed tests, and the 5 runs averaged a 98% pass rate. ${RULE}`,
    )
  })

  it('rounds a 49.6% average down to 49%, beside a Critical badge', () => {
    const { label, text } = hoverText(runs([0.492, 5], [0.5, 4]))
    expect(label).toBe('Critical')
    expect(text).toContain('the 2 runs averaged a 49% pass rate.')
  })

  it('shows 65% for runs at 70% and 60%, not the 64% a bare round-down of the sum gives', () => {
    expect((0.7 + 0.6) / 2 * 100).toBeLessThan(65)
    expect(hoverText(runs([0.7, 3], [0.6, 4])).text).toContain('averaged a 65% pass rate.')
  })

  it('rounds a real average just under 50% down, beside a Critical badge', () => {
    // 1001 of 2001 and 999 of 1999 tests average 49.99999%.
    const { label, text } = hoverText(runs([1001 / 2001, 1000], [999 / 1999, 1000]))
    expect(label).toBe('Critical')
    expect(text).toContain('the 2 runs averaged a 49% pass rate.')
  })

  it('rounds a real average just under a whole percent down', () => {
    expect(hoverText(runs([0.6499999, 1], [0.6499999, 1])).text).toContain(
      'the 2 runs averaged a 64% pass rate.',
    )
  })

  it('never shows 100% beside runs with failed tests', () => {
    expect(hoverText(runs([1, 0], [1, 0], [1, 0], [1, 0], [0.999, 1])).text).toContain(
      'averaged a 99% pass rate.',
    )
  })

  it.each([
    [0.64, 'a 64%'],
    [0.83, 'an 83%'],
    [0.8, 'an 80%'],
    [0.89, 'an 89%'],
    [0.9, 'a 90%'],
    [0.79, 'a 79%'],
    [0.08, 'an 8%'],
    [0.11, 'an 11%'],
    [0.18, 'an 18%'],
    [0.1, 'a 10%'],
  ])('reads %s as "averaged %s pass rate"', (passRate, phrase) => {
    expect(hoverText(runs([passRate, 1], [passRate, 1])).text).toContain(
      `the 2 runs averaged ${phrase} pass rate.`,
    )
  })

  it('looks only at the newest 5 runs', () => {
    // Runs come newest first; the two older runs with failures are not counted.
    expect(hoverText(runs([1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [0.2, 8], [0.2, 8]))).toEqual({
      label: 'Healthy',
      text: `Based on the last 5 runs: none had failed tests. ${RULE}`,
    })
  })

  it('gives no badge when the window has no runs', () => {
    expect(computeHealthBadge({ runs: [] })).toBeNull()
  })
})

describe('health badge on the Reports page', () => {
  beforeEach(() => {
    triage.meta = {}
    Element.prototype.scrollIntoView = vi.fn()
  })

  function renderPage() {
    return render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/variants/v-1/dashboard']}>
        <Routes>
          <Route path="/workspaces/:workspaceId/variants/:variantId/dashboard" element={<VariantDashboard />} />
        </Routes>
      </MemoryRouter>,
      { wrapper: queryClientWrapper() },
    )
  }
  function header() {
    return screen.getByRole('heading', { level: 1, name: 'Staging' }).parentElement!
  }

  it('shows the hover text on the plain badge', () => {
    trendsFor.pick = () => runs([1, 0], [1, 0], [1, 0])
    renderPage()
    expect(within(header()).getByText('Healthy')).toHaveAttribute(
      'title',
      `Based on the last 3 runs: none had failed tests. ${RULE}`,
    )
  })

  it('shows the same text on the badge that jumps to triage, and the click still jumps', () => {
    trendsFor.pick = () => runs([1, 0], [1, 0], [1, 0], [0.1, 9], [0.1, 9])
    triage.meta = { persistentFailures: 2 }
    renderPage()

    const badge = within(header()).getByRole('button', {
      name: 'Attention needed: 2 persistent failures. Jump to triage.',
    })
    expect(badge).toHaveAttribute(
      'title',
      `Based on the last 5 runs: 2 had failed tests, and the 5 runs averaged a 64% pass rate. ${RULE}`,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open the All tab' }))
    expect(screen.getByTestId('open-triage-tab')).toHaveTextContent('all')
    fireEvent.click(badge)
    expect(screen.getByTestId('open-triage-tab')).toHaveTextContent('persistentFailures')
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })

  it('follows the Window, Type and Suite filters', async () => {
    trendsFor.pick = ({ window, runType, suite }) => {
      if (suite === 'suite-smoke') return runs([0.4, 6])
      if (runType === 'all') return runs([1, 0], [0.5, 5], [0.5, 5])
      if (window === '7d') return runs([1, 0], [1, 0])
      return runs([1, 0], [1, 0], [1, 0], [0.1, 9], [0.1, 9])
    }
    renderPage()
    const titleOf = (label: string) => within(header()).getByText(label).getAttribute('title')

    expect(titleOf('Attention needed')).toBe(
      `Based on the last 5 runs: 2 had failed tests, and the 5 runs averaged a 64% pass rate. ${RULE}`,
    )

    // Each filter is a one-at-a-time row of radio choices.
    const windowGroup = screen.getByRole('radiogroup', { name: 'Window' })
    expect(within(windowGroup).getByRole('radio', { name: '30d' })).toBeChecked()
    fireEvent.click(within(windowGroup).getByRole('radio', { name: '7d' }))
    expect(within(windowGroup).getByRole('radio', { name: '7d' })).toBeChecked()
    expect(within(windowGroup).getByRole('radio', { name: '30d' })).not.toBeChecked()
    expect(titleOf('Healthy')).toBe(`Based on the last 2 runs: none had failed tests. ${RULE}`)

    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Type' })).getByRole('radio', { name: 'All' }))
    expect(titleOf('Attention needed')).toBe(
      `Based on the last 3 runs: 2 had failed tests, and the 3 runs averaged a 66% pass rate. ${RULE}`,
    )

    await chooseOption(await screen.findByLabelText('Filter dashboard by test suite'), 'suite-smoke')
    expect(titleOf('Critical')).toBe(
      `Based on the last run: it had failed tests, and its pass rate was 40%. ${RULE}`,
    )
  })
})
