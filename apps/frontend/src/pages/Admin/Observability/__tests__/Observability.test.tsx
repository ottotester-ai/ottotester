/**
 * Global Admin → Observability: the status line in each state, the
 * "Send traces to" choice, one card per tool drawn from the server's
 * settings view, and the recent runs.
 * Tool names, fields and settings all come from the server payload, as
 * they do in the app; the page names none itself.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type {
  ObservabilityPayload,
  TracedRunRow,
  TracingFieldView,
  TracingSaveInput,
  TracingSaveReply,
  TracingSettingsView,
  TracingToolView,
} from '@/lib/api'

vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

// Plain functions each test replaces, not `vi.fn()`: a mock function
// whose call rejects fails the test with that error even when the page
// handles it, so the failure cases could not be written with one.
const api = vi.hoisted(() => ({
  get: (async () => { throw new Error('no answer set for this test') }) as () => Promise<ObservabilityPayload>,
  saveTracing: (async () => { throw new Error('no answer set') }) as (input: TracingSaveInput) => Promise<TracingSaveReply>,
  testConnection: (async () => { throw new Error('no answer set') }) as (id: string, values: Record<string, string | null>) => Promise<{ ok: boolean; message: string }>,
  sendTestTrace: (async () => { throw new Error('no answer set') }) as (id: string, values: Record<string, string | null>) => Promise<{ ok: boolean; message: string }>,
  calls: [] as unknown[][],
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  runTypeDisplayLabel: (await importOriginal<typeof import('@/lib/api')>()).runTypeDisplayLabel,
  adminObservabilityAPI: {
    get: () => api.get(),
    saveTracing: (input: TracingSaveInput) => { api.calls.push(['save', input]); return api.saveTracing(input) },
    testConnection: (id: string, values: Record<string, string | null>) => { api.calls.push(['test', id, values]); return api.testConnection(id, values) },
    sendTestTrace: (id: string, values: Record<string, string | null>) => { api.calls.push(['trace', id, values]); return api.sendTestTrace(id, values) },
  },
}))

/** The server answers this test's load with `p`. */
function answerWith(p: ObservabilityPayload): void {
  api.get = async () => p
}

const { ObservabilityPage } = await import('..')

function field(over: Partial<TracingFieldView> & Pick<TracingFieldView, 'name' | 'label'>): TracingFieldView {
  return { help: `Help for ${over.label}.`, required: false, secret: false, url: false, headers: false, source: 'unset', ...over }
}

const PHOENIX: TracingToolView = {
  id: 'phoenix',
  label: 'Phoenix',
  inUse: false,
  fields: [
    field({ name: 'PHOENIX_ENDPOINT', label: 'Phoenix address', required: true, url: true, source: 'file', value: 'http://phoenix:6006', fileValue: 'http://phoenix:6006' }),
    field({ name: 'PHOENIX_API_KEY', label: 'API key', secret: true }),
    field({ name: 'PHOENIX_HEADERS', label: 'Headers', secret: true, headers: true }),
  ],
}

const LANGFUSE: TracingToolView = {
  id: 'langfuse',
  label: 'Langfuse',
  inUse: true,
  fields: [
    field({ name: 'LANGFUSE_BASE_URL', label: 'Langfuse address', required: true, url: true, source: 'saved', value: 'https://cloud.langfuse.com', saved: 'https://cloud.langfuse.com' }),
    field({ name: 'LANGFUSE_SECRET_KEY', label: 'Secret key', required: true, secret: true, source: 'saved' }),
  ],
}

function settings(over: Partial<TracingSettingsView> = {}): TracingSettingsView {
  return { choice: { value: 'langfuse', source: 'saved', fileValue: 'phoenix' }, tools: [PHOENIX, LANGFUSE], ...over }
}

const SETTING = { setting: 'TRACING_TOOL', choices: ['phoenix', 'langfuse', 'off'] }

