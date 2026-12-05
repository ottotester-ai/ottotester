/**
 * The customer's identity-provider client secret must not be readable
 * in the database.
 *
 * The plugin stores the whole OpenID config as one JSON string and
 * offers no hook on that model, so the protection is a wrapper around
 * the adapter. These tests pin the two properties that make that
 * wrapper worth having:
 *
 *   1. what reaches storage is unreadable, and
 *   2. what the plugin reads back is exactly what it wrote.
 *
 * A fake adapter stands in for Mongo because the question here is what
 * the wrapper hands down and hands back, not whether Mongo can store a
 * string. The wrapper is the only thing under test.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { withEncryptedSsoSecret } from '../ssoSecretAtRest.js'

const SECRET = 'super-secret-entra-value'

function oidcJson(secret = SECRET): string {
  return JSON.stringify({ clientId: 'app-id', clientSecret: secret, scopes: ['openid'] })
}

/** Records what the "database" was handed, and replays it on read —
 * which is the round trip the real adapter performs. */
function makeFakeAdapter() {
  const stored: Record<string, unknown>[] = []
  return {
    stored,
    adapter: {
      create: async ({ data }: { model: string; data: unknown }) => {
        stored.push(data as Record<string, unknown>)
        return data
      },
      update: async ({ update }: { model: string; where: unknown; update: unknown }) => {
        stored.push(update as Record<string, unknown>)
        return update
      },
      findOne: async (_args: { model: string; where: unknown }) => stored[stored.length - 1] ?? null,
      findMany: async (_args: { model: string; where: unknown }) => [...stored],
      // Present so the spread preserves it — proves the wrapper does not
      // quietly drop adapter methods it does not care about.
      incrementOne: async () => ({ ok: true }),
      count: async () => stored.length,
    },
  }
}

function wrap(base: ReturnType<typeof makeFakeAdapter>['adapter']) {
  return withEncryptedSsoSecret(() => base)() as typeof base
}

beforeAll(() => {
  process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')
})

describe('what reaches storage', () => {
  it('does not contain the client secret in readable form', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    await adapter.create({
      model: 'ssoProvider',
      data: { providerId: 'org-1', domain: 'acme.com', oidcConfig: oidcJson() },
    })

    const written = JSON.stringify(fake.stored[0])
    expect(written).not.toContain(SECRET)
    // The envelope marker proves it was encrypted rather than merely
    // dropped — a wrapper that deleted the field would also pass the
    // assertion above, and would break sign-in.
    expect(written).toContain('enc:v1:')
  })

  it('leaves everything else on the row untouched', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    await adapter.create({
      model: 'ssoProvider',
      data: { providerId: 'org-1', domain: 'acme.com', issuer: 'https://idp', oidcConfig: oidcJson() },
    })

    expect(fake.stored[0]).toMatchObject({
      providerId: 'org-1',
      domain: 'acme.com',
      issuer: 'https://idp',
    })
    // The client id is not a secret and stays readable, so an operator
    // debugging a connection can still identify it.
    expect(JSON.stringify(fake.stored[0])).toContain('app-id')
  })

  it('encrypts on update too, not only on create', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    await adapter.update({
      model: 'ssoProvider',
      where: [],
      update: { oidcConfig: oidcJson('rotated-secret') },
    })

    expect(JSON.stringify(fake.stored[0])).not.toContain('rotated-secret')
  })
})

describe('what the plugin reads back', () => {
  it('is the original secret, on findOne', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    await adapter.create({
      model: 'ssoProvider',
      data: { providerId: 'org-1', oidcConfig: oidcJson() },
    })
    const row = (await adapter.findOne({ model: 'ssoProvider', where: [] })) as {
      oidcConfig: string
    }

    expect(JSON.parse(row.oidcConfig).clientSecret).toBe(SECRET)
  })

  it('is the original secret, on findMany', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    await adapter.create({
      model: 'ssoProvider',
      data: { providerId: 'org-1', oidcConfig: oidcJson() },
    })
    const rows = (await adapter.findMany({ model: 'ssoProvider', where: [] })) as Array<{
      oidcConfig: string
    }>

    expect(JSON.parse(rows[0]!.oidcConfig).clientSecret).toBe(SECRET)
  })
})

describe('everything that is not a connection row', () => {
  it('passes through with no rewriting at all', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    // A user row carrying a field that happens to be named the same
    // way. Widening this wrapper by accident would make the database's
    // readability depend on a list nobody is reading.
    await adapter.create({
      model: 'user',
      data: { id: 'u1', oidcConfig: oidcJson() },
    })

    expect(JSON.stringify(fake.stored[0])).toContain(SECRET)
  })

  it('keeps adapter methods the wrapper does not touch', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)
    await expect(adapter.incrementOne()).resolves.toEqual({ ok: true })
  })
})

describe('rows the wrapper cannot read', () => {
  it('leaves an unparseable config exactly as it found it', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    // Corrupting a row we merely failed to parse would turn a
    // recoverable connection into an unrecoverable one.
    await adapter.create({
      model: 'ssoProvider',
      data: { providerId: 'org-1', oidcConfig: 'not json at all' },
    })

    expect(fake.stored[0]!.oidcConfig).toBe('not json at all')
  })

  it('leaves a config with no secret alone', async () => {
    const fake = makeFakeAdapter()
    const adapter = wrap(fake.adapter)

    await adapter.create({
      model: 'ssoProvider',
      data: { providerId: 'org-1', oidcConfig: JSON.stringify({ clientId: 'app-id' }) },
    })

    expect(fake.stored[0]!.oidcConfig).toBe(JSON.stringify({ clientId: 'app-id' }))
  })
})
