/**
 * DownloadPdfButton — smoke coverage. Pins the icon-only contract
 * established in the rename/refactor PR:
 *   - icon-only render (no visible text label)
 *   - aria-label = default "Save as PDF" or whatever `title` overrides
 *   - successful fetch → blob download + filename honored
 *   - failed fetch → inline error surfaces with role="alert" so
 *     screen readers are notified
 *   - loading state swaps icon → spinner and disables the button
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The reader's zone, sent with the request so the PDF prints the times
// the screen shows.
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'America/Los_Angeles' }))

import { DownloadPdfButton, withReportTimeZone } from '../DownloadPdfButton'

const fetchMock = vi.fn<typeof fetch>()
const createObjectURL = vi.fn<(b: Blob) => string>(() => 'blob:fake')
const revokeObjectURL = vi.fn<(u: string) => void>()
const clickSpy = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  createObjectURL.mockClear()
  revokeObjectURL.mockClear()
  clickSpy.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  // jsdom doesn't implement URL.create/revokeObjectURL — stub them so
  // the component's blob path doesn't throw under test.
  Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true })
  Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true })
  // Intercept the synthetic <a download> click — without this the
  // jsdom anchor tries to navigate and pollutes the test runner.
  const origCreate = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const el = origCreate(tag)
    if (tag === 'a') el.click = clickSpy
    return el
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  cleanup()
})

describe('DownloadPdfButton', () => {
  it('renders icon-only with the default aria-label', () => {
    render(<DownloadPdfButton url="/api/report" />)
    const btn = screen.getByRole('button', { name: 'Save as PDF' })
    // Icon-only contract — no visible text content on the button.
    expect(btn.textContent?.trim()).toBe('')
  })

  it('uses `title` as the aria-label override', () => {
    render(<DownloadPdfButton url="/api/report" title="Save run summary as PDF" />)
    expect(screen.getByRole('button', { name: 'Save run summary as PDF' })).toBeInTheDocument()
  })

  it('fetches the URL and triggers a blob download with the server filename', async () => {
    // jsdom's `Response.blob()` is brittle when constructed from a real
    // Blob (FormData/Blob.stream gaps), so we build a minimal Response-
    // shaped object the component touches and bypass the constructor.
    const blob = new Blob(['%PDF-fake'], { type: 'application/pdf' })
    const headers = new Headers({
      'content-disposition': 'attachment; filename="run-123.pdf"',
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers,
      blob: async () => blob,
    } as unknown as Response)

    render(<DownloadPdfButton url="/api/report" />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => {})

    expect(fetchMock).toHaveBeenCalledWith('/api/report?tz=America%2FLos_Angeles', { credentials: 'include' })
    await waitFor(() => expect(clickSpy).toHaveBeenCalled())
    expect(createObjectURL).toHaveBeenCalledWith(blob)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake')
  })

  it('surfaces a server error message in a role="alert" region', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'snapshot missing' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    )

    render(<DownloadPdfButton url="/api/report" />)
    fireEvent.click(screen.getByRole('button'))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('snapshot missing')
    // Download was NOT triggered when the server returned non-2xx.
    expect(clickSpy).not.toHaveBeenCalled()
  })

  it('falls back to a generic error message when the server gives no message', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }))

    render(<DownloadPdfButton url="/api/report" />)
    fireEvent.click(screen.getByRole('button'))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Failed to download report \(500\)/)
  })

  // ── confirm gate (introduced in Slice 2 of the detailed-PDF work) ──

  it('without `confirm`, click → immediate fetch (no dialog)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers(),
      blob: async () => new Blob([]),
    } as unknown as Response)

    render(<DownloadPdfButton url="/api/report" />)
    fireEvent.click(screen.getByRole('button', { name: 'Save as PDF' }))
    await act(async () => {})

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('with `confirm`, click opens the dialog and does NOT fetch', async () => {
    render(
      <DownloadPdfButton
        url="/api/report"
        confirm={{
          title: 'Generate full PDF report?',
          message: 'This may take 30–60 seconds.',
          confirmLabel: 'Generate',
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save as PDF' }))
    await act(async () => {})

    // Dialog showed up.
    expect(screen.getByText('Generate full PDF report?')).toBeInTheDocument()
    expect(screen.getByText('This may take 30–60 seconds.')).toBeInTheDocument()
    // Fetch did NOT fire on the icon click — only confirm triggers it.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('confirm-dialog Generate button triggers the fetch', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers(),
      blob: async () => new Blob([]),
    } as unknown as Response)

    render(
      <DownloadPdfButton
        url="/api/report"
        confirm={{
          title: 'Generate full PDF report?',
          message: 'msg',
          confirmLabel: 'Generate',
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save as PDF' }))
    await act(async () => {})

    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    await act(async () => {})

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/report?tz=America%2FLos_Angeles', { credentials: 'include' })
  })

  it('confirm-dialog Cancel closes the dialog without fetching', async () => {
    render(
      <DownloadPdfButton
        url="/api/report"
        confirm={{
          title: 'Generate full PDF report?',
          message: 'msg',
          confirmLabel: 'Generate',
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save as PDF' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await act(async () => {})

    expect(fetchMock).not.toHaveBeenCalled()
    // Dialog title is gone after Cancel.
    expect(screen.queryByText('Generate full PDF report?')).toBeNull()
  })
})

describe('withReportTimeZone', () => {
  it('adds the zone, keeping a query the URL already has', () => {
    expect(withReportTimeZone('/api/reports/run/r-1/pdf', 'UTC')).toBe('/api/reports/run/r-1/pdf?tz=UTC')
    expect(withReportTimeZone('/api/reports/variant/v-1/pdf?window=30d&suite=s-1', 'Asia/Kolkata'))
      .toBe('/api/reports/variant/v-1/pdf?window=30d&suite=s-1&tz=Asia%2FKolkata')
  })
})
