/**
 * RagInspectorPage — two-column layout.
 *
 * Covers the redesigned structure: the "Recent agent searches" /
 * "Query" panels, the inline recent-searches list, and that picking a
 * recent search fills the right-column form. The retriever query
 * itself is not re-exercised here.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { setNumber } from '@/__tests__/numberBox'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  getConfig: vi.fn(),
  sampleQueries: vi.fn(),
  query: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminRagAPI: {
      getConfig: api.getConfig,
      sampleQueries: api.sampleQueries,
      query: api.query,
    },
    // Sub-nav fetches model-verification on mount; stub a clean
    // response so the rag-inspector tests don't trip on a missing
    // network mock.
    adminModelVerificationAPI: {
      list: vi.fn().mockResolvedValue({ targets: [], anyNotWorking: false }),
      verify: vi.fn(),
      runAllNow: vi.fn(),
    },
  }
})

const { RagInspectorPage } = await import('../index')

const SAMPLE = {
  id: 's-1',
  createdAt: '2026-05-20T14:32:00Z',
  agentPhase: 'healer',
  variantId: 'v_abc123def456',
  queryText: 'locator getByRole row timed out — results render as cards',
  ragHitCount: 6,
  topkHitCount: 5,
}

beforeEach(() => {
  api.getConfig.mockReset().mockResolvedValue({ mode: 'dual', retriever: 'hybrid' })
  api.sampleQueries.mockReset().mockResolvedValue([SAMPLE])
  api.query.mockReset()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <RagInspectorPage />
    </MemoryRouter>,
  )
}

describe('RagInspectorPage — two-column layout', () => {
  it('renders the "Recent agent searches" and "Query" panels', () => {
    renderPage()
    expect(screen.getByText('Recent agent searches')).toBeInTheDocument()
    expect(screen.getByText('Query')).toBeInTheDocument()
    expect(screen.getByLabelText('Query text')).toBeInTheDocument()
    expect(screen.getByLabelText('Variant ID')).toBeInTheDocument()
    // The list stays hidden until "Load recent searches" is clicked.
    expect(screen.queryByText(SAMPLE.queryText)).toBeNull()
  })

  it('"Load recent searches" loads the list into the left column', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    expect(await screen.findByText(SAMPLE.queryText)).toBeInTheDocument()
    expect(api.sampleQueries).toHaveBeenCalled()
  })

  it('picking a recent search fills the right-column form', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    await user.click(await screen.findByText(SAMPLE.queryText))

    expect(screen.getByLabelText('Query text')).toHaveValue(SAMPLE.queryText)
    expect(screen.getByLabelText('Variant ID')).toHaveValue(SAMPLE.variantId)
    // Agent switched to the sample's phase ('healer'); 'generator' is no
    // longer the active segment.
    expect(screen.getByRole('radio', { name: 'healer' })).toBeChecked()
    // The choice keeps its visible label, which also names it.
    expect(screen.getByText('Agent')).toBeVisible()
    expect(screen.getByRole('radiogroup', { name: 'Agent' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'generator' })).not.toBeChecked()
  })

  it('editing the form clears the picked-sample highlight', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    // Capture the row button BEFORE applying it — once applied, the
    // sample's text also fills the query textarea, so a fresh
    // getByText(queryText) would match two nodes.
    const row = (await screen.findByText(SAMPLE.queryText)).closest('button')!
    await user.click(row)
    expect(row).toHaveAttribute('aria-pressed', 'true')
    // Hand-editing the query box means the form no longer matches the
    // sample — the highlight must drop.
    await user.type(screen.getByLabelText('Query text'), ' (edited)')
    expect(row).toHaveAttribute('aria-pressed', 'false')
  })

  // A fresh install has no searches yet, and the fetch can also fail.
  // Either way the list must load once per click and settle, not keep
  // re-fetching (which flashed the loading text on and off).
  it('loads an empty list once per click and shows the empty message', async () => {
    api.sampleQueries.mockReset().mockResolvedValue([])
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    expect(await screen.findByText(/no agent searches yet/i)).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 50))
    expect(api.sampleQueries).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: /reload recent searches/i }))
    expect(await screen.findByText(/no agent searches yet/i)).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 50))
    expect(api.sampleQueries).toHaveBeenCalledTimes(2)
  })

  it('says a failed load failed, and does not retry on its own', async () => {
    api.sampleQueries.mockReset().mockRejectedValue(new Error('offline'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't load recent searches/i)
    expect(screen.queryByText(/no agent searches yet/i)).toBeNull()
    await new Promise((r) => setTimeout(r, 50))
    expect(api.sampleQueries).toHaveBeenCalledTimes(1)

    // A reload that succeeds clears the failure message.
    api.sampleQueries.mockResolvedValue([SAMPLE])
    await user.click(screen.getByRole('button', { name: /reload recent searches/i }))
    expect(await screen.findByText(SAMPLE.queryText)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    warn.mockRestore()
  })

  it('an empty list scoped to a variant says so, not "no searches yet"', async () => {
    api.sampleQueries.mockReset().mockResolvedValue([])
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByLabelText('Variant ID'), 'v_other')
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    expect(await screen.findByText(/no recent agent searches for this variant/i)).toBeInTheDocument()
    expect(screen.queryByText(/no agent searches yet/i)).toBeNull()
  })

  it('never says "production" on the page', async () => {
    const user = userEvent.setup()
    const { container } = renderPage()
    await user.click(screen.getByRole('button', { name: /load recent searches/i }))
    await screen.findByText(SAMPLE.queryText)
    expect(container.textContent ?? '').not.toMatch(/production/i)
  })
})

describe('RagInspectorPage — hits per column', () => {
  it('refuses a fractional or out-of-range count, and Run waits until it is whole', async () => {
    renderPage()
    await userEvent.type(screen.getByLabelText('Variant ID'), 'v-1')
    await userEvent.type(screen.getByLabelText('Query text'), 'login fails')
    const hits = screen.getByRole('textbox', { name: 'Hits / column' })
    for (const bad of ['1.5', '51']) {
      setNumber(hits, bad)
      expect(hits).toHaveAccessibleDescription('Use a whole number from 1 to 50.')
      expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
    }
    setNumber(hits, '12')
    expect(hits).not.toHaveAccessibleDescription(/whole number/)
    expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
    expect(api.query).not.toHaveBeenCalled()
  })
})
