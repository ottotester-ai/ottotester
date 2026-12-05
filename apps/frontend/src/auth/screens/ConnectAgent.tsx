/**
 * /oauth/consent: the approve screen when a coding agent (Claude Code,
 * Cursor and the like) connects to OttoTester by signing in through the
 * browser, and the two screens that follow it, connected or not connected.
 *
 * The OAuth provider sends the person here after Sign in, with the agent's
 * sign-in request in the page's query, signed by the server. This screen
 * hands that query back untouched with the decision; the server checks
 * the signature and the picked workspaces before anything is made.
 *
 * On Allow or Cancel the server answers with the agent's own return
 * address, carrying its reply. The page delivers that reply in a hidden
 * frame, so the agent hears back while the person sees the result screen
 * here. An https return address (an agent on the web, not on the person's
 * computer) is opened as a page instead, since a site's own sign-in page
 * may refuse to load in a frame.
 */
import { useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button, Label } from '@/components/ui'
import { AuthLayout } from '@/auth/AuthLayout'
import { authClient } from '@/auth/authClient'
import { useIdentity } from '@/hooks/useIdentity'
import { agentConnectionsAPI, workspacesAPI, type AgentConnectionRequest, type WorkspaceSummary } from '@/lib/api'
import { toUserMessage } from '@/lib/userMessage'

type Outcome =
  | { kind: 'allowed'; agentName: string; workspaceNames: string[] | null }
  | { kind: 'cancelled'; agentName: string }

/** Initials for the person's avatar: first letters of the first two words
 * of their name, or of their email. */
function initialsOf(name: string | undefined, email: string): string {
  const source = (name && name.trim()) || email
  const words = source.split(/[\s@._-]+/).filter(Boolean)
  return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? '')).toUpperCase() || '?'
}

/** "Payments", "Payments and Storefront", "Payments, Storefront and Admin". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** True for an address on the person's own computer. */
function isOwnComputer(address: string): boolean {
  try {
    const host = new URL(address).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  } catch {
    return false
  }
}

/** Hands the agent its reply. A loopback address is reached from a hidden
 * frame, so this page stays on the result screen; anything else is opened
 * as a page. */
function deliverToAgent(redirectUrl: string): void {
  if (!isOwnComputer(redirectUrl)) {
    window.location.assign(redirectUrl)
    return
  }
  const frame = document.createElement('iframe')
  frame.src = redirectUrl
  frame.title = 'Returning to your coding agent'
  frame.style.display = 'none'
  document.body.appendChild(frame)
}

