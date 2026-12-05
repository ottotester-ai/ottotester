/**
 * Thin GitHub API wrapper — `infrastructure/github/` layer.
 *
 * Public surface: two functions returning NORMALIZED shapes whose types
 * carry no vendor names. The `@octokit/rest` and `@octokit/auth-app`
 * imports are intentionally confined to this file per the "vendor SDK
 * at the boundary only" rule (CLAUDE.md §"vendor names at the SDK
 * boundary only"). Every call site — the read endpoint, the future
 * Check Run reporter — imports `GitHubInstallation` / `GitHubRepository`
 * types from here, not from Octokit.
 *
 * Authentication split:
 *   - `GET /app/installations/:id` (account metadata) requires App-level
 *     JWT auth; we use `createAppAuth({ type: 'app' })` for this call.
 *   - `GET /installation/repositories` (repo list) requires installation-
 *     token auth; we use `mintInstallationToken()` for this call.
 *
 * Caching: the full result is kept in a 5-minute in-process cache keyed
 * on `installationId`. Stale entries are evicted lazily on read and
 * proactively on write so the Map doesn't grow unboundedly.
 */

import { Octokit } from '@octokit/rest'
import { createAppAuth } from '@octokit/auth-app'
import { getGitHubAppConfig } from './githubAppConfig.js'
import { mintInstallationToken } from './appToken.js'

// ── Neutral types — no @octokit namespace ─────────────────────────────

export interface GitHubAccount {
  login: string
  avatarUrl: string
  type: 'User' | 'Organization'
}

export interface GitHubRepository {
  owner: string
  name: string
  ownerAvatarUrl: string
  htmlUrl: string
}

export interface GitHubInstallation {
  account: GitHubAccount
  repos: GitHubRepository[]
  /** What the install may do, as GitHub reports it, e.g. `{ issues: 'read' }`.
   * Read by the issue import to tell an install that can't read issues from
   * one that can. */
  permissions: Record<string, string>
}

// ── 5-minute repo-list cache ──────────────────────────────────────────

interface CachedInstallationData {
  data: GitHubInstallation
  /** Unix-epoch ms when this cache entry expires. */
  expiresAt: number
}

/** Exported via `_caches` for test inspection/reset only. */
const _installationCacheMap = new Map<number, CachedInstallationData>()

const INSTALLATION_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

/**
 * Test-only handle to inspect and reset the installation cache.
 * Exported with a leading underscore to signal non-production use.
 */
export const _caches = {
  get installationCache() { return _installationCacheMap },
  clearInstallationCache() { _installationCacheMap.clear() },
}

/**
 * Evict a single installation's cached data.
 *
 * Called by the webhook handler whenever GitHub delivers an
 * `installation_repositories.added` or `.removed` event — the repo
 * list has changed so the 5-minute cache entry for that installation
 * must not be served. The next call to `getInstallation` will fetch
 * fresh data from GitHub.
 *
 * Using a named function keeps the webhook handler decoupled from the
 * Map internals: the handler doesn't know (or care) whether the cache
 * is a Map, an LRU, or a Redis client — it just asks for eviction.
 */
export function invalidateInstallationCache(installationId: number): void {
  _installationCacheMap.delete(installationId)
}

/** Evict all expired entries from the Map. Called before each write
 * so the Map doesn't grow unboundedly across server lifetime.
 *
 * Complexity is O(n) on Map size, which is acceptable here — the Map
 * holds at most one entry per workspace (one integration per workspace),
 * so n is in the single-digit range in practice. */
function evictExpiredInstallationEntries(now: number): void {
  for (const [key, entry] of _installationCacheMap) {
    if (entry.expiresAt <= now) _installationCacheMap.delete(key)
  }
}

// ── API helpers ───────────────────────────────────────────────────────

/** Return an Octokit instance authenticated at the App level (App JWT).
 * Used for `GET /app/installations/:id` which requires App-level auth,
 * NOT an installation access token.
 *
 * We call `createAppAuth({ type: 'app' })` to get the signed App JWT
 * and pass it directly as a `Bearer` token. This avoids wiring
 * `authStrategy` into the Octokit constructor (which is harder to mock
 * in tests and couples the auth lifecycle to Octokit's internals). */
