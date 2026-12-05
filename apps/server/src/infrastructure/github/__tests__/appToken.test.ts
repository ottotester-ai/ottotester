/**
 * Unit tests for the installation-token caching layer.
 *
 * `@octokit/auth-app` is mocked at the module boundary — the real
 * crypto is not exercised here (that lives upstream in octokit's own
 * test suite). What we test is the CACHING behavior: tokens are reused
 * before expiry and re-minted after expiry.
 *
 * Env vars are snapshotted + restored around each test so config
 * doesn't leak between tests. The `_caches` handle is used to reset
 * the installation-token cache state before each test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock @octokit/auth-app BEFORE importing the module under test so
// Vitest's ESM factory runs first. `createAppAuth` always returns
// `mockAuth` which individual tests override per call.
const mockAuth = vi.fn()
vi.mock('@octokit/auth-app', () => ({
  createAppAuth: vi.fn(() => mockAuth),
}))

import { mintInstallationToken, _caches } from '../appToken.js'

const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
] as const

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  vi.clearAllMocks()

  // Reset the installation-token cache between tests via the test handle.
  _caches.installationTokens.clear()

  // Set env vars so getGitHubAppConfig() doesn't throw.
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.GITHUB_APP_ID = '111'
  process.env.GITHUB_APP_SLUG = 'test-app'
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from('fake-pem').toString('base64')
  process.env.GITHUB_APP_WEBHOOK_SECRET = 'secret'
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('mintInstallationToken', () => {
  it('calls octokit auth once and returns the token', async () => {
    mockAuth.mockResolvedValueOnce({ token: 'inst-token-1', expiresAt: null })
    const tok = await mintInstallationToken(42)
    expect(tok).toBe('inst-token-1')
    expect(mockAuth).toHaveBeenCalledTimes(1)
    expect(mockAuth).toHaveBeenCalledWith({ type: 'installation', installationId: 42 })
  })

  it('returns the cached token when called again before expiry', async () => {
    // First call — sets up the cache.
    mockAuth.mockResolvedValueOnce({
      token: 'inst-token-cached',
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(), // 30 min from now
    })
    await mintInstallationToken(7)
    // Second call — should hit cache, not call auth again.
    const tok = await mintInstallationToken(7)
    expect(tok).toBe('inst-token-cached')
    expect(mockAuth).toHaveBeenCalledTimes(1) // only once
  })

  it('re-mints when the cached token is within the refresh buffer', async () => {
    // Inject a nearly-expired entry into the cache (5 s until expiry,
    // which is within the 60 s refresh buffer).
    _caches.installationTokens.set(99, {
      token: 'stale-token',
      expiresAt: Date.now() + 5_000,
    })
    mockAuth.mockResolvedValueOnce({ token: 'fresh-token', expiresAt: null })
    const tok = await mintInstallationToken(99)
    expect(tok).toBe('fresh-token')
    expect(mockAuth).toHaveBeenCalledTimes(1)
  })

  it('caches tokens per installationId independently', async () => {
    mockAuth
      .mockResolvedValueOnce({ token: 'tok-a', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
      .mockResolvedValueOnce({ token: 'tok-b', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })

    const a = await mintInstallationToken(1)
    const b = await mintInstallationToken(2)
    expect(a).toBe('tok-a')
    expect(b).toBe('tok-b')
    expect(mockAuth).toHaveBeenCalledTimes(2)

    // A second request for installation 1 should reuse its cache entry.
    const a2 = await mintInstallationToken(1)
    expect(a2).toBe('tok-a')
    expect(mockAuth).toHaveBeenCalledTimes(2) // still 2
  })
})
