/**
 * GitHub App installation-token cache.
 *
 * `mintInstallationToken` is the single public seam for callers that
 * need a short-lived installation access token (e.g. the API wrapper's
 * `listReposAccessibleToInstallation` call).
 *
 * App JWT minting is NOT cached here — it is handled internally by
 * `@octokit/auth-app` via the `authStrategy` pattern used in
 * `githubApiClient.ts`. The only in-process cache managed here is the
 * per-installation access token, keyed on `installationId`.
 *
 * Cache state: the private module-level Map is exposed via `_caches`
 * so Vitest tests can reset between runs without leaking state.
 */

import { createAppAuth } from '@octokit/auth-app'
import { getGitHubAppConfig } from './githubAppConfig.js'

// ── Installation-token cache ───────────────────────────────────────────

interface CachedInstallToken {
  token: string
  /** Unix-epoch ms when this token expires (from GitHub). */
  expiresAt: number
}

/** Per-installationId token cache. Exposed via `_caches` for test
 * reset only — do not access directly from call sites. */
const _installationTokenCache = new Map<number, CachedInstallToken>()

/**
 * Test-only handle to inspect and reset in-process caches. Exported
 * with a leading underscore convention so linters / reviewers know
 * these are NOT production API. Resetting prevents cache state from
 * leaking between Vitest tests running in the same worker.
 */
export const _caches = {
  get installationTokens() { return _installationTokenCache },
}

/** Installation tokens expire in ~60 min; we refresh 60 s early. */
const INSTALL_TOKEN_REFRESH_BUFFER_MS = 60_000

/**
 * Mint or return a cached installation access token for the given
 * installation id.
 *
 * Internally uses `@octokit/auth-app` to mint the App JWT and exchange
 * it for the short-lived installation token in a single call. The App
 * JWT is NOT separately cached here — `createAppAuth` handles that
 * internally. What IS cached here is the resulting installation access
 * token (valid ~60 min from GitHub), refreshed 60 s before expiry.
 *
 * Callers receive the installation token scoped to the repositories
 * the App was installed on — never the raw App JWT.
 */
export async function mintInstallationToken(installationId: number): Promise<string> {
  const now = Date.now()
  const cached = _installationTokenCache.get(installationId)
  if (cached && cached.expiresAt - INSTALL_TOKEN_REFRESH_BUFFER_MS > now) {
    return cached.token
  }

  const { appId, privateKey } = getGitHubAppConfig()
  // @octokit/auth-app internally mints the App JWT (RS256) and then
  // exchanges it for the installation access token in one call.
  const auth = createAppAuth({ appId, privateKey })
  const result = await auth({ type: 'installation', installationId })

  // GitHub returns an ISO-8601 `expiresAt` on the access token.
  const expiresAt = result.expiresAt
    ? new Date(result.expiresAt).getTime()
    : now + 60 * 60 * 1000 // 60 min fallback

  _installationTokenCache.set(installationId, { token: result.token, expiresAt })
  return result.token
}
