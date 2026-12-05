/**
 * Workspace Settings → Integrations → the Test mailbox card.
 *
 * The workspace's one test mailbox, which tests read an app's emails from
 * (password resets, sign-up confirmations, receipts). The card connects
 * it, tests it, updates its details and disconnects it. Nothing here reads
 * mail.
 *
 * Built from the issue tracker card's parts so the two look and behave
 * alike: `ProviderCardShell` for the collapsible card, the centered empty
 * state, a `Dialog` to connect or update (signing in before saving, with
 * the result banner), `ProviderBlock` with its kebab menu when connected,
 * and `ConfirmDialog` to disconnect. The menu uses the issue tracker's
 * words: Test connection, Update credentials, Disconnect.
 *
 * Every message about a failed sign-in comes from the server, so the
 * screen and the API say the same thing.
 *
 * Why a file of its own: the Integrations page renders each provider's
 * card from its own module, as it does `IssueTrackerCard`, and this card
 * shares no state with the others.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { AlertCircle, CheckCircle2, ExternalLink, KeyRound, Mail, RefreshCw, Trash2 } from 'lucide-react'
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  PasswordInput,
} from '@/components/ui'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ProviderBlock, ConnectedBadge, type ProviderBlockMenuItem } from '@/components/ProviderBlock'
import { DOCS_BASE_URL } from '@/help/HelpPanel'
import { mailboxAPI, type MailboxConnection, type MailboxInput } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { fmtDate } from './ciIntegrationsUtils'
import { ProviderCardShell } from './ProviderCardShell'

/** The help page's section on connecting a test mailbox. */
const MAILBOX_HELP_URL = `${DOCS_BASE_URL}/settings/#connect-a-test-mailbox`

/** The port most mail servers use for each setting of "Use a secure
 * connection". */
const SECURE_PORT = 993
const STARTTLS_PORT = 143

/** The mailbox's mark: an envelope on a tile. */
function MailboxMark({ size = 'lg', dim = false }: { size?: 'lg' | 'sm'; dim?: boolean }) {
  const box = size === 'lg' ? 'h-10 w-10 rounded-[9px]' : 'h-8 w-8 rounded-[7px]'
  return (
    <div className={`${box} flex items-center justify-center bg-cyan-700 text-white dark:bg-cyan-500 ${dim ? 'opacity-60' : ''}`}>
      <Mail className={size === 'lg' ? 'h-6 w-6' : 'h-5 w-5'} aria-hidden="true" />
    </div>
  )
}

/** The green or red result line, the issue tracker card's banner. */
function ResultBanner({ ok, message }: { ok: boolean; message: string }) {
  if (ok) {
    return (
      <div className="flex items-center gap-2 text-sm rounded-lg border border-green-300 bg-green-50 text-green-800 dark:border-green-900 dark:bg-green-950 dark:text-green-300 px-3 py-2">
        <CheckCircle2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        <span>{message}</span>
      </div>
    )
  }
  return (
    <div
      role="alert"
      className="flex items-start gap-2 text-sm rounded-lg border border-destructive/50 bg-destructive/10 text-destructive px-3 py-2"
    >
      <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
      <span>{message}</span>
    </div>
  )
}

