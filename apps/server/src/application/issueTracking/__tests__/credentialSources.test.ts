/**
 * The workspace GitHub App sign-in source: a fresh install token on every
 * call, the install's Issues permission, and "not installed" when there is
 * no install to sign in with.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  configured: vi.fn(),
  findIntegration: vi.fn(),
  getInstallation: vi.fn(),
  mint: vi.fn(),
}))
vi.mock('@server/infrastructure/github/index.js', () => ({
  isGitHubAppConfigured: h.configured,
  getInstallation: h.getInstallation,
  mintInstallationToken: h.mint,
}))
vi.mock('@server/domain/ci/integrations/index.js', () => ({ findOneByWorkspaceAndProvider: h.findIntegration }))

const { credentialsFromSource } = await import('../credentialSources.js')
const { SignInUnavailableError } = await import('@server/infrastructure/issueTracking/inbound.js')

beforeEach(() => {
  vi.clearAllMocks()
  h.configured.mockReturnValue(true)
  h.findIntegration.mockResolvedValue({ providerConfig: { installationId: 42, accountLogin: 'acme' } })
  h.getInstallation.mockResolvedValue({ account: { login: 'acme' }, repos: [], permissions: { issues: 'read' } })
  h.mint.mockResolvedValue('ghs_fresh')
})

describe('workspace-github-app', () => {
  it('gives a fresh install token, the account and the Issues permission', async () => {
    expect(await credentialsFromSource('workspace-github-app', 'ws1')).toEqual({ token: 'ghs_fresh', installationId: '42', account: 'acme', issuesPermission: 'read' })
    expect(h.findIntegration).toHaveBeenCalledWith('ws1', 'github')
    expect(h.mint).toHaveBeenCalledWith(42)
  })

  it('reports an install with no Issues permission as such, for the adapter to refuse', async () => {
    h.getInstallation.mockResolvedValue({ account: { login: 'acme' }, repos: [], permissions: { checks: 'write' } })
    expect((await credentialsFromSource('workspace-github-app', 'ws1')).issuesPermission).toBe('none')
  })

  it.each([
    ['the App is not set up on this server', () => h.configured.mockReturnValue(false), undefined],
    ['the workspace never installed it', () => h.findIntegration.mockResolvedValue(null), undefined],
    ['it was removed on GitHub', () => h.getInstallation.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 })), 'acme'],
  ])('says "not installed" when %s', async (_label, arrange, subject) => {
    arrange()
    const err = await credentialsFromSource('workspace-github-app', 'ws1').catch((e) => e)
    expect(err).toBeInstanceOf(SignInUnavailableError)
    expect(err.subject).toBe(subject)
    expect(h.mint).not.toHaveBeenCalled()
  })

  it('passes other GitHub failures through, so they are retried', async () => {
    const { classifyGitHubError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.getInstallation.mockRejectedValue(Object.assign(new Error('boom'), { status: 502 }))
    const err = await credentialsFromSource('workspace-github-app', 'ws1').catch((e) => e)
    expect(classifyGitHubError(err)).toMatchObject({ kind: 'unreachable', permanent: false })
  })

  // The install lookup and the token mint go through GitHub's SDK, whose
  // errors carry the headers on `response`; a rate limit there must read
  // as one, with GitHub's reset time.
  it.each([
    ['the install lookup', () => h.getInstallation],
    ['the token mint', () => h.mint],
  ])('reads a rate limit during %s as a pause until the reset time', async (_label, call) => {
    const { classifyGitHubError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    const reset = Math.ceil(Date.now() / 1000) + 900
    call().mockRejectedValue(Object.assign(new Error('API rate limit exceeded'), {
      status: 403, response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
    }))
    const err = await credentialsFromSource('workspace-github-app', 'ws1').catch((e) => e)
    const classified = classifyGitHubError(err)
    expect(classified).toMatchObject({ kind: 'rate_limited', permanent: false })
    expect(classified.retryAt?.getTime()).toBe(reset * 1000)
  })

  it('refuses a source nobody knows', async () => {
    await expect(credentialsFromSource('nope', 'ws1')).rejects.toThrow(/unknown credential source/)
  })
})
