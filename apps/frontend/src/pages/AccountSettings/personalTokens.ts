/**
 * The person's own personal access tokens, as the two account pages read
 * them: Personal access tokens lists the ones they made, and Coding agents
 * lists the ones a coding agent got by signing in through the browser.
 *
 * Both pages read one list from Better Auth's `apiKey` plugin and split it
 * by `metadata.source` (ADR 0042), so the list call, the row shape and the
 * split live here once rather than in each page. Creating a token stays
 * with the tokens page's form, its only caller.
 */
import { authClient } from '@/auth/authClient'
import { formatDate } from '@/lib/utils'

export interface ApiTokenRow {
  id: string
  name: string | null
  prefix: string | null
  start: string | null
  createdAt: string | Date
  expiresAt: string | Date | null
  /** When the token last signed a request in, or null if never. */
  lastRequest?: string | Date | null
  metadata: { workspaceIds?: string[]; source?: string; agentName?: string } | null
}

/** Reads every token the person holds. Better Auth reports a failure in
 * the returned `{ error }`, not by throwing, so it is turned into a throw
 * here, and the list arrives either bare or as `{ apiKeys }` depending on
 * the plugin version. */
export async function loadPersonalTokens(): Promise<ApiTokenRow[]> {
  const { data, error } = await authClient.apiKey.list()
  if (error) throw new Error(error.message ?? 'Failed to load tokens')
  return Array.isArray(data)
    ? (data as unknown as ApiTokenRow[])
    : ((data as { apiKeys?: ApiTokenRow[] } | null)?.apiKeys ?? [])
}

/** Deletes one token, so whatever uses it is refused on its next request.
 * Throws with `fallback` when Better Auth reports a failure without a
 * message. */
export async function deletePersonalToken(id: string, fallback: string): Promise<void> {
  const { error } = await authClient.apiKey.delete({ keyId: id })
  if (error) throw new Error(error.message ?? fallback)
}

/** True for a coding agent's token, listed on the Coding agents page. */
export function isAgentToken(row: ApiTokenRow): boolean {
  return row.metadata?.source === 'coding-agent'
}

/** "1 workspace", "3 workspaces" or "All workspaces". */
export function workspaceSummary(row: ApiTokenRow): string {
  const ids = row.metadata?.workspaceIds
  if (!ids || ids.length === 0) return 'All workspaces'
  return `${ids.length} workspace${ids.length === 1 ? '' : 's'}`
}

/** When an agent was last used, in words: "just now", "2 minutes ago",
 * "3 hours ago", "4 days ago", then the date once it is a week old. */
export function lastUsedText(when: string | Date, tz: string, now = new Date()): string {
  const minutes = Math.floor((now.getTime() - new Date(when).getTime()) / 60_000)
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`
  if (minutes < 1) return 'just now'
  if (minutes < 60) return plural(minutes, 'minute')
  if (minutes < 60 * 24) return plural(Math.floor(minutes / 60), 'hour')
  if (minutes < 60 * 24 * 7) return plural(Math.floor(minutes / (60 * 24)), 'day')
  return formatDate(when, tz)
}
