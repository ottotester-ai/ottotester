/**
 * The run page's notice for a run that didn't finish: it shows the reason
 * saved on the run (`errorReason`), read from the server each time the
 * page loads. The case that matters here is the connection limit
 * (`TEST_CONNECTIONS_PER_SECOND`): a run over it fails with a fixed
 * reason even when its tests passed, and the page says so after a reload.
 * A run with no saved reason, such as one whose test met an ordinary
 * refused connection, shows no notice.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const saved = vi.hoisted(() => ({ run: null as Record<string, unknown> | null }))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    testRunsAPI: { ...(actual.testRunsAPI as object), getById: vi.fn(async () => saved.run) },
  }
})
const idle = { data: undefined, isLoading: false, isError: false }
vi.mock('../hooks/useTrends', async (importOriginal) => ({ ...(await importOriginal<object>()), useTrends: () => idle }))
vi.mock('../hooks/useRegressionDelta', async (importOriginal) => ({ ...(await importOriginal<object>()), useRegressionDelta: () => idle }))
vi.mock('../hooks/useFailureSummary', async (importOriginal) => ({ ...(await importOriginal<object>()), useFailureSummary: () => idle }))
vi.mock('../hooks/useTestSuite', async (importOriginal) => ({ ...(await importOriginal<object>()), useTestSuite: () => idle }))
vi.mock('../hooks/useDetailedRun', async (importOriginal) => ({ ...(await importOriginal<object>()), useDetailedRun: () => idle }))
vi.mock('../hooks/useRunIssues', async (importOriginal) => ({ ...(await importOriginal<object>()), useRunIssues: () => idle }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/hooks/useWorkspacePath', () => ({ useWorkspacePath: () => (p: string) => p }))
vi.mock('@/components/DownloadPdfButton', () => ({ DownloadPdfButton: () => null }))
vi.mock('@/components/EmailPdfButton', () => ({ EmailPdfButton: () => null }))

const { default: RunDetail } = await import('../RunDetail')

const LIMIT = "This run's test code opened new connections faster than this server allows (TEST_CONNECTIONS_PER_SECOND), so the run failed. The test results below are kept as they ran."

/** A fresh page load: a new cache, so the run is read from the server. */
function load() {
  cleanup()
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/w/ws-1/variants/v-1/runs/run-1']}>
        <Routes>
          <Route path="/w/:workspaceId/variants/:variantId/runs/:runId" element={<RunDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const run = (over: Record<string, unknown>) => ({ _id: 'run-1', status: 'failed', results: [], ...over })

describe("the run page's notice for a run that didn't finish", () => {
  beforeEach(() => { saved.run = null })

  it('shows the connection limit reason saved on the run, after a reload', async () => {
    saved.run = run({ errorReason: LIMIT, summary: { total: 1, passed: 1, failed: 0, skipped: 0 } })
    load()
    expect(await screen.findByText(LIMIT)).toBeTruthy()
    load()
    expect(await screen.findByText(LIMIT)).toBeTruthy()
    expect(screen.getByText("This run didn't finish.")).toBeTruthy()
  })

  it('shows nothing for a run with no saved reason, such as one whose test met an ordinary refused connection', async () => {
    saved.run = run({ summary: { total: 1, passed: 0, failed: 1, skipped: 0 } })
    load()
    // Wait for the saved run to arrive before looking for the notice.
    await vi.waitFor(async () => {
      const { testRunsAPI } = await import('@/lib/api')
      expect(testRunsAPI.getById).toHaveBeenCalled()
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText("This run didn't finish.")).toBeNull()
    expect(screen.queryByText(/faster than this server allows/)).toBeNull()
  })
})
