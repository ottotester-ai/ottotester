/**
 * Unit tests for the GitHub API client wrapper.
 *
 * Both `@octokit/rest` and `@octokit/auth-app` are mocked at the
 * module boundary so no real HTTPS calls are made. Tests verify:
 *
 *   - Cache hit: `getInstallation` returns the cached result on a
 *     second call within the 5-minute TTL window without re-fetching.
 *   - Cache miss after expiry: expired entries are re-fetched.
 *   - Stale eviction: expired entries are removed from the Map
 *     before a fresh entry is written.
 *   - Pagination: calls `listReposAccessibleToInstallation` multiple
 *     times when the first page is full (100 items).
 *
 * `vi.hoisted` is used to define mock variables before the `vi.mock`
 * factories run (factories are hoisted to the top of the file by
 * Vitest's transform, so a normal `const` would be uninitialized).
 *
 * Env vars are snapshotted + restored to prevent config leaking.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Hoisted mock state ─────────────────────────────────────────────────
// Must be declared with vi.hoisted() so they exist when vi.mock()
// factories execute (which Vitest hoists ABOVE the const declarations).

const hoisted = vi.hoisted(() => {
  const mockGetInstallation = vi.fn()
  const mockListRepos = vi.fn()
  const mockCreateAppAuth = vi.fn()
  return { mockGetInstallation, mockListRepos, mockCreateAppAuth }
})

// ── Module mocks ───────────────────────────────────────────────────────

vi.mock('@octokit/auth-app', () => ({
  createAppAuth: hoisted.mockCreateAppAuth,
}))

vi.mock('@octokit/rest', () => {
  // The Octokit constructor mock is defined inline so it's available
  // on every `new Octokit(...)` call. We reference the hoisted mock
  // functions so individual tests can change their behavior.
  //
  // IMPORTANT: `mockImplementation` must receive a regular `function`,
  // not an arrow function — arrow functions cannot be called with `new`
  // and Vitest will throw "is not a constructor". The `function` keyword
  // is required here even though the rest of the file uses arrow fns.
  // eslint-disable-next-line prefer-arrow-callback
  const OctokitMock = vi.fn().mockImplementation(function () {
    return {
      rest: {
        apps: {
          getInstallation: hoisted.mockGetInstallation,
          listReposAccessibleToInstallation: hoisted.mockListRepos,
        },
      },
    }
  })
  return { Octokit: OctokitMock }
})

vi.mock('../appToken.js', () => ({
  mintInstallationToken: vi.fn().mockResolvedValue('inst-token'),
}))

import { getInstallation, listRepositories, _caches } from '../githubApiClient.js'

// ── Env setup ─────────────────────────────────────────────────────────

const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
] as const

const savedEnv: Record<string, string | undefined> = {}

const MOCK_ACCOUNT = {
  login: 'test-org',
  avatarUrl: 'https://avatars.example.com/test-org',
  type: 'Organization' as const,
}

const MOCK_INSTALLATION_DATA = {
  account: MOCK_ACCOUNT,
  repos: [
    {
      owner: 'test-org',
      name: 'app',
      ownerAvatarUrl: 'https://avatars.example.com/test-org',
      htmlUrl: 'https://github.com/test-org/app',
    },
  ],
  // What the install may do, read from GitHub's install record.
  permissions: { checks: 'write', issues: 'read' },
}

/** Set up the two mock calls `getInstallation` makes. */
function setupMocks() {
  hoisted.mockGetInstallation.mockResolvedValue({
    data: {
      account: { login: 'test-org', avatar_url: 'https://avatars.example.com/test-org' },
      target_type: 'Organization',
      permissions: { checks: 'write', issues: 'read' },
    },
  })
  hoisted.mockListRepos.mockResolvedValue({
    data: {
      repositories: [
        {
          owner: { login: 'test-org', avatar_url: 'https://avatars.example.com/test-org' },
          name: 'app',
          html_url: 'https://github.com/test-org/app',
        },
      ],
    },
  })
}