function run(over: Partial<TracedRunRow>): TracedRunRow {
  return {
    runId: '69161f0a3c2e8b5d4a7f0c19',
    completedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    runType: 'discovery',
    testsPassed: 7,
    testsFailed: 0,
    testsSkipped: 0,
    hasTrace: true,
    traceLink: { label: 'Langfuse', url: 'http://localhost:3300/project/p/traces/t1' },
    ...over,
  }
}

function payload(over: Partial<ObservabilityPayload> = {}): ObservabilityPayload {
  return {
    tracing: { state: 'on', tool: { id: 'langfuse', label: 'Langfuse' } },
    ...SETTING,
    settings: settings(),
    runs: [],
    ...over,
  }
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ObservabilityPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** The status line, the first `status` region on the page. */
async function statusLine() {
  return (await screen.findAllByRole('status'))[0]
}

beforeEach(() => {
  api.get = async () => { throw new Error('no answer set for this test') }
  api.calls.length = 0
})

describe('the status line', () => {
  it('says the settings file chose the tool, and that it can be changed here', async () => {
    answerWith(payload({ settings: settings({ choice: { value: 'langfuse', source: 'file', fileValue: 'langfuse' } }) }))
    renderPage()
    const status = await statusLine()
    expect(status).toHaveTextContent('Traces go to Langfuse.')
    expect(status).toHaveTextContent("Set by TRACING_TOOL in the server's settings file. Choose below to change it.")
  })

  it('says a saved choice wins over a different settings file', async () => {
    answerWith(payload())
    renderPage()
    expect(await statusLine()).toHaveTextContent(
      "Chosen on this page. The server's settings file says phoenix, which is not used while a choice is saved here.",
    )
  })

  it('says when the saved choice and the settings file agree', async () => {
    answerWith(payload({ settings: settings({ choice: { value: 'langfuse', source: 'saved', fileValue: 'langfuse' } }) }))
    renderPage()
    expect(await statusLine()).toHaveTextContent("Chosen on this page. The server's settings file says the same.")
  })

  it('says tracing is off by choice', async () => {
    answerWith(payload({ tracing: { state: 'off' }, settings: settings({ choice: { value: 'off', source: 'saved' } }) }))
    renderPage()
    const status = await statusLine()
    expect(status).toHaveTextContent('Tracing is off, so no traces are sent.')
    expect(status).toHaveTextContent('Chosen on this page.')
  })

  it('says no tool is set up anywhere', async () => {
    answerWith(payload({ tracing: { state: 'off' }, settings: settings({ choice: { value: 'off', source: 'unset' } }) }))
    renderPage()
    const status = await statusLine()
    expect(status).toHaveTextContent('No tracing tool is set up, so no traces are sent.')
    expect(status).toHaveTextContent('Choose one below, with its settings.')
  })

  it('names the settings a named tool is missing, and where to fill them in', async () => {
    answerWith(payload({
      tracing: { state: 'missing', tool: { id: 'langfuse', label: 'Langfuse' }, missing: ['LANGFUSE_SECRET_KEY'] },
    }))
    renderPage()
    const status = await statusLine()
    expect(status).toHaveTextContent('Traces are set to go to Langfuse, but none are sent: LANGFUSE_SECRET_KEY is missing.')
    expect(status).toHaveTextContent('Fill it in on the Langfuse card, or choose another tool.')
  })

  it('says a value names no tool', async () => {
    answerWith(payload({ tracing: { state: 'unknown', value: 'jaeger', setting: 'TRACING_TOOL' } }))
    renderPage()
    const status = await statusLine()
    expect(status).toHaveTextContent('TRACING_TOOL is "jaeger", which names no tracing tool, so no traces are sent.')
    expect(status).toHaveTextContent("Choose a tool below, or fix it in the server's settings file.")
  })
})

describe('Send traces to', () => {
  it('offers Off and each tool the server lists, with where the choice comes from', async () => {
    answerWith(payload())
    renderPage()
    const card = await screen.findByRole('radiogroup', { name: 'Send traces to' })
    const radios = within(card).getAllByRole('radio')
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(['off', 'phoenix', 'langfuse'])
    expect(within(card).getByRole('radio', { name: /Langfuse/ })).toBeChecked()
    expect(screen.getByText('Uses the Phoenix settings below.')).toBeInTheDocument()
    const section = screen.getByRole('region', { name: 'Send traces to' })
    expect(within(section).getByText('Saved here')).toBeInTheDocument()
    expect(within(section).getByText('TRACING_TOOL=phoenix')).toBeInTheDocument()
  })

  it('saves the picked tool, and clears the choice with "Use the settings file"', async () => {
    answerWith(payload())
    api.saveTracing = async () => ({ tracing: { state: 'on', tool: { id: 'phoenix', label: 'Phoenix' } }, settings: settings(), message: 'Saved. New traces go to Phoenix now.' })
    renderPage()
    const section = await screen.findByRole('region', { name: 'Send traces to' })
    fireEvent.click(within(section).getByRole('radio', { name: /Phoenix/ }))
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    expect(await within(section).findByText('Saved. New traces go to Phoenix now.')).toBeInTheDocument()
    expect(api.calls[0]).toEqual(['save', { tool: 'phoenix' }])
    fireEvent.click(within(section).getByRole('button', { name: 'Use the settings file' }))
    await waitFor(() => expect(api.calls[1]).toEqual(['save', { tool: null }]))
  })

  it('shows the server\'s refusal', async () => {
    answerWith(payload())
    api.saveTracing = async () => { throw new Error('Langfuse needs a Secret key before traces can go there. Nothing was saved.') }
    renderPage()
    const section = await screen.findByRole('region', { name: 'Send traces to' })
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    expect(await within(section).findByText('Langfuse needs a Secret key before traces can go there. Nothing was saved.')).toBeInTheDocument()
  })
})

describe('the tool cards', () => {
  it('draws one card per tool from the server, with its fields, and says which one traces go to', async () => {
    const third: TracingToolView = { id: 'other', label: 'Other tool', inUse: false, fields: [field({ name: 'OTHER_URL', label: 'Other address', required: true, url: true })] }
    answerWith(payload({ settings: settings({ tools: [PHOENIX, LANGFUSE, third] }) }))
    renderPage()
    const phoenix = await screen.findByRole('region', { name: 'Phoenix' })
    const langfuse = screen.getByRole('region', { name: 'Langfuse' })
    expect(screen.getByRole('region', { name: 'Other tool' })).toBeInTheDocument()
    // Soft statuses: green for the tool in use, gray for the others.
    expect(within(langfuse).getByText('● Traces go here')).toHaveClass('rounded-full', 'bg-green-100')
    expect(within(phoenix).getByText('Not in use')).toHaveClass('rounded-full', 'bg-muted')
    expect(within(phoenix).getByText("Traces don't go to Phoenix now. Its settings are kept for when you choose it above.")).toBeInTheDocument()
    // The field's input holds the saved value; a file value is only the hint.
    expect(within(phoenix).getByLabelText('Phoenix address')).toHaveValue('')
    expect(within(phoenix).getByLabelText('Phoenix address')).toHaveAttribute('placeholder', 'http://phoenix:6006')
    expect(within(phoenix).getByText('From the settings file')).toBeInTheDocument()
    expect(within(phoenix).getByText('Help for Phoenix address.')).toBeInTheDocument()
    expect(within(langfuse).getByLabelText(/Langfuse address/)).toHaveValue('https://cloud.langfuse.com')
  })

  it('shows a saved secret only as set, and replaces it on save', async () => {
    answerWith(payload())
    api.saveTracing = async () => ({ tracing: payload().tracing, settings: settings(), message: 'Saved. New traces go to Langfuse now.' })
    renderPage()
    const langfuse = await screen.findByRole('region', { name: 'Langfuse' })
    expect(within(langfuse).getByText('A secret key is saved')).toBeInTheDocument()
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Replace' }))
    fireEvent.change(within(langfuse).getByPlaceholderText('Paste the new secret key'), { target: { value: 'sk-lf-new' } })
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.calls[0]).toEqual(['save', { tools: { langfuse: { LANGFUSE_SECRET_KEY: 'sk-lf-new' } } }]))
    expect(await within(langfuse).findByText('Saved. New traces go to Langfuse now.')).toBeInTheDocument()
  })

  it('puts a replaced secret back to "saved" after the save, and does not send it again', async () => {
    answerWith(payload())
    api.saveTracing = async () => ({ tracing: payload().tracing, settings: settings(), message: 'Saved. New traces go to Langfuse now.' })
    renderPage()
    const langfuse = await screen.findByRole('region', { name: 'Langfuse' })
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Replace' }))
    fireEvent.change(within(langfuse).getByPlaceholderText('Paste the new secret key'), { target: { value: 'sk-lf-new' } })
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Save' }))
    expect(await within(langfuse).findByText('A secret key is saved')).toBeInTheDocument()
    expect(within(langfuse).queryByPlaceholderText('Paste the new secret key')).not.toBeInTheDocument()
    expect(within(langfuse).queryByDisplayValue('sk-lf-new')).not.toBeInTheDocument()
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.calls[1]).toEqual(['save', { tools: { langfuse: {} } }]))
  })

  it('keeps another card\'s unsaved edits when one card saves', async () => {
    answerWith(payload())
    api.saveTracing = async () => ({ tracing: payload().tracing, settings: settings(), message: 'Saved.' })
    renderPage()
    const phoenix = await screen.findByRole('region', { name: 'Phoenix' })
    const langfuse = screen.getByRole('region', { name: 'Langfuse' })
    fireEvent.change(within(phoenix).getByLabelText('Phoenix address'), { target: { value: 'http://typing.local' } })
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Save' }))
    expect(await within(langfuse).findByText('Saved.')).toBeInTheDocument()
    expect(within(phoenix).getByLabelText('Phoenix address')).toHaveValue('http://typing.local')
  })

  it('sends a removed secret as cleared, and leaves unchanged fields out', async () => {
    answerWith(payload())
    api.saveTracing = async () => ({ tracing: payload().tracing, settings: settings(), message: 'Saved.' })
    renderPage()
    const langfuse = await screen.findByRole('region', { name: 'Langfuse' })
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Remove' }))
    expect(within(langfuse).getByText('Removed when you save. The settings file applies after that.')).toBeInTheDocument()
    fireEvent.click(within(langfuse).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.calls[0]).toEqual(['save', { tools: { langfuse: { LANGFUSE_SECRET_KEY: null } } }]))
  })

  it('tests the card as it stands, and shows the answer', async () => {
    answerWith(payload())
    api.testConnection = async () => ({ ok: false, message: "Couldn't reach Phoenix at http://phoenix.local:6006. Check the address, and that Phoenix is running." })
    api.sendTestTrace = async () => ({ ok: true, message: 'Sent "OttoTester test trace". Open Phoenix and look in the "default" project.' })
    renderPage()
    const phoenix = await screen.findByRole('region', { name: 'Phoenix' })
    fireEvent.change(within(phoenix).getByLabelText('Phoenix address'), { target: { value: 'http://phoenix.local:6006' } })
    fireEvent.click(within(phoenix).getByRole('button', { name: 'Test connection' }))
    expect(await within(phoenix).findByText(/Couldn't reach Phoenix at http:\/\/phoenix\.local:6006/)).toBeInTheDocument()
    expect(api.calls[0]).toEqual(['test', 'phoenix', { PHOENIX_ENDPOINT: 'http://phoenix.local:6006' }])
    fireEvent.click(within(phoenix).getByRole('button', { name: 'Send test trace' }))
    expect(await within(phoenix).findByText(/Sent "OttoTester test trace"/)).toBeInTheDocument()
    expect(api.calls[1]).toEqual(['trace', 'phoenix', { PHOENIX_ENDPOINT: 'http://phoenix.local:6006' }])
  })

  it('takes headers in a text box, as a secret', async () => {
    answerWith(payload())
    renderPage()
    const phoenix = await screen.findByRole('region', { name: 'Phoenix' })
    const headers = within(phoenix).getByLabelText(/Headers/)
    expect(headers.tagName).toBe('TEXTAREA')
    expect(headers).toHaveAttribute('placeholder', '{"X-Team": "qa"}')
    expect(within(phoenix).getByPlaceholderText('Paste a key')).toHaveAttribute('type', 'password')
  })
})

