/**
 * RunReport — wraps the Playwright HTML report in an iframe under the
 * workspace chrome. Tests cover:
 *   - iframe renders with the correct src derived from the route param
 *   - iframe is sandboxed without `allow-popups` so the report cannot
 *     escape into a standalone tab via target="_blank" / window.open
 *   - the wrapper exposes no user-initiated escape hatch (no "Open in
 *     new tab" button) — by design, the report should never appear
 *     standalone
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { default: RunReport } = await import('../RunReport.js')

function renderAt(path: string) {
  // RunReport now reads the run + suite via TanStack-cached hooks to
  // render the header above the iframe; tests need a fresh
  // QueryClientProvider per render so cached state doesn't leak
  // across cases.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/workspaces/:workspaceId/runs/:runId/report"
            element={<RunReport />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('RunReport', () => {
  it('renders the iframe pointing at the report URL for the runId param', () => {
    renderAt('/workspaces/ws-1/runs/run-abc/report')
    const iframe = screen.getByTitle('Playwright HTML report') as HTMLIFrameElement
    expect(iframe).toBeInTheDocument()
    expect(iframe.src).toContain('/api/runs/run-abc/report/index.html')
  })

  it('sandboxes the iframe without allow-popups so the report cannot pop out', () => {
    renderAt('/workspaces/ws-1/runs/run-abc/report')
    const iframe = screen.getByTitle('Playwright HTML report') as HTMLIFrameElement
    const sandbox = iframe.getAttribute('sandbox') ?? ''
    expect(sandbox).toContain('allow-scripts')
    expect(sandbox).toContain('allow-same-origin')
    expect(sandbox).not.toContain('allow-popups')
    expect(sandbox).not.toContain('allow-top-navigation')
  })

  it('exposes no "Open in new tab" affordance', () => {
    renderAt('/workspaces/ws-1/runs/run-abc/report')
    expect(
      screen.queryByRole('button', { name: /open in new tab/i }),
    ).not.toBeInTheDocument()
  })
})
