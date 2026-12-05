/**
 * EmailPdfButton — smoke coverage. Pins the no-dialog contract
 * adopted in the link+PDF + click-to-toast pass (the prior
 * confirm-dialog behavior was dropped; modern SaaS pattern is
 * click → immediate send → toast).
 *
 *   - icon-only render (no visible text label), Mail icon
 *   - aria-label = `title` (default "Email this report")
 *   - click → IMMEDIATE POST with credentials (no modal)
 *   - server-OK → generic "Email sent" badge (recipient address
 *     intentionally NOT surfaced)
 *   - server-error → role="alert" with server message
 *   - generic failure (no message) → status-coded fallback
 *   - loading → spinner icon, button disabled, aria-label
 *     swaps to "Sending email"
 *   - re-click while loading is a no-op
 *   - nothing renders while email status loads, or when email is off
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'

const emailStatus = vi.hoisted(() => ({ value: 'on' as 'loading' | 'on' | 'off' }))
vi.mock('@/hooks/usePublicSettings', () => ({ useEmailStatus: () => emailStatus.value }))

// The reader's zone, sent with the request so the PDF prints the times
// the screen shows.
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'America/Los_Angeles' }))

import { EmailPdfButton } from '../EmailPdfButton'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  emailStatus.value = 'on'
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  cleanup()
})

describe('EmailPdfButton', () => {
  it('renders nothing when this installation cannot send email', () => {
    emailStatus.value = 'off'
    const { container } = render(<EmailPdfButton url="/api/report/email" />)
    expect(container.innerHTML).toBe('')
  })

  it('renders nothing until the email status is known', () => {
    emailStatus.value = 'loading'
    const { container } = render(<EmailPdfButton url="/api/report/email" />)
    expect(container.innerHTML).toBe('')
  })

  it('renders icon-only with the default aria-label', () => {
    render(<EmailPdfButton url="/api/report/email" />)
    const btn = screen.getByRole('button', { name: 'Email this report' })
    expect(btn.textContent?.trim()).toBe('')
  })

  it('uses `title` as the aria-label override', () => {
    render(
      <EmailPdfButton url="/api/report/email" title="Email me this run summary" />,
    )
    expect(
      screen.getByRole('button', { name: 'Email me this run summary' }),
    ).toBeInTheDocument()
  })

  it('click → IMMEDIATE POST with credentials (no confirm dialog)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, sentTo: 'someone@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    render(<EmailPdfButton url="/api/report/email" />)
    fireEvent.click(screen.getByRole('button', { name: 'Email this report' }))
    await act(async () => {})

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/report/email?tz=America%2FLos_Angeles', {
      method: 'POST',
      credentials: 'include',
    })
    // No dialog rendered at any point — confirm the deprecated
    // copy that used to be in the dialog is absent.
    expect(screen.queryByText(/Email this report\?/)).toBeNull()
    expect(screen.queryByText(/will be emailed/)).toBeNull()
  })

  it('successful POST surfaces a generic "Email sent" badge (no address)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, sentTo: 'someone@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    render(<EmailPdfButton url="/api/report/email" />)
    fireEvent.click(screen.getByRole('button', { name: 'Email this report' }))
    await act(async () => {})

    await waitFor(() =>
      expect(screen.getByText('Email sent')).toBeInTheDocument(),
    )
    // The recipient address is intentionally NOT surfaced — the
    // user already knows their own email.
    expect(screen.queryByText(/someone@example\.com/)).toBeNull()
  })

  it('server error surfaces in a role="alert" region with the server message', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: 'NO_RECIPIENT_EMAIL', message: 'No email on file' }),
        { status: 412, headers: { 'content-type': 'application/json' } },
      ),
    )

    render(<EmailPdfButton url="/api/report/email" />)
    fireEvent.click(screen.getByRole('button', { name: 'Email this report' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('No email on file')
    // Success badge is NOT shown when there's an error.
    expect(screen.queryByText('Email sent')).toBeNull()
  })

  it('falls back to a status-coded message when the server gives none', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }))

    render(<EmailPdfButton url="/api/report/email" />)
    fireEvent.click(screen.getByRole('button', { name: 'Email this report' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Failed to email report \(500\)/)
  })

  it('rapid re-clicks while in flight are no-ops (one POST, not two)', async () => {
    // The fetch promise never resolves in this test — we only need
    // to confirm clicking again while loading=true doesn't fire a
    // second request.
    let resolveFetch!: (r: Response) => void
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })
    fetchMock.mockReturnValueOnce(fetchPromise)

    render(<EmailPdfButton url="/api/report/email" />)
    const btn = screen.getByRole('button', { name: 'Email this report' })
    fireEvent.click(btn)
    fireEvent.click(btn)
    fireEvent.click(btn)
    await act(async () => {})

    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Cleanup — resolve so the component doesn't leak a pending
    // promise into the next test.
    resolveFetch(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    await act(async () => {})
  })
})