async function octokitWithAppAuth(): Promise<Octokit> {
  const { appId, privateKey } = getGitHubAppConfig()
  const auth = createAppAuth({ appId, privateKey })
  const result = await auth({ type: 'app' })
  return new Octokit({ auth: result.token })
}

/** Return an Octokit instance authenticated with a cached installation
 * access token.
 *
 * Exported so the Check Run reporter (`application/ci/reporters/`)
 * can issue authenticated requests against the installation without
 * spinning up its own Octokit alongside the cached token. The
 * `@octokit/rest` import stays confined to this file per CLAUDE.md
 * "vendor names at the SDK boundary only" — callers receive an
 * Octokit instance from here, never instantiate one themselves.
 *
 * Renamed from the file-private `octokitForInstallation`
 * — `getInstallationOctokit` reads as a verb-first public API,
 * matching the surrounding `getInstallation` / `listRepositories`. */
export async function getInstallationOctokit(installationId: number): Promise<Octokit> {
  const token = await mintInstallationToken(installationId)
  return new Octokit({ auth: token })
}

// ── Public API ────────────────────────────────────────────────────────

/**
 * Fetch the account + repository list for an App installation.
 *
 * Returns a 5-minute-cached normalized `GitHubInstallation` shape.
 * Uses two separate Octokit instances with different auth levels:
 *   1. App JWT to fetch installation metadata (`account`)
 *   2. Installation token to list repositories
 *
 * Callers should treat a thrown error as "GitHub is unreachable or this
 * installation no longer exists" and translate to a user-friendly message
 * before forwarding to the frontend.
 *
 * Pagination: `GET /installation/repositories` is paginated (max 100 per
 * page). We fetch pages until GitHub signals no more results (page returns
 * fewer than per_page items).
 */
export async function getInstallation(installationId: number): Promise<GitHubInstallation> {
  const now = Date.now()
  const cached = _installationCacheMap.get(installationId)
  if (cached && cached.expiresAt > now) {
    return cached.data
  }

  // Use App-level auth for installation metadata — this endpoint
  // (`GET /app/installations/:id`) requires a GitHub App JWT.
  const appOctokit = await octokitWithAppAuth()
  const { data: install } = await appOctokit.rest.apps.getInstallation({ installation_id: installationId })

  const accountRaw = install.account
  const account: GitHubAccount = {
    login: accountRaw ? ('login' in accountRaw && accountRaw.login ? accountRaw.login : 'unknown') : 'unknown',
    avatarUrl: accountRaw
      ? ('avatar_url' in accountRaw && accountRaw.avatar_url ? accountRaw.avatar_url : '')
      : '',
    type: install.target_type === 'Organization' ? 'Organization' : 'User',
  }

  // Use installation-token auth for the repo list — `GET
  // /installation/repositories` requires the installation access token.
  const instOctokit = await getInstallationOctokit(installationId)

  // List all accessible repositories (paginated manually).
  //
  // We avoid `octokit.paginate()` here because the
  // `listReposAccessibleToInstallation` endpoint returns a
  // `{ total_count, repositories }` envelope rather than a plain array —
  // the paginate plugin's type inference for this envelope shape differs
  // across octokit versions and causes TypeScript to disagree about
  // `response.data.repositories`. A manual page loop is stable and clear.
  const repos: GitHubRepository[] = []
  let page = 1
  while (true) {
    const { data } = await instOctokit.rest.apps.listReposAccessibleToInstallation({
      per_page: 100,
      page,
    })
    const rawRepos = (
      data as unknown as {
        repositories: Array<{
          owner: { login: string; avatar_url: string } | null
          name: string
          html_url: string
        }>
      }
    ).repositories ?? []
    for (const repo of rawRepos) {
      repos.push({
        owner: repo.owner?.login ?? account.login,
        name: repo.name,
        ownerAvatarUrl: repo.owner?.avatar_url ?? account.avatarUrl,
        htmlUrl: repo.html_url,
      })
    }
    // Stop when the page is shorter than per_page (last page).
    if (rawRepos.length < 100) break
    page++
  }

  const permissions: Record<string, string> = {}
  for (const [k, v] of Object.entries(install.permissions ?? {})) if (typeof v === 'string') permissions[k] = v
  const result: GitHubInstallation = { account, repos, permissions }
  // Evict stale entries before writing so the Map stays bounded.
  evictExpiredInstallationEntries(now)
  _installationCacheMap.set(installationId, { data: result, expiresAt: now + INSTALLATION_CACHE_TTL_MS })
  return result
}

