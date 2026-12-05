/**
 * GET /api/public-settings — the signed-out facts signup reads, and the
 * signup agreement record that depends on the same settings.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const recordConsent = vi.fn()
const hasAnyAccount = vi.fn()

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-1', email: 'new@example.com', name: 'New Person' } as Request['user']
    next()
  },
}))
vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  hasAnyAccount: () => hasAnyAccount(),
}))
vi.mock('@server/domain/users/termsConsentRepository.js', () => ({
  recordConsent: (...args: unknown[]) => recordConsent(...args),
}))
// Invite-wins returns before provisioning, which keeps this test to the
// agreement record alone.
vi.mock('@server/domain/orgs/invitationRepository.js', () => ({
  hasPendingInvitation: async () => true,
}))
vi.mock('@server/application/provisioning/index.js', () => ({
  provisionPersonalOrg: vi.fn(),
}))

import publicSettingsRouter from '@server/routes/publicSettings.js'
import onboardingRouter from '@server/routes/onboarding.js'

const KEYS = [
  'TERMS_URL',
  'PRIVACY_URL',
  'EMAIL_PROVIDER',
  'EMAIL_FROM',
  'INITIAL_SUPERADMINS',
  'DEFAULT_MODEL',
  'OPENAI_MODEL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'MICROSOFT_CLIENT_ID',
  'MICROSOFT_CLIENT_SECRET',
] as const
const saved: Record<string, string | undefined> = {}
let url = ''
let close: () => Promise<void> = async () => {}

beforeEach(async () => {
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  process.env.EMAIL_PROVIDER = 'none'
  recordConsent.mockReset()
  // An install that already has accounts, unless a test says otherwise.
  hasAnyAccount.mockReset().mockResolvedValue(true)
  const app: Express = express()
  app.use('/api/public-settings', publicSettingsRouter)
  app.use('/api/onboarding', onboardingRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => new Promise((resolve) => server.close(() => resolve()))
})

afterEach(async () => {
  await close()
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('GET /api/public-settings', () => {
  it('returns no pages, and email off, when nothing is set', async () => {
    const res = await fetch(`${url}/api/public-settings`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ email: { enabled: false }, signInProviders: [] })
  })

  it('returns only the pages that are set, and nothing else', async () => {
    process.env.TERMS_URL = 'https://example.com/terms'
    const res = await fetch(`${url}/api/public-settings`)
    expect(await res.json()).toEqual({
      termsUrl: 'https://example.com/terms',
      email: { enabled: false },
      signInProviders: [],
    })
  })

  it('names no sender when email is off, even with EMAIL_FROM set', async () => {
    process.env.EMAIL_FROM = 'Acme Tests <tests@acme.test>'
    const res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).email).toEqual({ enabled: false })
  })

  it('names the sender when email is on', async () => {
    process.env.EMAIL_PROVIDER = 'smtp'
    process.env.EMAIL_FROM = 'Acme Tests <tests@acme.test>'
    const res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).email).toEqual({
      enabled: true,
      sender: { name: 'Acme Tests', address: 'tests@acme.test' },
    })
  })

  it('lists the sign-in providers that have both an ID and a secret, in page order', async () => {
    process.env.MICROSOFT_CLIENT_ID = 'ms-id'
    process.env.MICROSOFT_CLIENT_SECRET = 'ms-secret'
    process.env.GOOGLE_CLIENT_ID = 'g-id'
    process.env.GOOGLE_CLIENT_SECRET = 'g-secret'
    process.env.GITHUB_CLIENT_ID = 'gh-id'
    const res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).signInProviders).toEqual(['google', 'microsoft'])
  })

  it('lists none when the settings are empty, as an installed copy passes them', async () => {
    for (const k of ['GOOGLE', 'GITHUB', 'MICROSOFT']) {
      process.env[`${k}_CLIENT_ID`] = ''
      process.env[`${k}_CLIENT_SECRET`] = ''
    }
    const res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).signInProviders).toEqual([])
  })
})

describe('GET /api/public-settings on an install with no accounts', () => {
  beforeEach(() => {
    hasAnyAccount.mockResolvedValue(false)
  })

  it('says the first account becomes the admin, and names the AI company', async () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-5.4-mini'
    const res = await fetch(`${url}/api/public-settings`)
    expect(await res.json()).toEqual({
      email: { enabled: false },
      signInProviders: [],
      firstAccount: { becomesAdmin: true, supplierName: 'OpenAI' },
    })
  })

  it('names OttoCloud the way the rest of the app does', async () => {
    process.env.DEFAULT_MODEL = 'ottocloud:gpt-5.4-mini'
    const res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).firstAccount).toEqual({ becomesAdmin: true, supplierName: 'OttoCloud' })
  })

  it('says the first account is not the admin when INITIAL_SUPERADMINS names someone', async () => {
    process.env.DEFAULT_MODEL = 'anthropic:claude-sonnet-4-5'
    process.env.INITIAL_SUPERADMINS = 'owner@example.com'
    const res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).firstAccount).toEqual({ becomesAdmin: false, supplierName: 'Anthropic' })
  })

  it('leaves the company out when the default model is unset or unknown', async () => {
    let res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).firstAccount).toEqual({ becomesAdmin: true })

    process.env.DEFAULT_MODEL = 'nobody:some-model'
    res = await fetch(`${url}/api/public-settings`)
    expect((await res.json()).firstAccount).toEqual({ becomesAdmin: true })
  })

  it('leaves firstAccount out when the account check fails, and still answers', async () => {
    hasAnyAccount.mockRejectedValue(new Error('database down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await fetch(`${url}/api/public-settings`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ email: { enabled: false }, signInProviders: [] })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('POST /api/onboarding/resolve agreement record', () => {
  it('records no agreement when no pages are set', async () => {
    const res = await fetch(`${url}/api/onboarding/resolve`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(recordConsent).not.toHaveBeenCalled()
  })

  it('records agreement when a page is set', async () => {
    process.env.PRIVACY_URL = 'https://example.com/privacy'
    const res = await fetch(`${url}/api/onboarding/resolve`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(recordConsent).toHaveBeenCalledWith('u-1', expect.any(String))
  })
})
