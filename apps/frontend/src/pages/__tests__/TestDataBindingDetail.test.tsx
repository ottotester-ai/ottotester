/**
 * TestDataBindingDetail — the per-test "How this test uses its data"
 * page.
 *
 * Pins the AC: the page renders the reuse choice + the orphaned-recovery
 * state, has NO field→column mapper and NO rows-per-run/order controls,
 * and the reuse choice calls its update API on selection.
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getByScript = vi.fn()
const getScriptFields = vi.fn()
const getSet = vi.fn()
const updateConsumption = vi.fn()
const createBinding = vi.fn()
const deleteBinding = vi.fn()

vi.mock('@/lib/api', () => ({
  testDataSetsAPI: { get: (...a: unknown[]) => getSet(...a) },
  dataBindingsAPI: {
    getByScript: (...a: unknown[]) => getByScript(...a),
    getScriptFields: (...a: unknown[]) => getScriptFields(...a),
    updateConsumption: (...a: unknown[]) => updateConsumption(...a),
    create: (...a: unknown[]) => createBinding(...a),
    delete: (...a: unknown[]) => deleteBinding(...a),
  },
}))
vi.mock('@/hooks/useWorkspacePath', () => ({
  useWorkspacePath: () => (p: string) => `/workspaces/w1${p.startsWith('/') ? p : `/${p}`}`,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => async () => true }))

const { default: TestDataBindingDetail } = await import('../TestDataBindingDetail.js')

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/workspaces/w1/test-data/set-1/bindings/s1']}>
      <Routes>
        <Route
          path="/workspaces/:wid/test-data/:setId/bindings/:scriptId"
          element={<TestDataBindingDetail />}
        />
      </Routes>
    </MemoryRouter>,
  )
}

const SET = { set: { _id: 'set-1', name: 'Customers', columns: [], rows: [] } }
const FIELDS = { fields: [], scriptName: 'Applicant can submit' }

beforeEach(() => {
  for (const m of [getByScript, getScriptFields, getSet, updateConsumption, createBinding, deleteBinding]) {
    m.mockReset()
  }
  getSet.mockResolvedValue(SET)
  getScriptFields.mockResolvedValue(FIELDS)
})

describe('TestDataBindingDetail — reuse-choice-only settings', () => {
  it('renders the reuse choice + run-option note, and NO mapper / rows / order controls', async () => {
    getByScript.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false, consumption: 'reusable' })
    renderPage()

    expect(await screen.findByText('How this test uses its data')).toBeTruthy()
    expect(screen.getByText('Use each row once')).toBeTruthy()
    expect(screen.getByText('Reuse rows freely')).toBeTruthy()
    expect(screen.getByText(/Test data → All rows/)).toBeTruthy()
    // The two choices are a proper radiogroup (a11y — Copilot review).
    expect(screen.getByRole('radiogroup')).toBeTruthy()
    // Deferred / removed surfaces must be absent.
    expect(screen.queryByText(/mapper/i)).toBeNull()
    expect(screen.queryByText(/Rows per run/i)).toBeNull()
    expect(screen.queryByText(/Start from row/i)).toBeNull()
    expect(screen.queryByText(/Sequential|Random/)).toBeNull()
  })

  it('saves the reuse choice on selection (calls updateConsumption)', async () => {
    getByScript.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false, consumption: 'reusable' })
    updateConsumption.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false, consumption: 'single-use' })
    renderPage()

    fireEvent.click(await screen.findByText('Use each row once'))
    await waitFor(() => expect(updateConsumption).toHaveBeenCalledWith('b1', 'single-use'))
  })

  it('keeps keyboard focus on the choice while it saves, and ignores a second pick until then', async () => {
    getByScript.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false, consumption: 'reusable' })
    let finish: (v: unknown) => void = () => {}
    updateConsumption.mockReturnValue(new Promise((r) => { finish = r }))
    renderPage()

    const reuse = await screen.findByRole('radio', { name: /Reuse rows freely/ })
    reuse.focus()
    fireEvent.keyDown(reuse, { key: 'ArrowLeft' })
    await waitFor(() => expect(updateConsumption).toHaveBeenCalledWith('b1', 'single-use'))
    const once = screen.getByRole('radio', { name: /Use each row once/ })
    // Still saving: the choice keeps focus and isn't disabled.
    expect(once).toHaveFocus()
    expect(once).not.toBeDisabled()
    fireEvent.keyDown(once, { key: 'ArrowRight' })
    expect(updateConsumption).toHaveBeenCalledTimes(1)
    finish({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false, consumption: 'single-use' })
  })

  it('connects each field to the column its plan names, or to one of its own name in a Set without it', async () => {
    const columns = ['Full name', 'applicant_name', 'Email Address', 'id'].map((name) => ({ name, type: 'text', system: name === 'id' }))
    getSet.mockResolvedValue({ set: { ...SET.set, columns } })
    getScriptFields.mockResolvedValue({ scriptName: 'x', fields: [
      { name: 'applicantName', column: 'Full name', kind: 'input' },
      { name: 'emailAddress', column: 'Work email', kind: 'input' },
      { name: 'id', kind: 'input' },
      { name: 'city', column: 'Town', kind: 'input' },
    ] })
    getByScript.mockResolvedValue(null)
    createBinding.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false, consumption: 'single-use' })
    renderPage()

    fireEvent.click(await screen.findByText('Use each row once'))
    await waitFor(() => expect(createBinding).toHaveBeenCalledWith({
      scriptId: 's1',
      setId: 'set-1',
      fieldMappings: { applicantName: 'Full name', emailAddress: 'Email Address' },
      consumption: 'single-use',
    }))
  })

  it('orphaned state: shows recovery only — no misleading "Reads from" / reuse choice', async () => {
    getByScript.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: null, wasOrphaned: true, consumption: 'reusable' })
    renderPage()

    expect(await screen.findByText(/was removed/i)).toBeTruthy()
    expect(screen.getByText(/choose a Set/i)).toBeTruthy()
    // The reuse choice + "Reads from" / "Stop using" are hidden when the
    // Set is gone — they'd be misleading.
    expect(screen.queryByText('Use each row once')).toBeNull()
    expect(screen.queryByText(/Reads from/i)).toBeNull()
    expect(screen.queryByText(/Stop using this Set/i)).toBeNull()
  })
})

describe('TestDataBindingDetail — its links', () => {
  it('makes the "Tests" breadcrumb a link to the Tests page', async () => {
    getByScript.mockResolvedValue({ binding: { setId: 'set-1', scriptId: 's1', consumption: 'reusable', fieldMappings: {} } })
    renderPage()
    expect(await screen.findByRole('link', { name: 'Tests' })).toHaveAttribute('href', '/workspaces/w1/tests')
  })

  it('makes Back a link to the Set when the settings do not load', async () => {
    getSet.mockRejectedValue(new Error('gone'))
    getByScript.mockRejectedValue(new Error('gone'))
    renderPage()
    expect(await screen.findByRole('link', { name: /Back/ })).toHaveAttribute('href', '/workspaces/w1/test-data/set-1')
  })
})
