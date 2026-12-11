/**
 * Tests for the Heal quality detail report — the healer-stage
 * sibling of the Plan / Test quality reports. Mirrors
 * `qualityReport.test.tsx` in spirit: the shared building blocks
 * (`ScoreBadge`, `DimensionCell`, `QualityReportTable`) are covered
 * there, so this file exercises the healer-specific surface —
 * the five HQI dimension columns, the delta-flag rendering, the
 * evidence expansion panel, and the CSV export wiring.
 *
 * The `biAPI` surface and the analytics scope hook are mocked so the
 * test stays focused on the component contract, not on URL parsing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { HealQualityReportRow, QualityReport } from '@/lib/api'

const healQualityReportMock = vi.fn()
const reportCsvMock = vi.fn()

vi.mock('@/lib/api', () => ({
  biAPI: {
    healQualityReport: (...args: unknown[]) => healQualityReportMock(...args),
    reportCsv: (...args: unknown[]) => reportCsvMock(...args),
  },
}))

vi.mock('../../scope', () => ({
  useAnalyticsScopeKey: () => 'test-scope',
}))

const { HealQualityReport } = await import('../HealQualityReport.js')

function healRow(over: Partial<HealQualityReportRow> = {}): HealQualityReportRow {
  return {
    runId: 'run-abcdef12',
    testName: 'Checkout adds item',
    auditedAt: '2026-05-19T12:00:00.000Z',
    scope: {
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'Storefront',
      variantId: 'var-1',
      variantName: 'Production',
    },
    model: 'openrouter:test-model',
    tokens: { promptTokens: 1000, completionTokens: 400, totalTokens: 1400 },
    durationMs: 3500,
    hqi: 78,
    band: 'good',
    intentPreservation: 4,
    repairCorrectness: 3,
    oraclePreservation: 4,
    patchMinimality: 3,
    deltaFlags: {
      introducedEmptyAssertion: false,
      introducedUrlRegexOr: true,
      introducedSilentSkipGuard: false,
      introducedWholePageVisible: false,
      introducedCantFail: false,
      introducedCaughtCheck: false,
      introducedSignInPageCheck: false,
      introducedYesNoCheck: false,
      testRemovedOrSkipped: false,
      assertionCountDelta: -1,
      healedTestPassed: true,
    },
    evidence: {
      failureContext: 'locator timed out',
      repairEvidence: 'root cause fixed',
      intentEvidence: 'intent preserved',
      oracleEvidence: 'oracle kept',
      patchEvidence: 'minimal patch',
    },
    efficiency: { costCents: 200, qiPerDollar: 39, qiPer1MTokens: 55.7 },
    ...over,
  }
}

function report(rows: HealQualityReportRow[]): QualityReport<HealQualityReportRow> {
  return { rows, truncated: false, rowCap: 3000, generatedAt: '2026-05-19T12:00:00.000Z' }
}

function renderReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <HealQualityReport filter={{}} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  healQualityReportMock.mockReset()
  reportCsvMock.mockReset()
})

describe('HealQualityReport', () => {
  it('renders the four HQI dimension column headers and the HQI badge', async () => {
    healQualityReportMock.mockResolvedValue(report([healRow()]))
    renderReport()
    await screen.findByText('Checkout adds item')
    // HQI composite badge.
    expect(screen.getByText('78')).toBeInTheDocument()
    // The four healer dimension headers.
    expect(screen.getByText('Covers test objective')).toBeInTheDocument()
    expect(screen.getByText('Fixes the real cause')).toBeInTheDocument()
    expect(screen.getByText('Checks not weakened')).toBeInTheDocument()
    expect(screen.getByText('Makes the smallest needed change')).toBeInTheDocument()
    // The removed dimension's column header is gone.
    expect(screen.queryByText('Robust.')).not.toBeInTheDocument()
  })

  it('surfaces the introduced anti-pattern delta-flag', async () => {
    healQualityReportMock.mockResolvedValue(report([healRow()]))
    renderReport()
    await screen.findByText('Checkout adds item')
    // urlRegexOr was introduced by the heal — shown as a red flag.
    expect(screen.getByText('urlRegexOr')).toBeInTheDocument()
  })

  it('shows an added whole-page visible check in plain words', async () => {
    healQualityReportMock.mockResolvedValue(
      report([healRow({ deltaFlags: { ...healRow().deltaFlags, introducedWholePageVisible: true } })]),
    )
    renderReport()
    await screen.findByText('Checkout adds item')
    expect(screen.getByText('introduced whole page visible')).toBeInTheDocument()
  })

  it('shows the three newer added checks in plain words', async () => {
    healQualityReportMock.mockResolvedValue(
      report([healRow({ deltaFlags: { ...healRow().deltaFlags, introducedCantFail: true, introducedCaughtCheck: true, introducedSignInPageCheck: true } })]),
    )
    renderReport()
    await screen.findByText('Checkout adds item')
    expect(screen.getByText("introduced check that can't fail")).toBeInTheDocument()
    expect(screen.getByText('introduced failure caught')).toBeInTheDocument()
    expect(screen.getByText('introduced sign-in page check')).toBeInTheDocument()
  })

  it('shows an added yes-or-no check in plain words', async () => {
    healQualityReportMock.mockResolvedValue(report([healRow({ deltaFlags: { ...healRow().deltaFlags, introducedYesNoCheck: true } })]))
    renderReport()
    await screen.findByText('Checkout adds item')
    expect(screen.getByText('introduced yes-or-no check')).toBeInTheDocument()
  })

  it('shows a reRunFailed flag when the healed test did not pass', async () => {
    healQualityReportMock.mockResolvedValue(
      report([healRow({ deltaFlags: { ...healRow().deltaFlags, healedTestPassed: false } })]),
    )
    renderReport()
    await screen.findByText('Checkout adds item')
    expect(screen.getByText('reRunFailed')).toBeInTheDocument()
  })

  it('expands a row to reveal the healer evidence section', async () => {
    healQualityReportMock.mockResolvedValue(report([healRow()]))
    renderReport()
    await screen.findByText('Checkout adds item')
    expect(screen.queryByText('locator timed out')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Checkout adds item'))
    expect(screen.getByText('locator timed out')).toBeInTheDocument()
    // The repair-evidence row (grounds repairCorrectness) renders.
    expect(screen.getByText('root cause fixed')).toBeInTheDocument()
  })

  it('shows the empty message when no healed tests match', async () => {
    healQualityReportMock.mockResolvedValue(report([]))
    renderReport()
    await screen.findByText('No audited healed tests match these filters.')
  })

  it('wires the CSV export to the heal-quality endpoint', async () => {
    healQualityReportMock.mockResolvedValue(report([healRow()]))
    reportCsvMock.mockResolvedValue(new Blob(['csv']))
    renderReport()
    await screen.findByText('Checkout adds item')
    fireEvent.click(screen.getByTitle('Export / save as CSV'))
    fireEvent.click(screen.getByText('Scores only'))
    await waitFor(() => expect(reportCsvMock).toHaveBeenCalled())
    expect(reportCsvMock.mock.calls[0][0]).toBe('heal-quality')
  })
})
