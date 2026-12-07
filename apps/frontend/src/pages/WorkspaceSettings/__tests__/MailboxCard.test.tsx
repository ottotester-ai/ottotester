openCards()
/**
 * `MailboxCard`: the Test mailbox card on Workspace Settings →
 * Integrations, as the approved mockup shows it.
 *
 * Covers the empty state, connecting (what is sent, the username and port
 * following the other fields, a refusal shown and nothing saved), the
 * connected and failing states, Test connection, Update credentials with
 * the password left blank, Disconnect, and a failed load.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = vi.hoisted(() => ({
  get: vi.fn(),
  connect: vi.fn(),
  update: vi.fn(),
  check: vi.fn(),
  disconnect: vi.fn(),
}))

vi.mock('@/lib/api', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@/lib/api')),
  mailboxAPI: api,
}))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const { MailboxCard } = await import('@/pages/WorkspaceSettings/MailboxCard')
const { DOCS_BASE_URL } = await import('@/help/HelpPanel')

const MAILBOX = {
  address: 'casey@acme.com',
  host: 'imap.acme.com',
  port: 993,
  secure: true,
  username: 'casey@acme.com',
  hasSecret: true,
  lastCheckedAt: '2026-11-18T15:04:00.000Z',
  lastValidatedAt: '2026-11-18T15:04:00.000Z',
  createdAt: '2026-11-18T14:51:00.000Z',
  updatedAt: '2026-11-18T15:04:00.000Z',
}
const FAILING = {
  ...MAILBOX,
  lastCheckedAt: '2026-11-19T09:12:00.000Z',
  lastCheckError: 'wrong-password',
  lastCheckMessage: 'The mail server refused the username or password. Update credentials with a new app password.',
}

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset()
})

const card = () => screen.getByTestId('provider-card-test mailbox')

async function openKebab() {
  fireEvent.click(await screen.findByRole('button', { name: /more actions/i }))
}


/** Open every closed card, as a person clicks a card's header to see its
 * body. A closed card's body is hidden, so its buttons can't be reached. */
function openCards(): void {
  for (const header of Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="provider-card-"] h3 > button[aria-expanded="false"]'))) {
    fireEvent.click(header)
  }
}
/** Whether a card is open, from its header button. */
const isOpen = (card: HTMLElement) => card.querySelector('h3 > button')?.getAttribute('aria-expanded') === 'true'