beforeEach(() => {
  // Reset mock call history (not implementations — vi.clearAllMocks
  // would wipe mockImplementation on the Octokit constructor mock,
  // causing `new Octokit()` to fail on subsequent test runs).
  hoisted.mockGetInstallation.mockReset()
  hoisted.mockListRepos.mockReset()
  hoisted.mockCreateAppAuth.mockReset()
  _caches.clearInstallationCache()

  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.GITHUB_APP_ID = '111'
  process.env.GITHUB_APP_SLUG = 'test-app'
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from('fake-pem').toString('base64')
  process.env.GITHUB_APP_WEBHOOK_SECRET = 'secret'

  // Default: createAppAuth returns an auth fn that resolves with a
  // fake App JWT token so `octokitWithAppAuth()` can complete.
  hoisted.mockCreateAppAuth.mockReturnValue(
    vi.fn().mockResolvedValue({ token: 'fake-app-jwt' }),
  )
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('getInstallation', () => {
  it('fetches and returns normalized installation data', async () => {
    setupMocks()
    const result = await getInstallation(42)
    expect(result).toEqual(MOCK_INSTALLATION_DATA)
  })

  it('returns cached data on a second call within the TTL', async () => {
    setupMocks()
    await getInstallation(42)
    // Reset call history of the fetch mocks so we can assert they're
    // not called again on the cache-hit path. DO NOT reset the Octokit
    // constructor mock — it needs its implementation to remain intact.
    hoisted.mockGetInstallation.mockReset()
    hoisted.mockListRepos.mockReset()

    const result2 = await getInstallation(42)
    expect(result2).toEqual(MOCK_INSTALLATION_DATA)
    expect(hoisted.mockGetInstallation).not.toHaveBeenCalled()
    expect(hoisted.mockListRepos).not.toHaveBeenCalled()
  })

  it('re-fetches when the cache entry has expired', async () => {
    setupMocks()
    // Inject a stale entry (expired 1 ms ago).
    _caches.installationCache.set(42, {
      data: { account: { login: 'old', avatarUrl: '', type: 'User' }, repos: [], permissions: {} },
      expiresAt: Date.now() - 1,
    })

    const result = await getInstallation(42)
    expect(result).toEqual(MOCK_INSTALLATION_DATA)
    expect(hoisted.mockGetInstallation).toHaveBeenCalledTimes(1)
  })

  it('evicts stale entries before writing a new cache entry', async () => {
    setupMocks()
    // Inject a stale entry for a DIFFERENT installation.
    _caches.installationCache.set(99, {
      data: { account: { login: 'stale', avatarUrl: '', type: 'User' }, repos: [], permissions: {} },
      expiresAt: Date.now() - 1,
    })
    expect(_caches.installationCache.size).toBe(1)

    await getInstallation(42)

    // Stale entry for 99 evicted; only 42 remains.
    expect(_caches.installationCache.has(99)).toBe(false)
    expect(_caches.installationCache.has(42)).toBe(true)
    expect(_caches.installationCache.size).toBe(1)
  })

  it('paginates when the first page is full (100 repos)', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      owner: { login: 'test-org', avatar_url: 'https://avatars.example.com/test-org' },
      name: `repo-${i}`,
      html_url: `https://github.com/test-org/repo-${i}`,
    }))
    const lastPage = [
      {
        owner: { login: 'test-org', avatar_url: 'https://avatars.example.com/test-org' },
        name: 'repo-last',
        html_url: 'https://github.com/test-org/repo-last',
      },
    ]

    hoisted.mockGetInstallation.mockResolvedValue({
      data: {
        account: { login: 'test-org', avatar_url: 'https://avatars.example.com/test-org' },
        target_type: 'Organization',
      },
    })
    hoisted.mockListRepos
      .mockResolvedValueOnce({ data: { repositories: fullPage } })
      .mockResolvedValueOnce({ data: { repositories: lastPage } })

    const result = await getInstallation(7)
    expect(result.repos).toHaveLength(101)
    expect(hoisted.mockListRepos).toHaveBeenCalledTimes(2)
    expect(hoisted.mockListRepos).toHaveBeenNthCalledWith(1, { per_page: 100, page: 1 })
    expect(hoisted.mockListRepos).toHaveBeenNthCalledWith(2, { per_page: 100, page: 2 })
  })
})

describe('listRepositories', () => {
  it('returns just the repos array from getInstallation', async () => {
    setupMocks()
    const repos = await listRepositories(42)
    expect(repos).toEqual(MOCK_INSTALLATION_DATA.repos)
  })
})
