/**
 * One run starting at a time across the Tests page.
 *
 * The toolbar, a test and a suite each start runs. Inside the page they
 * share the page's `StartRun`, so while one request is in flight every
 * start button reads `starting` and a second press starts nothing. With an
 * instance each, Run Tests stayed enabled while Run this Test's request was
 * still going, and a second press raced the first (Copilot review).
 */
import { act, render, screen } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({ triggerRun: vi.fn() }))
vi.mock('@/lib/api', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@/lib/api')),
  triggerRun: api.triggerRun,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useWorkspacePath', () => ({ useWorkspacePath: () => (p: string) => `/workspaces/ws-1${p}` }))

const { SharedStartRun, useStartRun } = await import('../useStartRun')

/** A start button, as the toolbar, a test or a suite has one. */
function Starter({ name, templateId }: { name: string; templateId: string }) {
  const startRun = useStartRun()
  return (
    <button type="button" disabled={startRun.starting} onClick={() => { void startRun.start(templateId, 'Running…') }}>
      {name}
    </button>
  )
}

/** The page: its own instance, shared with what is inside it. */
function Page() {
  const startRun = useStartRun()
  return (
    <SharedStartRun.Provider value={startRun}>
      <Starter name="Run Tests" templateId="tpl-rep" />
      <Starter name="Run this Test" templateId="tpl-rep-one" />
    </SharedStartRun.Provider>
  )
}

let release: (v: { runId: string }) => void = () => {}
beforeEach(() => {
  api.triggerRun.mockReset().mockImplementation(() => new Promise(resolve => { release = resolve }))
})

describe('starting a run on the Tests page', () => {
  it('grays out every start button while one request is in flight, and starts only one run', async () => {
    render(<MemoryRouter><Page /></MemoryRouter>)

    act(() => { screen.getByRole('button', { name: 'Run this Test' }).click() })
    expect(screen.getByRole('button', { name: 'Run Tests' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Run this Test' })).toBeDisabled()

    await act(async () => { release({ runId: 'run-1' }) })
    expect(screen.getByRole('button', { name: 'Run Tests' })).toBeEnabled()
    expect(api.triggerRun).toHaveBeenCalledTimes(1)
  })

  it('starts one run when two buttons are pressed before the flag is applied', async () => {
    render(<MemoryRouter><Page /></MemoryRouter>)

    act(() => {
      screen.getByRole('button', { name: 'Run this Test' }).click()
      screen.getByRole('button', { name: 'Run Tests' }).click()
    })
    expect(api.triggerRun).toHaveBeenCalledTimes(1)
    expect(api.triggerRun).toHaveBeenCalledWith('tpl-rep-one', {})

    await act(async () => { release({ runId: 'run-1' }) })
  })

  it('gives a caller outside the page its own', async () => {
    render(<MemoryRouter><Starter name="Run Suite" templateId="tpl-rep" /></MemoryRouter>)
    act(() => { screen.getByRole('button', { name: 'Run Suite' }).click() })
    expect(screen.getByRole('button', { name: 'Run Suite' })).toBeDisabled()
    await act(async () => { release({ runId: 'run-1' }) })
  })
})