export function MailboxCard({ workspaceId }: { workspaceId: string }) {
  const [mailbox, setMailbox] = useState<MailboxConnection | null | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<'connect' | 'update' | null>(null)

  /** Counts loads, so only the latest one may fill the card. A slower
   * answer from before a workspace switch is dropped, never shown as this
   * workspace's mailbox. The page also remounts the card per workspace. */
  const latestLoad = useRef(0)

  const load = useCallback(async () => {
    const mine = ++latestLoad.current
    try {
      setLoadError(null)
      const found = await mailboxAPI.get()
      if (mine !== latestLoad.current) return undefined
      setMailbox(found)
      return found
    } catch (err) {
      if (mine === latestLoad.current) {
        setLoadError(err instanceof Error ? err.message : "Couldn't load the test mailbox.")
      }
      return undefined
    }
  }, [])

  useEffect(() => {
    setMailbox(undefined)
    void load().then((found) => {
      // Open while there's nothing connected, so the way to connect shows,
      // and while the last check failed, so the reason shows.
      if (found !== undefined) setOpen(found === null || Boolean(found.lastCheckError))
    })
    return () => {
      // A load still running belongs to the workspace being left.
      latestLoad.current += 1
    }
  }, [load, workspaceId])

  const failing = Boolean(mailbox?.lastCheckError)
  const summary = !mailbox ? (
    <span className="text-muted-foreground">Not connected</span>
  ) : failing ? (
    <span className="text-amber-700 dark:text-amber-300">Can't sign in · {mailbox.address}</span>
  ) : (
    <span className="text-emerald-700 dark:text-emerald-300">Connected · {mailbox.address}</span>
  )

  return (
    <ProviderCardShell headingId="mailbox-card" providerName="Test mailbox" summary={summary} open={open} onOpenChange={setOpen}>
      {loadError && (
        <p className="text-sm text-destructive" role="alert">
          {loadError}{' '}
          <button type="button" onClick={() => void load()} className="font-medium underline">
            Try again
          </button>
        </p>
      )}
      {actionError && <p className="text-sm text-destructive" role="alert">{actionError}</p>}
      {mailbox === undefined ? null : mailbox === null ? (
        <MailboxEmpty
          onConnect={() => {
            setActionError(null)
            setDialog('connect')
          }}
        />
      ) : (
        <MailboxConnected
          mailbox={mailbox}
          onUpdate={() => {
            setActionError(null)
            setDialog('update')
          }}
          onChanged={setMailbox}
          onError={setActionError}
        />
      )}
      <MailboxDialog
        mode={dialog ?? 'connect'}
        open={dialog !== null}
        mailbox={mailbox ?? null}
        onClose={() => setDialog(null)}
        onSaved={(saved) => {
          setDialog(null)
          setMailbox(saved)
        }}
      />
    </ProviderCardShell>
  )
}

// ── Not connected ───────────────────────────────────────────────────────

function MailboxEmpty({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="text-center py-2">
      <div className="mx-auto mb-3 w-fit">
        <MailboxMark />
      </div>
      <h3 className="text-sm font-semibold">Connect a mailbox so tests can read the emails your app sends</h3>
      <p className="mt-1 text-xs text-muted-foreground max-w-md mx-auto leading-relaxed">
        Password resets, sign-up confirmations and receipts. Use a mailbox your team owns. OttoTester signs in to it to
        read mail, and never deletes any.
      </p>
      <button
        type="button"
        onClick={onConnect}
        className="mt-3 inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-semibold text-white transition-colors bg-cyan-700 hover:bg-cyan-800 dark:bg-cyan-600 dark:hover:bg-cyan-500"
      >
        <Mail className="h-3.5 w-3.5" aria-hidden="true" />
        Connect a mailbox
      </button>
    </div>
  )
}

// ── Connected ───────────────────────────────────────────────────────────

