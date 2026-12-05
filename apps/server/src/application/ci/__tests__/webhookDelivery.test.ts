/**
 * webhookDelivery — HMAC signing + HTTP POST + outcome mapping.
 *
 * Mocks global `fetch` and the secret-decrypt seam at the module
 * boundary. Asserts on the request shape (headers, body, signature)
 * and on the HTTP-status → DispatchOutcome mapping per ADR 0015.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const decrypt = vi.fn<(envelope: string) => string>()

vi.mock('@server/db/models/WebhookOutbox.js', () => ({
  decryptWebhookOutboxSecret: (envelope: string) => decrypt(envelope),
  // Symbols imported by the unit under test that we don't drive here.
  WEBHOOK_EVENTS: ['run.started', 'run.completed', 'run.failed', 'run.errored', 'run.cancelled'],
}))

import { deliverWebhook, signWebhookBody } from '@server/application/ci/webhookDelivery.js'
import type { WebhookOutboxRow } from '@server/db/models/WebhookOutbox.js'

function makeRow(overrides: Partial<WebhookOutboxRow> = {}): WebhookOutboxRow {
  return {
    _id: 'r1',
    workspaceId: 'ws-1',
    integrationId: 'i-1',
    runId: 'run-1',
    event: 'run.completed',
    callbackUrl: 'https://customer.example.com/webhook',
    secret: 'enc:v1:fake',
    transport: 'webhook',
    payload: { event: 'run.completed', runId: 'run-1' },
    status: 'inFlight',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

beforeEach(() => {
  decrypt.mockReset().mockReturnValue('my-secret-key')
  vi.stubGlobal('fetch', vi.fn())
})

describe('signWebhookBody', () => {
  it('returns `sha256=<hex>` of HMAC-SHA256(secret, body)', () => {
    const sig = signWebhookBody('{"a":1}', 'k')
    expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/)
    // Same input → same signature (deterministic over the same key+body).
    expect(signWebhookBody('{"a":1}', 'k')).toBe(sig)
    // Different key → different signature.
    expect(signWebhookBody('{"a":1}', 'k2')).not.toBe(sig)
  })
})

describe('deliverWebhook — outcome mapping', () => {
  it('returns sent on 2xx', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 200 }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result).toEqual({ kind: 'sent' })
  })

  it('returns dead on 4xx other than 408/410/429', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('not found', { status: 404 }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result).toEqual({ kind: 'dead', reason: expect.stringContaining('404') })
  })

  it('returns dead with explicit "410 Gone" reason on 410', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 410 }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result).toEqual({ kind: 'dead', reason: expect.stringContaining('410 Gone') })
  })

  it('returns failed on 5xx', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 502 }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result).toEqual({ kind: 'failed', reason: expect.stringContaining('502') })
  })

  it('returns failed on 408 Request Timeout', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 408 }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result.kind).toBe('failed')
  })

  it('returns failed with Retry-After-derived retryAfterSeconds on 429', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'Retry-After': '120' } }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result).toMatchObject({ kind: 'failed', retryAfterSeconds: 120 })
  })

  it('returns failed without retryAfterSeconds when Retry-After is unparseable', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'Retry-After': 'nonsense' } }),
    )
    const result = await deliverWebhook(makeRow())
    expect(result.kind).toBe('failed')
    expect((result as { retryAfterSeconds?: number }).retryAfterSeconds).toBeUndefined()
  })

  it('clamps Retry-After to the 24h max-backoff window', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'Retry-After': String(48 * 60 * 60) } }),
    )
    const result = await deliverWebhook(makeRow())
    // 48h is past the clamp; should be ignored (undefined) rather than honored
    expect((result as { retryAfterSeconds?: number }).retryAfterSeconds).toBeUndefined()
  })

  it('returns failed on network error (fetch rejection)', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('ECONNREFUSED'))
    const result = await deliverWebhook(makeRow())
    expect(result).toEqual({ kind: 'failed', reason: expect.stringContaining('ECONNREFUSED') })
  })

  it('returns dead when secret decryption fails (unrecoverable)', async () => {
    decrypt.mockImplementationOnce(() => { throw new Error('MASTER_KEY mismatch') })
    const result = await deliverWebhook(makeRow())
    expect(result.kind).toBe('dead')
    expect((result as { reason: string }).reason).toContain('decrypt')
  })
})

describe('deliverWebhook — request shape', () => {
  it('POSTs with HMAC-signed body + Content-Type + event header', async () => {
    const fetchSpy = globalThis.fetch as ReturnType<typeof vi.fn>
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 200 }))
    await deliverWebhook(makeRow({ payload: { hello: 'world' } }))

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://customer.example.com/webhook')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"hello":"world"}')

    const headers = init.headers as Record<string, string>
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['X-OttoTester-Event']).toBe('run.completed')
    expect(headers['X-OttoTester-Signature']).toBe(signWebhookBody('{"hello":"world"}', 'my-secret-key'))
  })
})
