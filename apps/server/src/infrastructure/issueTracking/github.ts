/**
 * Outbound GitHub issues: open, find and close the issues OttoTester files
 * for failed tests. The sign-in token comes from the workspace's GitHub
 * Issues connection (App install token or a personal token); this module
 * only makes the calls.
 *
 * A 403 is told apart by the same rule the inbound reader uses
 * (`rateLimitResetOf`): a rate limit is GitHub asking us to slow down, and
 * anything else is a refusal to write. They need different words for the
 * user, so they surface as two named errors.
 */
import type { IssueTrackingProvider, IssueResult } from './types.js'
import { rateLimitResetOf } from './githubInbound.js'

const API = 'https://api.github.com'

/** GitHub refused to write issues in this repository with this sign-in. */
export class IssueWriteRefusedError extends Error {
  constructor(public readonly repo: string) {
    super(`GitHub refused to write issues in ${repo}`)
    this.name = 'IssueWriteRefusedError'
  }
}

/** GitHub asked us to slow down; nothing was written. */
export class IssueRateLimitedError extends Error {
  constructor(public readonly retryAt: Date) {
    super(`GitHub rate limit; try again after ${retryAt.toISOString()}`)
    this.name = 'IssueRateLimitedError'
  }
}

function headers(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
}

async function ghFetch(path: string, token: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...headers(token), ...init?.headers },
  })
  return res
}

/** Throw the named error a refused or rate-limited reply stands for. A 403
 * or 429 that the rate-limit rule matches is a rate limit; any other 403 is
 * a write refusal, even when it carries quota headers with quota left. */
function throwIfRefused(res: Response, repo: string): void {
  if (res.status !== 403 && res.status !== 429) return
  const retryAt = rateLimitResetOf(res.headers)
  if (retryAt) throw new IssueRateLimitedError(retryAt)
  if (res.status === 403) throw new IssueWriteRefusedError(repo)
}

/** A repository's current `owner/name` from its numeric id, so a renamed
 * repository still resolves. Null when the sign-in can't see it. */
export async function repositoryNameById(repoId: string, token: string): Promise<string | null> {
  if (!/^\d+$/.test(repoId)) return null
  const res = await ghFetch(`/repositories/${repoId}`, token)
  if (res.status === 404) return null
  throwIfRefused(res, repoId)
  if (!res.ok) throw new Error(`GitHub repository lookup failed (${res.status})`)
  const data = await res.json() as { full_name: string }
  return data.full_name
}

/** A repository's numeric id from its `owner/name`. Null when the sign-in
 * can't see it. Used to turn a saved repository name into the id kept now. */
export async function repositoryIdByName(fullName: string, token: string): Promise<string | null> {
  const res = await ghFetch(`/repos/${fullName}`, token)
  if (res.status === 404) return null
  throwIfRefused(res, fullName)
  if (!res.ok) throw new Error(`GitHub repository lookup failed (${res.status})`)
  const data = await res.json() as { id: number }
  return String(data.id)
}

export const githubProvider: IssueTrackingProvider = {
  async createIssue(repo: string, token: string, title: string, body: string, labels: string[]): Promise<IssueResult> {
    // Labels that don't exist yet are created by GitHub.
    const res = await ghFetch(`/repos/${repo}/issues`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, body, labels }),
    })
    throwIfRefused(res, repo)
    if (!res.ok) {
      const err = await res.text()
      throw new Error(`Failed to create issue: ${err}`)
    }
    const data = await res.json() as { number: number; html_url: string }
    return { issueId: String(data.number), url: data.html_url }
  },

  async findOpenIssue(repo: string, token: string, label: string): Promise<IssueResult | null> {
    const res = await ghFetch(
      `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=1`,
      token,
    )
    throwIfRefused(res, repo)
    if (!res.ok) return null
    const data = await res.json() as { number: number; html_url: string }[]
    if (data.length === 0) return null
    return { issueId: String(data[0].number), url: data[0].html_url }
  },

  async closeIssue(repo: string, token: string, issueId: string, comment?: string): Promise<void> {
    if (comment) {
      await ghFetch(`/repos/${repo}/issues/${issueId}/comments`, token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: comment }),
      })
    }
    const res = await ghFetch(`/repos/${repo}/issues/${issueId}`, token, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'closed' }),
    })
    throwIfRefused(res, repo)
    if (!res.ok) throw new Error('Failed to close issue')
  },
}
