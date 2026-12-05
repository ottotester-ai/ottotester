/**
 * Which Google, GitHub and Microsoft sign-ins the server turns on. The sign-in
 * setup and the sign-in page both read this, so these pin the one answer.
 */
import { describe, it, expect } from 'vitest'

import { enabledSocialProviders, socialProvidersFromEnv } from '@server/infrastructure/auth/socialProviders.js'

describe('socialProvidersFromEnv', () => {
  it('turns on nothing when the settings are empty, as an installed copy passes them', () => {
    const env = {
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      MICROSOFT_CLIENT_ID: '',
      MICROSOFT_CLIENT_SECRET: '',
      MICROSOFT_TENANT_ID: '',
    }
    expect(socialProvidersFromEnv(env)).toEqual({})
    expect(enabledSocialProviders(env)).toEqual([])
  })

  it('needs both the ID and the secret', () => {
    expect(socialProvidersFromEnv({ GOOGLE_CLIENT_ID: 'g-id' })).toEqual({})
    expect(socialProvidersFromEnv({ GITHUB_CLIENT_SECRET: 'gh-secret' })).toEqual({})
  })

  it('gives Microsoft any account type unless a tenant is set', () => {
    const env = { MICROSOFT_CLIENT_ID: 'ms-id', MICROSOFT_CLIENT_SECRET: 'ms-secret' }
    // The options type also allows a function; this file always builds the object.
    const tenant = (e: NodeJS.ProcessEnv) =>
      (socialProvidersFromEnv(e).microsoft as { tenantId?: string } | undefined)?.tenantId
    expect(tenant(env)).toBe('common')
    expect(tenant({ ...env, MICROSOFT_TENANT_ID: 'organizations' })).toBe('organizations')
  })

  it('lists exactly the providers it turns on, in page order', () => {
    const env = {
      MICROSOFT_CLIENT_ID: 'ms-id',
      MICROSOFT_CLIENT_SECRET: 'ms-secret',
      GITHUB_CLIENT_ID: 'gh-id',
      GITHUB_CLIENT_SECRET: 'gh-secret',
    }
    expect(Object.keys(socialProvidersFromEnv(env)).sort()).toEqual(['github', 'microsoft'])
    expect(enabledSocialProviders(env)).toEqual(['github', 'microsoft'])
  })
})