export function ConnectAgent() {
  const { state } = useIdentity()
  // The page's whole query, as the server signed it. Read once.
  const query = useMemo(() => window.location.search.replace(/^\?/, ''), [])
  const [request, setRequest] = useState<AgentConnectionRequest | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null)
  const [scopeAll, setScopeAll] = useState(true)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [submitting, setSubmitting] = useState<'allow' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  const signedIn = state.status === 'ready'

  useEffect(() => {
    if (!signedIn) return
    agentConnectionsAPI
      .request(query)
      .then(setRequest)
      .catch((err) => setLoadError(toUserMessage(err, "Couldn't read this sign-in request. Start again from your coding agent.")))
    workspacesAPI
      .list()
      .then(setWorkspaces)
      .catch(() => setWorkspaces([]))
  }, [signedIn, query])

  // Not signed in (a session that lapsed on this page): back to Sign in,
  // carrying the same request, which Sign in resumes.
  useEffect(() => {
    if (state.status === 'unauthenticated') window.location.assign(`/auth/login?${query}`)
  }, [state.status, query])

  function togglePicked(id: string) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function decide(allow: boolean) {
    if (!request) return
    setError(null)
    setSubmitting(allow ? 'allow' : 'cancel')
    try {
      const result = await agentConnectionsAPI.decide(query, allow, scopeAll ? 'all' : Array.from(picked))
      setOutcome(
        allow
          ? { kind: 'allowed', agentName: result.agentName, workspaceNames: result.workspaceNames }
          : { kind: 'cancelled', agentName: result.agentName },
      )
      deliverToAgent(result.redirectUrl)
    } catch (err) {
      setError(toUserMessage(err, "Couldn't finish connecting. Start again from your coding agent."))
    } finally {
      setSubmitting(null)
    }
  }

  async function notYou() {
    await authClient.signOut()
    window.location.assign(`/auth/login?${query}`)
  }

  if (outcome?.kind === 'allowed') {
    const where = outcome.workspaceNames ? joinNames(outcome.workspaceNames) : 'all of your workspaces'
    return (
      <AuthLayout title={`${outcome.agentName} is connected`}>
        <p className="text-sm">It can now use OttoTester as you, in {where}.</p>
        <p className="text-sm text-muted-foreground">You can close this tab and go back to {outcome.agentName}.</p>
      </AuthLayout>
    )
  }
  if (outcome?.kind === 'cancelled') {
    return (
      <AuthLayout title={`${outcome.agentName} was not connected`}>
        <p className="text-sm">Nothing changed. {outcome.agentName} can't use OttoTester.</p>
        <p className="text-sm text-muted-foreground">
          You can close this tab. To connect it later, start again from {outcome.agentName}.
        </p>
      </AuthLayout>
    )
  }

  if (loadError) {
    return (
      <AuthLayout title="This sign-in can't continue">
        <p className="text-sm text-destructive" role="alert">
          {loadError}
        </p>
      </AuthLayout>
    )
  }

  if (state.status !== 'ready' || !request) {
    return (
      <AuthLayout title="Connecting a coding agent">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Loading…
        </div>
      </AuthLayout>
    )
  }

  const { user } = state.identity
  const name = request.agentName
  const isGlobalAdmin = user.isSuperadmin === true
  const canAllow = scopeAll || picked.size > 0

  return (
    <AuthLayout
      title={`Let ${name} use OttoTester?`}
      subtitle={`${name} is asking to work in OttoTester as you.`}
      footer={<>Disconnect it anytime in Settings › Account › Coding agents.</>}
    >
      <div className="flex items-center gap-3">
        <div
          className="h-9 w-9 shrink-0 rounded-full bg-primary/10 text-primary flex items-center justify-center text-sm font-semibold"
          aria-hidden="true"
        >
          {initialsOf(user.name, user.email)}
        </div>
        <div className="min-w-0 flex-1">
          {user.name && <div className="text-sm font-medium truncate">{user.name}</div>}
          <div className="text-xs text-muted-foreground truncate">{user.email}</div>
        </div>
        <button type="button" className="text-sm text-primary hover:underline" onClick={notYou}>
          Not you?
        </button>
      </div>

      <div className="rounded-md border border-border p-3 text-sm space-y-1.5">
        <div className="font-medium">It will be able to</div>
        <ul className="list-disc pl-5 space-y-1 text-muted-foreground">
          <li>Do what you can do in the workspaces you pick: see apps and tests, start runs, and read results.</li>
          <li>Nothing you can't do yourself.</li>
        </ul>
      </div>

      {isGlobalAdmin && (
        <div className="rounded-md border border-border p-3 text-sm space-y-1.5">
          <div className="font-medium">It won't be able to</div>
          <ul className="list-disc pl-5 space-y-1 text-muted-foreground">
            <li>Open Global Admin. Coding agents never get Global Admin, even when you have it.</li>
          </ul>
        </div>
      )}

      <div className="space-y-2">
        <Label>Workspaces</Label>
        <div className="space-y-1.5 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" checked={scopeAll} onChange={() => setScopeAll(true)} disabled={submitting !== null} />
            <span>All of my workspaces</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={!scopeAll} onChange={() => setScopeAll(false)} disabled={submitting !== null} />
            <span>Limit to specific workspaces</span>
          </label>
        </div>
        {!scopeAll && (
          <div className="ml-6 mt-2 space-y-1.5 max-h-48 overflow-y-auto rounded border border-border p-2">
            {workspaces === null ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                Loading workspaces…
              </div>
            ) : workspaces.length === 0 ? (
              <p className="text-sm text-muted-foreground">No workspaces available.</p>
            ) : (
              workspaces.map((w) => (
                <label key={w._id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={picked.has(w._id)}
                    onChange={() => togglePicked(w._id)}
                    disabled={submitting !== null}
                  />
                  <span>{w.name}</span>
                </label>
              ))
            )}
          </div>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        After you allow it, OttoTester sends you back to <code className="break-all">{request.returnAddress}</code>
        {isOwnComputer(request.returnAddress) ? ', an address on your own computer.' : '.'} "{name}" is the name the
        agent gave itself. If you didn't just connect an agent, select Cancel.
      </p>

      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}

      <div className="space-y-2">
        <Button className="w-full" onClick={() => decide(true)} disabled={!canAllow || submitting !== null}>
          {submitting === 'allow' ? 'Allowing…' : 'Allow'}
        </Button>
        <Button className="w-full" variant="ghost" onClick={() => decide(false)} disabled={submitting !== null}>
          {submitting === 'cancel' ? 'Canceling…' : 'Cancel'}
        </Button>
      </div>
    </AuthLayout>
  )
}
