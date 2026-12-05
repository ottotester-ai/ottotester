/**
 * GitHub's sign-in step for confirming a GitHub App install is the
 * person's own.
 *
 * The install redirect's `installation_id` can be edited, so GitHub's
 * guidance is to sign the person in through the App and look for the
 * install in their own list. Three calls: swap the sign-in code for a
 * user token, list the installs that token can see, and revoke the token.
 *
 * The user token is a credential to the person's GitHub account. It lives
 * only in the caller's local variable for the length of one callback: it
 * is never returned to a browser, saved, or written to a log, and no
 * error from here carries it or GitHub's response text.
 *
 * Kept apart from `githubApiClient.ts`, which authenticates as the App
 * and its installations through Octokit. This is a different credential,
 * three plain requests, and has no use for Octokit's caches.
 */
import type { GitHubAppClientConfig } from './githubAppConfig.js'

const GITHUB_API = 'https://api.github.com'
/** GitHub refuses REST requests without a User-Agent, and plain `fetch`
 * names no application. Sent on all three calls. */
const USER_AGENT = 'OttoTester'
const API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': USER_AGENT,
}

/** Pages of 100 installs read at most. A person can reach far fewer
 * installs of one App than this; it only bounds a runaway loop. */
const MAX_INSTALLATION_PAGES = 10

/** A step that failed. `reason` is fixed text, safe to log. */
export class GitHubUserCheckError extends Error {
  constructor(public readonly reason: 'code-refused' | 'github-unavailable') {
    super(reason === 'code-refused' ? 'GitHub refused the sign-in code.' : "GitHub couldn't be reached.")
    this.name = 'GitHubUserCheckError'
  }
}

/** Swap the code from GitHub's sign-in redirect for a user token.
 * `redirectUri` must be the one the sign-in was started with. */
export async function exchangeCodeForUserToken(
  client: GitHubAppClientConfig,
  code: string,
  redirectUri: string,
): Promise<string> {
  let res: Response
  try {
    res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    })
  } catch {
    throw new GitHubUserCheckError('github-unavailable')
  }
  if (!res.ok) throw new GitHubUserCheckError(res.status >= 500 ? 'github-unavailable' : 'code-refused')
  // GitHub answers a bad or used code with 200 and an `error` field.
  const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null
  if (!body || typeof body.access_token !== 'string' || !body.access_token) {
    throw new GitHubUserCheckError('code-refused')
  }
  return body.access_token
}

/** True when `installationId` is among the App's installs the token's
 * person can reach (`GET /user/installations`). */
export async function userCanReachInstallation(token: string, installationId: number): Promise<boolean> {
  for (let page = 1; page <= MAX_INSTALLATION_PAGES; page++) {
    let res: Response
    try {
      res = await fetch(`${GITHUB_API}/user/installations?per_page=100&page=${page}`, {
        headers: { ...API_HEADERS, Authorization: `Bearer ${token}` },
      })
    } catch {
      throw new GitHubUserCheckError('github-unavailable')
    }
    if (!res.ok) throw new GitHubUserCheckError(res.status >= 500 ? 'github-unavailable' : 'code-refused')
    const body = (await res.json().catch(() => null)) as { installations?: Array<{ id?: unknown }> } | null
    const installs = Array.isArray(body?.installations) ? body.installations : []
    if (installs.some((install) => install.id === installationId)) return true
    if (installs.length < 100) return false
  }
  return false
}

/** Revoke the user token once the check is done. True when GitHub
 * confirms it (204), false otherwise. Never throws: the token was never
 * kept, and the connect's outcome doesn't depend on it. Unrevoked, it
 * lasts until GitHub expires it. A false is the caller's to log, as a
 * fixed line with the status only. */
export async function revokeUserToken(
  client: GitHubAppClientConfig,
  token: string,
): Promise<{ revoked: boolean; status?: number }> {
  try {
    const res = await fetch(`${GITHUB_API}/applications/${encodeURIComponent(client.clientId)}/token`, {
      method: 'DELETE',
      headers: {
        ...API_HEADERS,
        Authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ access_token: token }),
    })
    return { revoked: res.status === 204, status: res.status }
  } catch {
    return { revoked: false }
  }
}