function MailboxConnected({
  mailbox,
  onUpdate,
  onChanged,
  onError,
}: {
  mailbox: MailboxConnection
  onUpdate: () => void
  onChanged: (next: MailboxConnection | null) => void
  onError: (message: string | null) => void
}) {
  const tz = useUserTimezone()
  const [testing, setTesting] = useState(false)
  /** The green line after a Test connection that worked. A failure shows
   * from the saved mailbox's own message instead. */
  const [justWorked, setJustWorked] = useState(false)
  const [disconnectOpen, setDisconnectOpen] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const failing = Boolean(mailbox.lastCheckError)

  async function handleTest() {
    setTesting(true)
    setJustWorked(false)
    onError(null)
    try {
      const result = await mailboxAPI.check()
      onChanged(result.mailbox)
      setJustWorked(result.ok)
    } catch (err) {
      onError(err instanceof Error ? err.message : "Couldn't test the connection.")
    } finally {
      setTesting(false)
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true)
    try {
      await mailboxAPI.disconnect()
      setDisconnectOpen(false)
      onChanged(null)
    } finally {
      setDisconnecting(false)
    }
  }

  const menuItems: ProviderBlockMenuItem[] = [
    {
      key: 'test',
      label: testing ? 'Checking…' : 'Test connection',
      icon: <RefreshCw className="h-3.5 w-3.5" />,
      disabled: testing,
      onClick: () => void handleTest(),
    },
    {
      key: 'update',
      label: 'Update credentials',
      icon: <KeyRound className="h-3.5 w-3.5" />,
      onClick: () => {
        setJustWorked(false)
        onUpdate()
      },
    },
    {
      key: 'disconnect',
      label: 'Disconnect',
      icon: <Trash2 className="h-3.5 w-3.5" />,
      danger: true,
      separator: true,
      onClick: () => setDisconnectOpen(true),
    },
  ]

  const statusBadge = failing ? (
    <Badge variant="statusWarn">Can't sign in</Badge>
  ) : (
    <ConnectedBadge />
  )

  return (
    <>
      <ProviderBlock
        mark={<MailboxMark size="sm" dim={failing} />}
        name={mailbox.address}
        subtitle={`${mailbox.host}, port ${mailbox.port}`}
        statusBadge={statusBadge}
        menuItems={menuItems}
        broken={failing}
      >
        <div className="text-xs text-muted-foreground space-y-0.5">
          {!failing && <div>Signed in as {mailbox.username}</div>}
          <div>Last checked: {fmtDate(mailbox.lastCheckedAt, tz)}</div>
          {failing ? (
            <div>Last worked: {fmtDate(mailbox.lastValidatedAt, tz)}</div>
          ) : (
            <div>Connected: {fmtDate(mailbox.createdAt, tz)}</div>
          )}
        </div>
        {failing && mailbox.lastCheckMessage && (
          <div className="mt-3">
            <ResultBanner ok={false} message={mailbox.lastCheckMessage} />
          </div>
        )}
        {!failing && justWorked && (
          <div className="mt-3">
            <ResultBanner ok message="Connected — OttoTester can sign in to the mailbox." />
          </div>
        )}
      </ProviderBlock>
      <ConfirmDialog
        open={disconnectOpen}
        onClose={() => setDisconnectOpen(false)}
        title="Disconnect the test mailbox?"
        description="Tests that read email will fail until you connect a mailbox again. OttoTester deletes the saved password. Your mailbox and its emails aren't touched."
        confirmLabel="Disconnect"
        confirmVariant="destructive"
        onConfirm={handleDisconnect}
        busy={disconnecting}
      />
    </>
  )
}

// ── Connect / update dialog ─────────────────────────────────────────────

interface FormValues {
  address: string
  host: string
  port: string
  secure: boolean
  username: string
  password: string
}

function initialValues(mode: 'connect' | 'update', mailbox: MailboxConnection | null): FormValues {
  if (mode === 'update' && mailbox) {
    return {
      address: mailbox.address,
      host: mailbox.host,
      port: String(mailbox.port),
      secure: mailbox.secure,
      username: mailbox.username,
      password: '',
    }
  }
  return { address: '', host: '', port: String(SECURE_PORT), secure: true, username: '', password: '' }
}

/**
 * One dialog to connect a mailbox or update its details, like the issue
 * tracker's credentials dialog. Saving signs in first; a refusal shows the
 * server's message and saves nothing. On update the password starts blank,
 * and blank keeps the saved one.
 */