describe('not connected', () => {
  it('opens on the way to connect a mailbox', async () => {
    api.get.mockResolvedValue(null)
    render(<MailboxCard workspaceId="ws-1" />)
    expect(await screen.findByRole('button', { name: 'Connect a mailbox' })).toBeInTheDocument()
    expect(screen.getByText('Connect a mailbox so tests can read the emails your app sends')).toBeInTheDocument()
    expect(within(card()).getByText('Not connected')).toBeInTheDocument()
    await waitFor(() => expect(isOpen(card())).toBe(true))
  })

  it('connects with what was typed, the username following the address and the port following the secure setting', async () => {
    api.get.mockResolvedValue(null)
    api.connect.mockResolvedValue({ ok: true, mailbox: { ...MAILBOX, port: 143, secure: false } })
    render(<MailboxCard workspaceId="ws-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a mailbox' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Connect a test mailbox')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'casey@acme.com' } })
    expect(within(dialog).getByLabelText('Username')).toHaveValue('casey@acme.com')
    fireEvent.change(within(dialog).getByLabelText('Mail server'), { target: { value: 'imap.acme.com' } })
    expect(within(dialog).getByLabelText('Port')).toHaveValue('993')
    fireEvent.click(within(dialog).getByLabelText('Use a secure connection (SSL/TLS)'))
    expect(within(dialog).getByLabelText('Port')).toHaveValue('143')
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: 'app-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }))

    await waitFor(() =>
      expect(api.connect).toHaveBeenCalledWith({
        address: 'casey@acme.com',
        host: 'imap.acme.com',
        port: 143,
        secure: false,
        username: 'casey@acme.com',
        password: 'app-password',
      }),
    )
    expect(await screen.findByText('imap.acme.com, port 143')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a username typed by hand when the address changes after', async () => {
    api.get.mockResolvedValue(null)
    render(<MailboxCard workspaceId="ws-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a mailbox' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Username'), { target: { value: 'casey' } })
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'casey@acme.com' } })
    expect(within(dialog).getByLabelText('Username')).toHaveValue('casey')
  })

  it('shows the server\'s reason when sign-in fails, and saves nothing', async () => {
    api.get.mockResolvedValue(null)
    api.connect.mockResolvedValue({
      ok: false,
      reason: 'wrong-password',
      message: 'The mail server refused the username or password. For Gmail, use an app password, not your normal password.',
    })
    render(<MailboxCard workspaceId="ws-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a mailbox' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'casey@acme.com' } })
    fireEvent.change(within(dialog).getByLabelText('Mail server'), { target: { value: 'imap.gmail.com' } })
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: 'normal-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }))

    expect(
      await within(dialog).findByText(
        'The mail server refused the username or password. For Gmail, use an app password, not your normal password.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(within(card()).getByText('Not connected')).toBeInTheDocument()
  })

  it('keeps Connect off until every field is filled in', async () => {
    api.get.mockResolvedValue(null)
    render(<MailboxCard workspaceId="ws-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a mailbox' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Connect' })).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'casey@acme.com' } })
    fireEvent.change(within(dialog).getByLabelText('Mail server'), { target: { value: 'imap.acme.com' } })
    expect(within(dialog).getByRole('button', { name: 'Connect' })).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: 'pw' } })
    expect(within(dialog).getByRole('button', { name: 'Connect' })).toBeEnabled()
  })

  it('links "How to make one" to the help page, in a new tab', async () => {
    api.get.mockResolvedValue(null)
    render(<MailboxCard workspaceId="ws-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a mailbox' }))
    const link = within(await screen.findByRole('dialog')).getByRole('link', { name: /how to make one/i })
    expect(link).toHaveAttribute('href', `${DOCS_BASE_URL}/settings/#connect-a-test-mailbox`)
    expect(link).toHaveAttribute('target', '_blank')
  })
})

describe('connected', () => {
  it('shows the address, server, port, who it signs in as and when, collapsed by default', async () => {
    api.get.mockResolvedValue(MAILBOX)
    render(<MailboxCard workspaceId="ws-1" />)
    expect(await screen.findByText('imap.acme.com, port 993')).toBeInTheDocument()
    expect(within(card()).getByText('Connected · casey@acme.com')).toBeInTheDocument()
    expect(screen.getByText('● Connected')).toBeInTheDocument()
    expect(screen.getByText('Signed in as casey@acme.com')).toBeInTheDocument()
    expect(screen.getByText(/^Last checked:/)).toBeInTheDocument()
    expect(screen.getByText(/^Connected:/)).toBeInTheDocument()
    expect(isOpen(card())).toBe(false)
  })

  it('has the issue tracker card\'s three actions', async () => {
    api.get.mockResolvedValue(MAILBOX)
    render(<MailboxCard workspaceId="ws-1" />)
    await screen.findByText('imap.acme.com, port 993')
    openCards()
    await openKebab()
    expect(await screen.findByRole('menuitem', { name: 'Test connection' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Update credentials' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Disconnect' })).toBeInTheDocument()
  })

  it('shows a failed last check as "Can\'t sign in", with the reason and when it last worked, opened', async () => {
    api.get.mockResolvedValue(FAILING)
    render(<MailboxCard workspaceId="ws-1" />)
    expect(await screen.findByText(FAILING.lastCheckMessage)).toBeInTheDocument()
    expect(within(card()).getByText("Can't sign in · casey@acme.com")).toBeInTheDocument()
    expect(screen.getByText(/^Last worked:/)).toBeInTheDocument()
    expect(screen.queryByText('Signed in as casey@acme.com')).toBeNull()
    await waitFor(() => expect(isOpen(card())).toBe(true))
  })

  it('Test connection shows the green line when it works', async () => {
    api.get.mockResolvedValue(MAILBOX)
    api.check.mockResolvedValue({ ok: true, mailbox: MAILBOX })
    render(<MailboxCard workspaceId="ws-1" />)
    await screen.findByText('imap.acme.com, port 993')
    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Test connection' }))
    expect(await screen.findByText('Connected — OttoTester can sign in to the mailbox.')).toBeInTheDocument()
    expect(api.check).toHaveBeenCalledTimes(1)
  })

  it('Test connection that fails keeps the mailbox and shows why', async () => {
    api.get.mockResolvedValue(MAILBOX)
    api.check.mockResolvedValue({ ok: false, reason: 'wrong-password', message: FAILING.lastCheckMessage, mailbox: FAILING })
    render(<MailboxCard workspaceId="ws-1" />)
    await screen.findByText('imap.acme.com, port 993')
    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Test connection' }))
    expect(await screen.findByText(FAILING.lastCheckMessage)).toBeInTheDocument()
    // The shared soft amber status: someone needs to fix the sign-in.
    expect(screen.getByText("Can't sign in")).toHaveClass('rounded-full', 'bg-amber-100')
    expect(api.disconnect).not.toHaveBeenCalled()
  })

  it('Update credentials starts filled in with the password blank, and blank keeps the saved one', async () => {
    api.get.mockResolvedValue(FAILING)
    api.update.mockResolvedValue({ ok: true, mailbox: { ...MAILBOX, port: 143 } })
    render(<MailboxCard workspaceId="ws-1" />)
    await screen.findByText(FAILING.lastCheckMessage)
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Update credentials' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Update test mailbox credentials')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Email address')).toHaveValue('casey@acme.com')
    expect(within(dialog).getByLabelText('Mail server')).toHaveValue('imap.acme.com')
    expect(within(dialog).getByLabelText('Password')).toHaveValue('')
    expect(within(dialog).getByLabelText('Password')).toHaveAttribute(
      'placeholder',
      'Leave blank to keep the current password',
    )
    fireEvent.change(within(dialog).getByLabelText('Port'), { target: { value: '143' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1))
    expect(api.update.mock.calls[0]![0]).toEqual({
      address: 'casey@acme.com',
      host: 'imap.acme.com',
      port: 143,
      secure: true,
      username: 'casey@acme.com',
    })
    expect(await screen.findByText('imap.acme.com, port 143')).toBeInTheDocument()
    expect(screen.queryByText(FAILING.lastCheckMessage)).toBeNull()
  })

  it('Disconnect asks first, then deletes and goes back to the way to connect', async () => {
    api.get.mockResolvedValue(MAILBOX)
    api.disconnect.mockResolvedValue(undefined)
    render(<MailboxCard workspaceId="ws-1" />)
    await screen.findByText('imap.acme.com, port 993')
    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Disconnect' }))
    expect(await screen.findByText('Disconnect the test mailbox?')).toBeInTheDocument()
    expect(
      screen.getByText(
        "Tests that read email will fail until you connect a mailbox again. OttoTester deletes the saved password. Your mailbox and its emails aren't touched.",
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^disconnect$/i }))
    await waitFor(() => expect(api.disconnect).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Connect a mailbox' })).toBeInTheDocument()
  })
})

describe('switching workspace', () => {
  it('never shows a slower answer from the workspace left behind', async () => {
    let answerForFirst: (value: unknown) => void = () => {}
    api.get
      .mockImplementationOnce(() => new Promise((resolve) => { answerForFirst = resolve }))
      .mockResolvedValueOnce(null)
    const { rerender } = render(<MailboxCard workspaceId="ws-1" />)
    rerender(<MailboxCard workspaceId="ws-2" />)
    expect(await screen.findByRole('button', { name: 'Connect a mailbox' })).toBeInTheDocument()
    answerForFirst(MAILBOX)
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText('imap.acme.com, port 993')).toBeNull()
    expect(within(card()).getByText('Not connected')).toBeInTheDocument()
  })
})

describe('a failed disconnect', () => {
  it('says why in the dialog and keeps the mailbox, so the admin can try again', async () => {
    api.get.mockResolvedValue(MAILBOX)
    api.disconnect.mockRejectedValue(new Error("Couldn't disconnect the test mailbox."))
    render(<MailboxCard workspaceId="ws-1" />)
    await screen.findByText('imap.acme.com, port 993')
    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Disconnect' }))
    fireEvent.click(await screen.findByRole('button', { name: /^disconnect$/i }))
    expect(await screen.findByText("Couldn't disconnect the test mailbox.")).toBeInTheDocument()
    expect(screen.getByText('Disconnect the test mailbox?')).toBeInTheDocument()
    expect(screen.getByText('imap.acme.com, port 993')).toBeInTheDocument()
  })
})

describe('a failed load', () => {
  it('says so and offers to try again', async () => {
    api.get.mockRejectedValueOnce(new Error("Couldn't load the test mailbox.")).mockResolvedValueOnce(null)
    render(<MailboxCard workspaceId="ws-1" />)
    expect(await screen.findByText("Couldn't load the test mailbox.")).toBeInTheDocument()
    openCards()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Connect a mailbox' })).toBeInTheDocument()
  })
})
