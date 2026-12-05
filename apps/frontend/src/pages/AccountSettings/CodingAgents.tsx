/**
 * Account Settings → Coding agents (`/settings/account/agents`).
 *
 * Where a person connects a coding agent (Claude, Codex, Cursor and the
 * like) and sees the ones already connected. It used to be a section of
 * the Personal access tokens page, but agents sign in through the browser
 * and need no token (ADR 0042), so people looking for agent setup didn't
 * look there. The tokens page now points here in one line.
 *
 * Two parts:
 *   - `AgentSetup`: the install's address and a ready-to-copy setup per
 *     agent. It doesn't depend on the token list, so it shows at once,
 *     even while the list loads or after the list fails to load.
 *   - Connected agents: the person's tokens marked as a coding agent's
 *     (`metadata.source = 'coding-agent'`), with no token text (the person
 *     never saw one) and when each was last used. Disconnect deletes the
 *     token after a confirm, so the agent's next call is refused.
 *
 * A page of its own, rather than a section passed into the tokens page,
 * because it has its own route and menu item; it sits beside the other
 * account pages. The token list itself comes from `personalTokens`, which
 * both pages share.
 */
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui'
import { toUserMessage } from '@/lib/userMessage'
import { useConfirm } from '@/hooks/useConfirm'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { DOCS_BASE_URL } from '@/help/HelpPanel'
import { AgentSetup } from './AgentSetup'
import {
  deletePersonalToken,
  isAgentToken,
  lastUsedText,
  loadPersonalTokens,
  workspaceSummary,
  type ApiTokenRow,
} from './personalTokens'

export function AccountCodingAgents() {
  const confirm = useConfirm()
  const tz = useUserTimezone()
  const [agents, setAgents] = useState<ApiTokenRow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null)

  async function reload() {
    try {
      setAgents((await loadPersonalTokens()).filter(isAgentToken))
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load tokens')
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  async function handleDisconnect(row: ApiTokenRow) {
    const name = row.metadata?.agentName || row.name || 'this agent'
    const ok = await confirm({
      title: `Disconnect ${name}?`,
      description: <>It stops working right away. To use it again, connect it from {name} and sign in.</>,
      confirmLabel: 'Disconnect',
      destructive: true,
    })
    if (!ok) return
    setDisconnectingId(row.id)
    setActionError(null)
    try {
      await deletePersonalToken(row.id, 'Failed to disconnect')
      await reload()
    } catch (err) {
      setActionError(
        toUserMessage(err, "Couldn't disconnect that agent. Try again — if the problem continues, refresh."),
      )
    } finally {
      setDisconnectingId(null)
    }
  }

  return (
    <div className="space-y-8 max-w-2xl">
      <div>
        <h3 className="text-base font-semibold">Coding agents</h3>
        <p className="text-sm text-muted-foreground">
          Let Claude, Codex, Cursor and other AI coding tools run your tests and read the results for you. Each one
          signs in through your browser and acts as you, in the workspaces you pick.
        </p>
      </div>

      <AgentSetup />

      <div className="space-y-4">
        <div>
          <h3 className="text-base font-semibold">Connected agents</h3>
          <p className="text-sm text-muted-foreground">
            Agents you connected by signing in through the browser. Disconnect one and it stops on its next request.
          </p>
        </div>
        {loadError && (
          <div className="space-y-2">
            <p className="text-sm text-destructive" role="alert">
              {loadError}
            </p>
            <Button variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        )}
        {actionError && (
          <p className="text-sm text-destructive" role="alert">
            {actionError}
          </p>
        )}
        {!loadError && agents === null && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading…
          </div>
        )}
        {!loadError && agents !== null && agents.length === 0 && (
          <div className="rounded-md border border-dashed p-4 space-y-2">
            <p className="text-sm text-muted-foreground">
              No coding agents connected. To connect one, add OttoTester's address to it and sign in when it asks.
            </p>
            <a
              className="text-sm text-primary hover:underline"
              href={`${DOCS_BASE_URL}/coding-agents/`}
              target="_blank"
              rel="noreferrer"
            >
              How to connect an agent
            </a>
          </div>
        )}
        {!loadError && agents !== null && agents.length > 0 && (
          <ul className="divide-y divide-border border rounded-md">
            {agents.map((t) => (
              <li key={t.id} className="flex items-center justify-between py-3 px-3 gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate">{t.metadata?.agentName || t.name || 'Coding agent'}</div>
                  <div className="text-xs text-muted-foreground">
                    Connected {formatDate(t.createdAt, tz)}
                    {' · '}
                    {t.lastRequest ? `Last used ${lastUsedText(t.lastRequest, tz)}` : 'Not used yet'}
                    {' · '}
                    {workspaceSummary(t)}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => handleDisconnect(t)}
                  disabled={disconnectingId !== null}
                >
                  {disconnectingId === t.id ? 'Disconnecting…' : 'Disconnect'}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