function MailboxDialog({
  mode,
  open,
  mailbox,
  onClose,
  onSaved,
}: {
  mode: 'connect' | 'update'
  open: boolean
  mailbox: MailboxConnection | null
  onClose: () => void
  onSaved: (saved: MailboxConnection) => void
}) {
  const isUpdate = mode === 'update'
  const [values, setValues] = useState<FormValues>(() => initialValues(mode, mailbox))
  /** The username follows the address until it is typed in by hand. */
  const [usernameTouched, setUsernameTouched] = useState(false)
  /** The port follows the secure setting until it is typed in by hand. */
  const [portTouched, setPortTouched] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setValues(initialValues(mode, mailbox))
    setUsernameTouched(mode === 'update')
    setPortTouched(mode === 'update')
    setRefusal(null)
    // Re-seed only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode])

  const set = (patch: Partial<FormValues>) => setValues((prev) => ({ ...prev, ...patch }))
  const filled =
    values.address.trim() !== '' &&
    values.host.trim() !== '' &&
    values.port.trim() !== '' &&
    values.username.trim() !== '' &&
    (isUpdate || values.password !== '')

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!filled) return
    setSubmitting(true)
    setRefusal(null)
    const input: MailboxInput = {
      address: values.address.trim(),
      host: values.host.trim(),
      port: Number(values.port.trim()),
      secure: values.secure,
      username: values.username.trim(),
      ...(values.password !== '' ? { password: values.password } : {}),
    }
    try {
      const result = isUpdate
        ? await mailboxAPI.update(input)
        : await mailboxAPI.connect({ ...input, password: values.password })
      if (result.ok) onSaved(result.mailbox)
      else setRefusal(result.message)
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : "Couldn't save the test mailbox. Try again.")
    } finally {
      setSubmitting(false)
    }
  }

  const id = isUpdate ? 'mailbox-update' : 'mailbox-connect'

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !submitting) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isUpdate ? 'Update test mailbox credentials' : 'Connect a test mailbox'}</DialogTitle>
          <DialogDescription>
            {isUpdate
              ? 'We check the new details before saving them. Leave the password blank to keep the current one.'
              : 'Tests read email from this mailbox. We sign in to check the details before saving them.'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)}>
          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-address`}>Email address</Label>
              <Input
                id={`${id}-address`}
                type="email"
                autoComplete="off"
                value={values.address}
                disabled={submitting}
                placeholder="casey@acme.com"
                onChange={(e) =>
                  set({ address: e.target.value, ...(usernameTouched ? {} : { username: e.target.value }) })
                }
              />
              <p className="text-xs text-muted-foreground">
                Each run sends mail to its own copy of this address, such as casey+a1f3@acme.com.
              </p>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
              <div className="space-y-1.5 min-w-0">
                <Label htmlFor={`${id}-host`}>Mail server</Label>
                <Input
                  id={`${id}-host`}
                  autoComplete="off"
                  value={values.host}
                  disabled={submitting}
                  placeholder="imap.gmail.com"
                  onChange={(e) => set({ host: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-port`}>Port</Label>
                <Input
                  id={`${id}-port`}
                  inputMode="numeric"
                  autoComplete="off"
                  value={values.port}
                  disabled={submitting}
                  onChange={(e) => {
                    setPortTouched(true)
                    set({ port: e.target.value })
                  }}
                />
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Checkbox
                id={`${id}-secure`}
                checked={values.secure}
                disabled={submitting}
                onCheckedChange={(checked) =>
                  set({ secure: checked, ...(portTouched ? {} : { port: String(checked ? SECURE_PORT : STARTTLS_PORT) }) })
                }
              />
              <div className="space-y-0.5">
                <Label htmlFor={`${id}-secure`}>Use a secure connection (SSL/TLS)</Label>
                <p className="text-xs text-muted-foreground">
                  Most mail servers use this, on port 993. Turned off, OttoTester still secures the connection if the
                  server offers it, and signs in without encryption only to a server on your own network.
                </p>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-username`}>Username</Label>
              <Input
                id={`${id}-username`}
                autoComplete="off"
                value={values.username}
                disabled={submitting}
                onChange={(e) => {
                  setUsernameTouched(true)
                  set({ username: e.target.value })
                }}
              />
              <p className="text-xs text-muted-foreground">Usually the email address.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-password`}>Password</Label>
              <PasswordInput
                id={`${id}-password`}
                autoComplete="new-password"
                reMaskOnBlur
                value={values.password}
                disabled={submitting}
                placeholder={isUpdate ? 'Leave blank to keep the current password' : undefined}
                onChange={(e) => set({ password: e.target.value })}
              />
              <p className="text-xs text-muted-foreground">
                For Gmail, use an app password, not your normal password.{' '}
                <a href={MAILBOX_HELP_URL} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                  How to make one
                  <ExternalLink className="ml-0.5 inline h-3 w-3 align-[-1px]" aria-hidden="true" />
                </a>
              </p>
            </div>
            {refusal && <ResultBanner ok={false} message={refusal} />}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || !filled}>
              {submitting ? 'Checking…' : isUpdate ? 'Save changes' : 'Connect'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