describe('recent runs', () => {
  it('shows each run with the picker\'s columns and its trace link', async () => {
    answerWith(payload({
      runs: [
        run({}),
        run({ runId: '69160e2b0000000000000000', runType: 'replay', testsPassed: 5, testsFailed: 2,
          traceLink: { label: 'Phoenix', url: 'http://localhost:6006/projects/UHJvamVjdDoy/traces/t2' } }),
        run({ runId: '6915c8a00000000000000000', hasTrace: false, traceLink: null }),
        run({ runId: '6915aaaa0000000000000000', hasTrace: true, traceLink: null }),
      ],
    }))
    renderPage()
    expect(await screen.findByText('Recent runs')).toBeInTheDocument()
    expect(screen.getByText('The 4 newest runs. Open one to see each step the agents took.')).toBeInTheDocument()
    for (const header of ['Run', 'Type', 'Tests', 'Finished', 'Trace']) {
      expect(screen.getByRole('columnheader', { name: header })).toBeInTheDocument()
    }
    const rows = screen.getAllByRole('row').slice(1)
    expect(within(rows[0]).getByText('69161f0a')).toBeInTheDocument()
    expect(within(rows[0]).getByText('Generation')).toBeInTheDocument()
    expect(within(rows[0]).getByText('✓ 7/7')).toBeInTheDocument()
    expect(within(rows[0]).getByText('4m ago')).toBeInTheDocument()
    const lf = within(rows[0]).getByRole('link', { name: /Open in Langfuse/ })
    expect(lf).toHaveAttribute('href', 'http://localhost:3300/project/p/traces/t1')
    expect(lf).toHaveAttribute('target', '_blank')
    // A run keeps the tool that got its trace.
    expect(within(rows[1]).getByRole('link', { name: /Open in Phoenix/ })).toHaveAttribute(
      'href', 'http://localhost:6006/projects/UHJvamVjdDoy/traces/t2',
    )
    expect(within(rows[1]).getByText('✕ 5/7')).toBeInTheDocument()
    expect(within(rows[2]).getByText('No trace saved')).toBeInTheDocument()
    expect(within(rows[3]).getByText('—')).toBeInTheDocument()
  })

  it('narrows the list by run id', async () => {
    answerWith(payload({ runs: [run({}), run({ runId: '6915c8a00000000000000000' })] }))
    renderPage()
    fireEvent.change(await screen.findByPlaceholderText('Search recent runs…'), { target: { value: '6915c' } })
    expect(screen.getAllByRole('row')).toHaveLength(2)
    expect(screen.getByText('6915c8a0')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('Search recent runs…'), { target: { value: 'zzz' } })
    expect(screen.getByText('No recent run matches that id.')).toBeInTheDocument()
  })

  it('says there are no runs yet', async () => {
    answerWith(payload())
    renderPage()
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument()
  })

  it('shows the server\'s words when the page cannot load', async () => {
    api.get = async () => {
      throw new Error('Could not load the Observability page. Try again in a moment.')
    }
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the Observability page. Try again in a moment.')
  })
})
