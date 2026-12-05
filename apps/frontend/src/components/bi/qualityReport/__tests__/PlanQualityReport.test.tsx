/**
 * Tests for the Plan quality report's Flags column and where its expanded
 * row puts the "Covers test objective" words. The shared table, badge and
 * cell pieces are covered in `qualityReport.test.tsx`.
 *
 * The `biAPI` surface and the analytics scope hook are mocked so the
 * test stays on the component, as `TestQualityReport.test.tsx` does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PlanQualityReportRow, QualityReport } from '@/lib/api'

const planQualityReportMock = vi.fn()

vi.mock('@/lib/api', () => ({
  biAPI: {
    planQualityReport: (...args: unknown[]) => planQualityReportMock(...args),
    reportCsv: vi.fn(),
  },
}))

vi.mock('../../scope', () => ({
  useAnalyticsScopeKey: () => 'test-scope',
}))

const { PlanQualityReport } = await import('../PlanQualityReport.js')

function planRow(flags: Partial<PlanQualityReportRow['flags']> = {}, over: Partial<PlanQualityReportRow> = {}): PlanQualityReportRow {
  return {
    runId: 'run-abcdef12',
    auditedAt: '2026-11-20T12:00:00.000Z',
    scope: {
      orgId: 'org-1', orgName: 'Acme Corp', workspaceId: 'ws-1', workspaceName: 'Web App',
      applicationId: 'app-1', applicationName: 'Storefront', variantId: 'var-1', variantName: 'Production',
    },
    model: 'openrouter:test-model',
    tokens: { promptTokens: 1000, completionTokens: 400, totalTokens: 1400 },
    durationMs: 4200,
    pqi: 40,
    band: 'poor',
    objectiveCompletion: 2,
    objectiveEvidence: 'Targets the checkout page the request names.',
    objectivePlanWide: false,
    testName: 'Checkout page opens',
    oracleQuality: 1,
    stepExecutability: 3,
    flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0, ...flags },
    planEvidence: { requestSummary: 'summary' },
    testEvidence: { representativeStep: 'step', strongestExpect: 'expect' },
    efficiency: { costCents: 100, qiPerDollar: 40, qiPer1MTokens: 28.6 },
    ...over,
  }
}

function report(rows: PlanQualityReportRow[]): QualityReport<PlanQualityReportRow> {
  return { rows, truncated: false, rowCap: 3000, generatedAt: '2026-11-20T12:00:00.000Z' }
}

function renderReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <PlanQualityReport filter={{}} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  planQualityReportMock.mockReset()
})

describe('PlanQualityReport flags', () => {
  it('shows the weak-check count in the words the chart uses', async () => {
    planQualityReportMock.mockResolvedValue(report([planRow({ weakExpect: 3 })]))
    renderReport()
    await screen.findByText('Checkout page opens')
    expect(screen.getByText('Weak expectation×3')).toBeInTheDocument()
    expect(screen.queryByText(/weakExpect/)).not.toBeInTheDocument()
  })
})

describe('PlanQualityReport objective words', () => {
  /** The expanded row's evidence, as heading → labels. */
  function sectionsShown() {
    return Object.fromEntries(screen.getAllByRole('heading', { level: 4 }).map(h => [
      h.textContent,
      [...h.parentElement!.querySelectorAll('dt')].map(d => d.textContent),
    ]))
  }

  it("shows a test row's own objective words under that test", async () => {
    planQualityReportMock.mockResolvedValue(report([planRow()]))
    renderReport()
    fireEvent.click(await screen.findByText('Checkout page opens'))
    expect(sectionsShown()).toEqual({
      'Plan evidence': ['Request summary'],
      'Per-test evidence — Checkout page opens': ['Objective evidence', 'Representative step', 'Strongest expect'],
    })
    const perTest = screen.getByText('Per-test evidence — Checkout page opens').parentElement!
    expect(within(perTest).getByText('Targets the checkout page the request names.')).toBeInTheDocument()
  })

  it("shows an older plan's one objective sentence with the plan, not under a test", async () => {
    planQualityReportMock.mockResolvedValue(report([planRow({}, { objectiveCompletion: 3, objectiveEvidence: 'The plan covers most of it.', objectivePlanWide: true })]))
    renderReport()
    fireEvent.click(await screen.findByText('Checkout page opens'))
    expect(sectionsShown()).toEqual({
      'Plan evidence': ['Request summary', 'Objective evidence'],
      'Per-test evidence — Checkout page opens': ['Representative step', 'Strongest expect'],
    })
  })

  it("shows an older empty plan's one objective sentence with the plan, and nothing for a newer empty plan", async () => {
    const empty = { testName: null, oracleQuality: null, stepExecutability: null, testEvidence: null }
    planQualityReportMock.mockResolvedValue(report([planRow({}, { ...empty, objectiveCompletion: 1, objectiveEvidence: 'The plan has no tests.', objectivePlanWide: true })]))
    const { unmount } = renderReport()
    fireEvent.click(await screen.findByText('(no tests)'))
    expect(sectionsShown()).toEqual({ 'Plan evidence': ['Request summary', 'Objective evidence'] })
    expect(screen.getByText('The plan has no tests.')).toBeInTheDocument()
    unmount()

    planQualityReportMock.mockResolvedValue(report([planRow({}, { ...empty, objectiveCompletion: null, objectiveEvidence: null })]))
    renderReport()
    fireEvent.click(await screen.findByText('(no tests)'))
    expect(sectionsShown()).toEqual({ 'Plan evidence': ['Request summary'] })
  })
})
