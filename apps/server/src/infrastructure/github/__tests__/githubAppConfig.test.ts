/**
 * GitHub App config reader — env-var presence detection, base64 key
 * decoding, and install-URL construction.
 */
import { afterEach, beforeEach, describe, it, expect } from 'vitest'

import {
  isGitHubAppConfigured,
  getGitHubAppConfig,
  buildInstallUrl,
  buildAuthorizeUrl,
  githubInstallCheckWarning,
} from '../githubAppConfig.js'

describe('githubInstallCheckWarning', () => {
  const app = {
    GITHUB_APP_ID: '3775992',
    GITHUB_APP_SLUG: 'ottotester-dev',
    GITHUB_APP_PRIVATE_KEY: 'cGVt',
    GITHUB_APP_WEBHOOK_SECRET: 'whsec',
  }

  it('says nothing when there is no GitHub App, since GitHub is not offered', () => {
    expect(githubInstallCheckWarning({})).toBeNull()
  })

  it('says nothing when both client settings are set', () => {
    expect(githubInstallCheckWarning({ ...app, GITHUB_APP_CLIENT_ID: 'Iv1.abc', GITHUB_APP_CLIENT_SECRET: 's' })).toBeNull()
  })

  it('warns, naming both settings and the Callback URL, when neither is set', () => {
    const warning = githubInstallCheckWarning(app)
    expect(warning).toContain('GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET are not set')
    expect(warning).toContain('/api/integrations/github/authorized')
  })

  it('warns, naming the missing one, when only one is set', () => {
    expect(githubInstallCheckWarning({ ...app, GITHUB_APP_CLIENT_ID: 'Iv1.abc' }))
      .toContain('GITHUB_APP_CLIENT_SECRET is not set')
  })
})

describe('buildAuthorizeUrl', () => {
  it("starts GitHub's sign-in with the client id, the return address and the state", () => {
    const url = new URL(buildAuthorizeUrl('Iv1.abc', 'https://app.example.test/api/integrations/github/authorized', 'st.ate'))
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe('Iv1.abc')
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.test/api/integrations/github/authorized')
    expect(url.searchParams.get('state')).toBe('st.ate')
  })
})

const VARS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
] as const

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\n'

const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const v of VARS) saved[v] = process.env[v]
})

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v]
    else process.env[v] = saved[v]
  }
})

function setAll() {
  process.env.GITHUB_APP_ID = '3775992'
  process.env.GITHUB_APP_SLUG = 'ottotester-dev'
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from(PEM).toString('base64')
  process.env.GITHUB_APP_WEBHOOK_SECRET = 'whsec'
}

describe('isGitHubAppConfigured', () => {
  it('is true only when all four vars are present', () => {
    setAll()
    expect(isGitHubAppConfigured()).toBe(true)
    delete process.env.GITHUB_APP_WEBHOOK_SECRET
    expect(isGitHubAppConfigured()).toBe(false)
  })

  it('is false when a var is blank/whitespace', () => {
    setAll()
    process.env.GITHUB_APP_ID = '   '
    expect(isGitHubAppConfigured()).toBe(false)
  })
})

describe('getGitHubAppConfig', () => {
  it('throws when the config is incomplete', () => {
    for (const v of VARS) delete process.env[v]
    expect(() => getGitHubAppConfig()).toThrow(/not configured/i)
  })

  it('returns the config with the private key base64-decoded to PEM', () => {
    setAll()
    const cfg = getGitHubAppConfig()
    expect(cfg.appId).toBe('3775992')
    expect(cfg.slug).toBe('ottotester-dev')
    expect(cfg.webhookSecret).toBe('whsec')
    // The env var holds base64; the resolved config holds the PEM.
    expect(cfg.privateKey).toBe(PEM)
  })
})

describe('buildInstallUrl', () => {
  it('targets the App slug and carries the workspace id as state', () => {
    const url = new URL(buildInstallUrl('ottotester-dev', 'ws-42'))
    expect(url.hostname).toBe('github.com')
    expect(url.pathname).toBe('/apps/ottotester-dev/installations/new')
    expect(url.searchParams.get('state')).toBe('ws-42')
  })
})
