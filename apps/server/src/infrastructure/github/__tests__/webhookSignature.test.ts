/**
 * verifyGitHubWebhookSignature — the only authentication on the
 * GitHub webhook endpoint, so its failure modes are pinned here.
 */
import { createHmac } from 'crypto'
import { describe, it, expect } from 'vitest'

import { verifyGitHubWebhookSignature } from '../webhookSignature.js'

const SECRET = 'test-webhook-secret'

/** Produce the `sha256=<hex>` header GitHub would send for `body`. */
function sign(body: Buffer | string, secret = SECRET): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
}

describe('verifyGitHubWebhookSignature', () => {
  it('accepts a correct signature over the exact body bytes', () => {
    const body = Buffer.from(JSON.stringify({ action: 'deleted' }))
    expect(verifyGitHubWebhookSignature(body, sign(body), SECRET)).toBe(true)
  })

  it('rejects when the body was tampered with after signing', () => {
    const body = Buffer.from(JSON.stringify({ action: 'deleted' }))
    const sig = sign(body)
    const tampered = Buffer.from(JSON.stringify({ action: 'created' }))
    expect(verifyGitHubWebhookSignature(tampered, sig, SECRET)).toBe(false)
  })

  it('rejects a signature produced with a different secret', () => {
    const body = Buffer.from('payload')
    expect(verifyGitHubWebhookSignature(body, sign(body, 'wrong-secret'), SECRET)).toBe(false)
  })

  it('rejects a missing signature header', () => {
    expect(verifyGitHubWebhookSignature(Buffer.from('x'), undefined, SECRET)).toBe(false)
  })

  it('rejects a header without the sha256= prefix', () => {
    const body = Buffer.from('x')
    const bare = createHmac('sha256', SECRET).update(body).digest('hex')
    expect(verifyGitHubWebhookSignature(body, bare, SECRET)).toBe(false)
  })

  it('rejects a wrong-length signature without throwing', () => {
    // timingSafeEqual throws on length mismatch — the function must
    // guard and return false instead.
    expect(verifyGitHubWebhookSignature(Buffer.from('x'), 'sha256=abc', SECRET)).toBe(false)
  })
})
