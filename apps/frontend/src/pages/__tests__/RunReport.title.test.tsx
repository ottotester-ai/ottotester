/**
 * The detailed results page's title. It names a run by the rule
 * the Runs list and the run page use (`runTitle`), from the run
 * document's recorded kind. Before, the run document carried no kind, so
 * every run that wasn't a suite run read "replay run" here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

const hooks = vi.hoisted(() => ({
  run: { data: null as unknown, isLoading: false },
  suite: { data: null as unknown, isLoading: false },
}))
vi.mock('../dashboard/hooks/useTestRun', () => ({ useTestRun: () => hooks.run }))
vi.mock('../dashboard/hooks/useTestSuite', () => ({ useTestSuite: () => hooks.suite }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/components/DownloadPdfButton', () => ({ DownloadPdfButton: () => null }))
vi.mock('@/components/EmailPdfButton', () => ({ EmailPdfButton: () => null }))

const { default: RunReport } = await import('../RunReport.js')

const run = (over: Record<string, unknown> = {}) => ({
  _id: 'run-1', status: 'completed', createdAt: '2026-11-11T12:00:00.000Z', ...over,
})

function title() {
  render(
    <MemoryRouter initialEntries={['/workspaces/ws-1/runs/run-1/report']}>
      <Routes>
        <Route path="/workspaces/:workspaceId/runs/:runId/report" element={<RunReport />} />
      </Routes>
    </MemoryRouter>,
  )
  return screen.getByRole('heading', { level: 1 }).textContent
}

beforeEach(() => {
  hooks.run = { data: null, isLoading: false }
  hooks.suite = { data: null, isLoading: false }
})

describe('the detailed results page title', () => {
  it('reads "Generation" for a run that planned or wrote tests', () => {
    hooks.run = { data: run({ runType: 'discovery' }), isLoading: false }
    expect(title()).toBe('Generation')
  })

  it('reads "Replay" for a run that replayed tests', () => {
    hooks.run = { data: run({ runType: 'replay' }), isLoading: false }
    expect(title()).toBe('Replay')
  })

  it('is the suite\'s name on a suite run', () => {
    hooks.run = { data: run({ runType: 'replay', testSuiteId: 's-1' }), isLoading: false }
    hooks.suite = { data: { name: 'Checkout' }, isLoading: false }
    expect(title()).toBe('Checkout')
  })

  it('reads "Test Suite Run" when the suite is gone', () => {
    hooks.run = { data: run({ runType: 'replay', testSuiteId: 's-1' }), isLoading: false }
    expect(title()).toBe('Test Suite Run')
  })

  it('keeps "Loading suite…" while the suite loads', () => {
    hooks.run = { data: run({ runType: 'replay', testSuiteId: 's-1' }), isLoading: false }
    hooks.suite = { data: undefined, isLoading: true }
    expect(title()).toBe('Loading suite…')
  })

  it('reads "Test Run" for a run from before kinds were recorded', () => {
    hooks.run = { data: run(), isLoading: false }
    expect(title()).toBe('Test Run')
  })
})