/**
 * List the repositories accessible to an installation. Thin
 * convenience wrapper around `getInstallation` — returns the `repos`
 * array only. Call sites that need both account + repos should use
 * `getInstallation` directly to avoid a double fetch.
 */
export async function listRepositories(installationId: number): Promise<GitHubRepository[]> {
  const { repos } = await getInstallation(installationId)
  return repos
}

// ── Check Run API ─────────────────────────────────────────────────────

/**
 * Neutral shape of a Check Run action button as it crosses the SDK
 * boundary. Mirrors the GitHub `actions[]` entry the Octokit call
 * expects, but exposed under a vendor-neutral name so reporter
 * callers don't import an Octokit type.
 *
 * `label` is the customer-facing button text — vendor-neutral
 * ("Re-run failed only", "Re-run all"). `identifier`
 * is the opaque routing key GitHub echoes back on the
 * `check_run.requested_action` webhook; the webhook branch matches
 * on this identifier to pick the re-run mode.
 *
 * `description` is shown beside the button on the Check Run page.
 * GitHub caps it at 40 chars — we keep ours short. */
export interface CheckRunAction {
  /** Stable routing key — echoed back verbatim on the webhook event. */
  identifier: string
  /** Customer-facing button text (≤ 20 chars per GitHub). */
  label: string
  /** Customer-facing button hover text (≤ 40 chars per GitHub). */
  description: string
}

/**
 * Subset of the GitHub Check Run create body the reporter populates.
 * Provider-agnostic typing — `conclusion`'s union is named here
 * rather than imported from Octokit so the reporter never reaches
 * across the SDK boundary.
 */
export interface CreateCheckRunInput {
  /** `{owner}/{repo}` slug. */
  repoFullName: string
  /** Commit SHA the Check Run anchors to (PR head sha). */
  headSha: string
  /** Display name shown under the PR's "Checks" tab. */
  name: string
  /** Always `in_progress` at create time — terminal status arrives
   * later via `updateCheckRun`. */
  status: 'in_progress'
  /** Deep-link to the OttoTester run detail page (Check Run's
   * "Details" button targets this). */
  detailsUrl: string
  /** Stable id we stamp so the `check_run.requested_action` webhook
   * can route back to our run. We use the OttoTester run id. */
  externalId: string
  /** Initial body shown on the Check Run page. */
  output: { title: string; summary: string }
}

/**
 * Subset of the GitHub Check Run update body the reporter populates
 * at terminal. `status` is always `'completed'` here; the union on
 * `conclusion` is what the reporter selects based on run outcome.
 */
export interface UpdateCheckRunInput {
  /** `{owner}/{repo}` slug. */
  repoFullName: string
  /** Numeric Check Run id returned by `createCheckRun`. */
  checkRunId: number
  status: 'completed'
  /** Per the GitHub Check Run schema. We use four of the supported
   * values; `'neutral'` / `'action_required'` / `'skipped'` /
   * `'stale'` are not produced by OttoTester runs. */
  conclusion: 'success' | 'failure' | 'cancelled' | 'timed_out'
  /** Terminal body shown on the Check Run page. */
  output: { title: string; summary: string }
  /** Action buttons shown on the Check Run page — present on
   * failure, absent on success. GitHub caps `actions` at 3. */
  actions?: CheckRunAction[]
}

/** Maximum number of attempts (including the first) before giving up
 * on a Check Run API call. The rule is "up to 3 retries with
 * exponential backoff (1s, 2s, 4s)". One initial attempt + three
 * retries = four total. 4xx responses are non-retriable and fail
 * fast on the first try. */
const CHECK_RUN_MAX_ATTEMPTS = 4

/** Backoff in ms BEFORE each retry. With MAX_ATTEMPTS=4, the retry
 * loop sleeps `CHECK_RUN_BACKOFF_MS[attempt - 1]` after attempts 1
 * through 3, producing the (1s, 2s, 4s) sequence between
 * the four total attempts. Kept as an array so tweaking the curve is
 * a single-line edit. */
