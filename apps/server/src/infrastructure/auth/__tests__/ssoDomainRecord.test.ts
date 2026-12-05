/**
 * The single sign-on domain record: the name the Single sign-on screen
 * shows is the name the sign-on plugin looks up.
 *
 * The screen builds the record's name from `ssoDomainRecordName`, and the
 * server hands the plugin the same prefix. This runs the plugin itself,
 * on an in-memory database, through its own two calls: hand out the
 * value, then check the record. DNS is answered here, so the test sees
 * exactly which name the plugin asked for, and whether the value the
 * screen shows passes.
 *
 * A source check keeps the server's real settings tied to the shared
 * prefix: the plugin in this test is configured the way `betterAuth.ts`
 * configures it only while that file passes `SSO_DOMAIN_RECORD_PREFIX`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import dnsPromises from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { sso } from '@better-auth/sso'
import { SSO_DOMAIN_RECORD_PREFIX, ssoDomainRecordName } from '@ottotester/shared-types'

const PROVIDER_ID = 'org-6731f0c2a9e4'
const DOMAIN = 'acme.example'

type Db = Record<string, Record<string, unknown>[]>

/** A plugin set up the way the server sets it up, on an in-memory
 * database, with one signed-in user who owns one unconfirmed connection. */
async function pluginWithConnection() {
  const db: Db = { user: [], session: [], account: [], verification: [], ssoProvider: [] }
  const auth = betterAuth({
    baseURL: 'http://localhost:3000',
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [sso({ domainVerification: { enabled: true, tokenPrefix: SSO_DOMAIN_RECORD_PREFIX } })],
  })
  const signedUp = await auth.api.signUpEmail({
    body: { email: 'admin@acme.example', password: 'a-long-test-password-1', name: 'Admin' },
    returnHeaders: true,
  })
  const cookie = (signedUp.headers.get('set-cookie') ?? '').split(';')[0]!
  const headers = new Headers({ cookie })
  db.ssoProvider!.push({
    id: 'sso-1',
    providerId: PROVIDER_ID,
    issuer: 'https://login.acme.example',
    domain: DOMAIN,
    userId: signedUp.response.user.id,
    domainVerified: false,
    oidcConfig: JSON.stringify({ clientId: 'client', clientSecret: 'secret' }),
  })
  return { auth, db, headers }
}

/** What DNS answers, by name, and every name the plugin asked for. */
let published: Record<string, string[][]> = {}
let asked: string[] = []
const realResolveTxt = dnsPromises.resolveTxt

beforeEach(() => {
  published = {}
  asked = []
  dnsPromises.resolveTxt = (async (name: string) => {
    asked.push(name)
    const records = published[name]
    if (!records) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' })
    return records
  }) as typeof dnsPromises.resolveTxt
  syncBuiltinESMExports()
})

afterEach(() => {
  dnsPromises.resolveTxt = realResolveTxt
  syncBuiltinESMExports()
})

describe('the single sign-on domain record', () => {
  it('is checked at the name the screen shows, and passes with the value the plugin handed out', async () => {
    const { auth, db, headers } = await pluginWithConnection()
    const { domainVerificationToken } = await auth.api.requestDomainVerification({
      body: { providerId: PROVIDER_ID },
      headers,
    })
    const name = ssoDomainRecordName(PROVIDER_ID, DOMAIN)
    published[name] = [[domainVerificationToken]]

    await auth.api.verifyDomain({ body: { providerId: PROVIDER_ID }, headers })

    expect(asked).toEqual([name])
    expect(db.ssoProvider![0]!.domainVerified).toBe(true)
  })

  it('does not pass with the record the screen used to ask for', async () => {
    const { auth, db, headers } = await pluginWithConnection()
    const { domainVerificationToken } = await auth.api.requestDomainVerification({
      body: { providerId: PROVIDER_ID },
      headers,
    })
    published[`_ottotester-sso.${DOMAIN}`] = [[domainVerificationToken]]

    await expect(auth.api.verifyDomain({ body: { providerId: PROVIDER_ID }, headers })).rejects.toThrow()
    expect(db.ssoProvider![0]!.domainVerified).toBe(false)
  })

  it('hands out the same value while it is still waiting, so reopening the screen shows the record already published', async () => {
    const { auth, headers } = await pluginWithConnection()
    const first = await auth.api.requestDomainVerification({ body: { providerId: PROVIDER_ID }, headers })
    const again = await auth.api.requestDomainVerification({ body: { providerId: PROVIDER_ID }, headers })
    expect(again.domainVerificationToken).toBe(first.domainVerificationToken)
  })

  it('hands out a fresh value once the old one has expired, and only the fresh one passes', async () => {
    const { auth, db, headers } = await pluginWithConnection()
    const first = await auth.api.requestDomainVerification({ body: { providerId: PROVIDER_ID }, headers })
    // Age the stored value past its expiry, as a week going by would.
    const stored = db.verification!.find((v) => v.value === first.domainVerificationToken)!
    stored.expiresAt = new Date(Date.now() - 60_000)

    const fresh = await auth.api.requestDomainVerification({ body: { providerId: PROVIDER_ID }, headers })
    expect(fresh.domainVerificationToken).not.toBe(first.domainVerificationToken)

    const name = ssoDomainRecordName(PROVIDER_ID, DOMAIN)
    published[name] = [[first.domainVerificationToken]]
    await expect(auth.api.verifyDomain({ body: { providerId: PROVIDER_ID }, headers })).rejects.toThrow()

    published[name] = [[fresh.domainVerificationToken]]
    await auth.api.verifyDomain({ body: { providerId: PROVIDER_ID }, headers })
    expect(db.ssoProvider![0]!.domainVerified).toBe(true)
  })

  it('is configured on the server with the shared prefix', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const source = readFileSync(resolve(here, '../betterAuth.ts'), 'utf-8')
    expect(source).toContain('domainVerification: { enabled: true, tokenPrefix: SSO_DOMAIN_RECORD_PREFIX }')
  })
})
