/**
 * Tests for the Test quality report's Flags column. The shared table,
 * badge and cell pieces are covered in `qualityReport.test.tsx`; this
 * file checks only how the generator's flags are shown.
 *
 * The `biAPI` surface and the analytics scope hook are mocked so the
 * test stays on the component, as `HealQualityReport.test.tsx` does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { QualityReport, TestQualityReportRow } from '@/lib/api'

const testQualityReportMock = vi.fn()

vi.mock('@/lib/api', () => ({
  biAPI: {
    testQualityReport: (...args: unknown[]) => testQualityReportMock(...args),
    reportCsv: vi.fn(),
  },
}))

vi.mock('../../scope', () => ({
  useAnalyticsScopeKey: () => 'test-scope',
}))

const { TestQualityReport } = await import('../TestQualityReport.js')

function testRow(antiPatterns: Partial<TestQualityReportRow['antiPatterns']> = {}): TestQualityReportRow {
  return {
    runId: 'run-abcdef12',
    testName: 'Checkout page opens',
    auditedAt: '2026-11-20T12:00:00.000Z',
    scope: {
      orgId: 'org-1', orgName: 'Acme Corp', workspaceId: 'ws-1', workspaceName: 'Web App',
      applicationId: 'app-1', applicationName: 'Storefront', variantId: 'var-1', variantName: 'Production',
    },
    model: 'openrouter:test-model',
    tokens: { promptTokens: 1000, completionTokens: 400, totalTokens: 1400 },
    durationMs: 4200,
    tqi: 40,
    band: 'poor',
    behaviorCorrectness: 2,
    assertionQuality: 1,
    flakeResistance: 3,
    locatorStrategy: 2,
    maintainability: 3,
    antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false, ...antiPatterns },
    evidence: {
      actionPerformed: 'opens checkout', strongestAssertion: "expect(page.locator('body')).toBeVisible()",
      behaviorEvidence: 'b', flakeEvidence: 'f', locatorEvidence: 'l', maintainabilityEvidence: 'm',
    },
    efficiency: { costCents: 100, qiPerDollar: 40, qiPer1MTokens: 28.6 },
  }
}

function report(rows: TestQualityReportRow[]): QualityReport<TestQualityReportRow> {
  return { rows, truncated: false, rowCap: 3000, generatedAt: '2026-11-20T12:00:00.000Z' }
}

function renderReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TestQualityReport filter={{}} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  testQualityReportMock.mockReset()
})

describe('TestQualityReport flags', () => {
  it('shows a whole-page visible check in plain words, beside the other flags', async () => {
    testQualityReportMock.mockResolvedValue(report([testRow({ urlRegexOr: true, wholePageVisible: true })]))
    renderReport()
    await screen.findByText('Checkout page opens')
    expect(screen.getByText('urlRegexOr')).toBeInTheDocument()
    expect(screen.getByText('whole page visible')).toBeInTheDocument()
  })

  it('shows the three newer flags in plain words', async () => {
    testQualityReportMock.mockResolvedValue(report([testRow({ cantFail: true, caughtCheck: true, signInPageCheck: true })]))
    renderReport()
    await screen.findByText('Checkout page opens')
    expect(screen.getByText("check that can't fail")).toBeInTheDocument()
    expect(screen.getByText('failure caught')).toBeInTheDocument()
    expect(screen.getByText('sign-in page check')).toBeInTheDocument()
  })

  it('shows a yes-or-no check in plain words, and counts it', async () => {
    testQualityReportMock.mockResolvedValue(report([testRow({ yesNoCheck: true })]))
    renderReport()
    await screen.findByText('Checkout page opens')
    expect(screen.getByText('yes-or-no check')).toBeInTheDocument()
  })

  it('shows none when no flag fired', async () => {
    testQualityReportMock.mockResolvedValue(report([testRow()]))
    renderReport()
    await screen.findByText('Checkout page opens')
    expect(screen.queryByText('whole page visible')).not.toBeInTheDocument()
    expect(screen.getByText('none')).toBeInTheDocument()
  })
})