const CHECK_RUN_BACKOFF_MS = [1_000, 2_000, 4_000]

/** True for HTTP statuses the GitHub Check Run API treats as
 * transient. 5xx is provider-side; 429 is rate-limit. Anything else
 * — including auth failures and validation errors — is non-retriable
 * and aborts the call. */
function isTransientHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600)
}

/** Small sleep helper used by the retry loop. Plain Promise so tests
 * can fake-time the delays. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Parse `{owner}/{repo}` into its two parts. Throws if the slug is
 * malformed — caller catches and logs so the Check Run reporter can
 * skip the post without throwing into the run pipeline. */
function splitRepoFullName(repoFullName: string): { owner: string; repo: string } {
  const idx = repoFullName.indexOf('/')
  if (idx <= 0 || idx >= repoFullName.length - 1) {
    throw new Error(`malformed repository slug "${repoFullName}" (expected "owner/repo")`)
  }
  return { owner: repoFullName.slice(0, idx), repo: repoFullName.slice(idx + 1) }
}

/**
 * POST a Check Run to the provider for the given installation.
 *
 * Returns the numeric Check Run id assigned by the provider on
 * success — the reporter persists this on `TestRun.externalCheckRunId`
 * so the terminal PATCH and the `requested_action` webhook can find
 * the same Check Run later.
 *
 * Retry policy: up to 3 total attempts (1s, 2s backoff) on 5xx and
 * 429 responses. 4xx responses log and abort (non-retriable). The
 * caller treats a thrown error as "Check Run not created" and logs
 * — the run pipeline itself is unaffected.
 */
export async function createCheckRun(
  installationId: number,
  input: CreateCheckRunInput,
): Promise<number> {
  const { owner, repo } = splitRepoFullName(input.repoFullName)
  const octokit = await getInstallationOctokit(installationId)
  let lastErr: unknown
  for (let attempt = 1; attempt <= CHECK_RUN_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await octokit.rest.checks.create({
        owner,
        repo,
        name: input.name,
        head_sha: input.headSha,
        status: input.status,
        details_url: input.detailsUrl,
        external_id: input.externalId,
        output: { title: input.output.title, summary: input.output.summary },
      })
      const id = (response.data as { id?: number }).id
      if (typeof id !== 'number') {
        throw new Error('GitHub create-check-run response missing numeric id')
      }
      return id
    } catch (err) {
      lastErr = err
      const status = (err as { status?: number }).status
      if (typeof status === 'number' && !isTransientHttpStatus(status)) {
        // Non-retriable — fail fast so the reporter logs and moves on.
        throw err
      }
      if (attempt < CHECK_RUN_MAX_ATTEMPTS) {
        await delay(CHECK_RUN_BACKOFF_MS[attempt - 1])
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/**
 * PATCH an existing Check Run to its terminal conclusion.
 *
 * Same retry policy as `createCheckRun` — up to 3 total attempts on
 * transient statuses, fail-fast on 4xx. Returns nothing on success;
 * the reporter treats a thrown error as "PATCH did not land" and
 * logs — the run's persisted state is unaffected.
 */
export async function updateCheckRun(
  installationId: number,
  input: UpdateCheckRunInput,
): Promise<void> {
  const { owner, repo } = splitRepoFullName(input.repoFullName)
  const octokit = await getInstallationOctokit(installationId)
  let lastErr: unknown
  for (let attempt = 1; attempt <= CHECK_RUN_MAX_ATTEMPTS; attempt++) {
    try {
      await octokit.rest.checks.update({
        owner,
        repo,
        check_run_id: input.checkRunId,
        status: input.status,
        conclusion: input.conclusion,
        output: { title: input.output.title, summary: input.output.summary },
        ...(input.actions ? { actions: input.actions } : {}),
      })
      return
    } catch (err) {
      lastErr = err
      const status = (err as { status?: number }).status
      if (typeof status === 'number' && !isTransientHttpStatus(status)) {
        throw err
      }
      if (attempt < CHECK_RUN_MAX_ATTEMPTS) {
        await delay(CHECK_RUN_BACKOFF_MS[attempt - 1])
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}
