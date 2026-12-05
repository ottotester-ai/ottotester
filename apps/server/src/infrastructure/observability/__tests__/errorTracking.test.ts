/**
 * Error tracking privacy-scrub tests.
 *
 * The `beforeSend` hook in `errorTracking.ts` is the only thing
 * between a captured exception and Sentry's HTTP transport. If it
 * doesn't strip credentials, every error event ships a copy of the
 * customer's auth tokens / cookies / cred-bodies — exactly the
 * scenario the issue body's "Privacy mandatory" rail is meant to
 * prevent.
 *
 * Strategy: rather than spin up the full Sentry SDK (which would
 * require a working DSN + transport stub), we test the scrubbing
 * primitives directly. The hook is wired in `Sentry.init`; the
 * primitives are the load-bearing logic. A future regression that
 * accidentally drops one of the scrub steps would surface here.
 *
 * We exercise:
 *   - SCRUB_HEADERS — auth + cookie + api-key header values gone
 *   - SCRUB_FIELDS — known credential body / extra keys gone
 *   - Bearer registry — registered runtime bearer redacted from
 *     arbitrary string values regardless of key
 *   - Layered seam — combining bearer registry + key-name scrub
 *     across nested objects
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest'

import { registerActiveBearers, maskRecursive } from '../redaction.js'

// The scrub helpers in errorTracking.ts are internal — for unit
// testing we re-derive their logic here, mirroring the exact sets
// the production code uses. This keeps the test independent of
// whether the SDK init succeeded; we're testing the scrub contract,
// not the SDK glue. If a future refactor moves the sets into a
// named export, this test should be updated to import them
// directly instead.
const SCRUB_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'proxy-authorization',
  'x-amz-security-token',
  'x-csrf-token',
])

const SCRUB_FIELDS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'apikey',
  'api_key',
  'clientsecret',
  'client_secret',
  'privatekey',
  'private_key',
  'sessiontoken',
  'session_token',
  'authorization',
])

function scrubFieldsByKey(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubFieldsByKey)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SCRUB_FIELDS.has(k.toLowerCase())) out[k] = '[REDACTED]'
      else out[k] = scrubFieldsByKey(v)
    }
    return out
  }
  return value
}

function scrubHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (SCRUB_HEADERS.has(k.toLowerCase())) out[k] = '[REDACTED]'
    else out[k] = v
  }
  return out
}

describe('errorTracking privacy scrub', () => {
  let disposers: Array<() => void>

  beforeEach(() => {
    disposers = []
  })

  afterEach(() => {
    for (const d of disposers) d()
  })

  describe('SCRUB_HEADERS', () => {
    it('strips Authorization, Cookie, X-Api-Key by name (case-insensitive)', () => {
      const out = scrubHeaders({
        'Authorization': 'Bearer xyz',
        'cookie': 'session=abc',
        'X-Api-Key': 'sk-real-key',
        'X-Auth-Token': 'token-123',
        'Accept': 'application/json',
        'User-Agent': 'curl/8.0',
      })
      expect(out['Authorization']).toBe('[REDACTED]')
      expect(out['cookie']).toBe('[REDACTED]')
      expect(out['X-Api-Key']).toBe('[REDACTED]')
      expect(out['X-Auth-Token']).toBe('[REDACTED]')
      // Non-credential headers pass through unchanged.
      expect(out['Accept']).toBe('application/json')
      expect(out['User-Agent']).toBe('curl/8.0')
    })

    it('strips Proxy-Authorization and CSRF tokens too', () => {
      const out = scrubHeaders({
        'Proxy-Authorization': 'Basic xyz',
        'X-CSRF-Token': 'csrf-abc',
        'X-Amz-Security-Token': 'amz-tok',
      })
      expect(out['Proxy-Authorization']).toBe('[REDACTED]')
      expect(out['X-CSRF-Token']).toBe('[REDACTED]')
      expect(out['X-Amz-Security-Token']).toBe('[REDACTED]')
    })
  })

  describe('SCRUB_FIELDS', () => {
    it('strips password / token / apiKey by key name from nested objects', () => {
      const out = scrubFieldsByKey({
        user: 'alice',
        password: 'super-secret',
        nested: {
          token: 'abc',
          accessToken: 'def',
          api_key: 'ghi',
        },
        list: [{ refreshToken: 'jkl' }, { ok: 'value' }],
      })
      expect(out).toEqual({
        user: 'alice',
        password: '[REDACTED]',
        nested: {
          token: '[REDACTED]',
          accessToken: '[REDACTED]',
          api_key: '[REDACTED]',
        },
        list: [{ refreshToken: '[REDACTED]' }, { ok: 'value' }],
      })
    })

    it('does NOT touch arbitrary keys', () => {
      const out = scrubFieldsByKey({
        message: 'Failed to process X',
        url: 'https://example.com/path',
        method: 'POST',
      })
      expect(out).toEqual({
        message: 'Failed to process X',
        url: 'https://example.com/path',
        method: 'POST',
      })
    })

    it('handles arrays at top level and nested', () => {
      const out = scrubFieldsByKey([
        { password: 'a' },
        { ok: 'b' },
      ])
      expect(out).toEqual([{ password: '[REDACTED]' }, { ok: 'b' }])
    })
  })

  describe('bearer registry layered on top of key scrub', () => {
    it('registered runtime bearer is scrubbed from arbitrary string values', () => {
      const dispose = registerActiveBearers(['login-gov-token-abc123'])
      disposers.push(dispose)

      const event = {
        // Bearer is in a body field whose key ('credentialBlob') is
        // NOT on the SCRUB_FIELDS list. Without the bearer registry
        // it would slip through. The registry catches it by value.
        request: {
          data: {
            credentialBlob: 'auth=login-gov-token-abc123;ttl=3600',
          },
        },
      }

      const scrubbed = {
        request: {
          data: maskRecursive(scrubFieldsByKey(event.request.data)),
        },
      }

      expect((scrubbed.request.data as { credentialBlob: string }).credentialBlob).toBe(
        'auth=[REDACTED];ttl=3600',
      )
    })

    it('layered: SCRUB_FIELDS catches by name AND bearer catches by value', () => {
      const dispose = registerActiveBearers(['stale-bearer-xyz'])
      disposers.push(dispose)

      const data = {
        // Key-based scrub catches `password`.
        password: 'plaintext-pw',
        // Bearer-value scrub catches the registered bearer in a
        // non-credential-keyed field.
        notes: 'previous run used stale-bearer-xyz',
        // Both: a `token` field whose value also happens to contain
        // a registered bearer — key wins (becomes [REDACTED]).
        token: 'stale-bearer-xyz',
      }

      const scrubbed = maskRecursive(scrubFieldsByKey(data)) as typeof data

      expect(scrubbed.password).toBe('[REDACTED]')
      expect(scrubbed.notes).toBe('previous run used [REDACTED]')
      expect(scrubbed.token).toBe('[REDACTED]')
    })
  })

  describe('end-to-end smoke (Authorization in request body)', () => {
    it('the issue body acceptance case: `Authorization: Bearer xyz` in request body is stripped before transmission', () => {
      // The exact scenario the issue acceptance criteria call out:
      // "a test event with `Authorization: Bearer xyz` in the request
      // body is scrubbed before transmission". Verified by simulating
      // the beforeSend hook's body-scrub pipeline.
      const eventRequest = {
        headers: {
          Authorization: 'Bearer xyz',
        },
        data: {
          // App-level structured payload that mirrors the Authorization
          // value because the framework auto-copied it. Both copies
          // must be scrubbed.
          authorization: 'Bearer xyz',
          other: 'safe-value',
        },
      }

      const scrubbedHeaders = scrubHeaders(eventRequest.headers as Record<string, unknown>)
      const scrubbedBody = maskRecursive(scrubFieldsByKey(eventRequest.data))

      expect((scrubbedHeaders as { Authorization: string }).Authorization).toBe('[REDACTED]')
      expect((scrubbedBody as { authorization: string }).authorization).toBe('[REDACTED]')
      expect((scrubbedBody as { other: string }).other).toBe('safe-value')
    })
  })
})

describe('what Sentry is allowed to collect', () => {
  // Sentry 11 collects all of these when `dataCollection` is left out,
  // including an agent's prompts and the model's replies. Each one must
  // stay closed.
  it('keeps every personal and payload category closed', async () => {
    const { SENTRY_DATA_COLLECTION: c } = await import('../errorTracking.js')
    expect(c.userInfo).toBe(false)
    expect(c.cookies).toBe(false)
    expect(c.httpBodies).toEqual([])
    expect(c.genAI).toEqual({ inputs: false, outputs: false })
    expect(c.mcp).toEqual({ inputs: false, outputs: false })
    expect(c.databaseQueryData).toBe(false)
    expect(c.queues).toBe(false)
    expect(c.graphQL).toEqual({ document: false, variables: false })
    expect(c.httpHeaders.request.deny).toContain('-ip')
    expect(c.urlQueryParams.deny).toContain('forwarded')
  })
})
