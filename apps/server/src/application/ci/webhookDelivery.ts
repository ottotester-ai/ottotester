/**
 * Webhook delivery — HMAC-sign + HTTP POST + map response to a generic
 * `DispatchOutcome` for the outbox dispatcher (ADR 0015).
 *
 * One-method module: `deliverWebhook(row)`. Used by the
 * `webhookTransport` registered with the CI dispatcher. Split out
 * from the transport file so the HTTP + crypto seam can be unit-tested
 * independently without faking the Transport interface.
 *
 * **Outcome mapping** (HTTP status → DispatchOutcome):
 *   - 2xx                                   → `{ kind: 'sent' }`
 *   - 410 Gone                              → `{ kind: 'dead', ... }` (receiver explicitly refused; matches ADR 0015's archived-entity 410 convention)
 *   - 4xx other than 408 + 429              → `{ kind: 'dead', ... }`   (caller bug / auth / not-found; retrying won't help)
 *   - 408 Request Timeout                   → `{ kind: 'failed', ... }`
 *   - 429 Too Many Requests                 → `{ kind: 'failed', retryAfterSeconds: <Retry-After header value> }`
 *   - 5xx                                   → `{ kind: 'failed', ... }`
 *   - Network error / DNS / timeout / abort → `{ kind: 'failed', ... }`
 *
 * The 5-second receiver SLA documented in ADR 0015 is enforced via
 * `AbortSignal.timeout(5000)`; a slow receiver counts as a network
 * timeout → retry. Per ADR's 11-attempt curve [30, 120, 300, 900,
 * 1800, 3600, 7200, 14400, 28800, 43200, 86400] = 24h total, an
 * intermittent receiver outage shorter than that recovers without
 * operator intervention.
 */
import { createHmac } from 'crypto'
import { decryptWebhookOutboxSecret, type WebhookOutboxRow } from '@server/db/models/WebhookOutbox.js'
import type { DispatchOutcome } from '@server/application/outbox/index.js'

const SIGNATURE_HEADER = 'X-OttoTester-Signature'
const RECEIVER_TIMEOUT_MS = 5_000

/** Compute the canonical HMAC-SHA256 signature for a webhook body.
 * Exported separately so the customer's receiver-side reference impl
 * can verify against the same construction (cf. ADR 0015 § outbound
 * delivery / receiver SLA). */
export function signWebhookBody(rawBody: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
}

/** Deliver a single webhook outbox row. Returns a `DispatchOutcome`
 * for the dispatcher to settle on. Never throws — every failure mode
 * is mapped to a structured outcome. */
export async function deliverWebhook(row: WebhookOutboxRow): Promise<DispatchOutcome> {
  // Decrypt the snapshotted secret at the moment of signing. The
  // snapshot survives integration deletes/edits (the row carries its
  // own copy); decryption fails only when MASTER_KEY mismatches the
  // envelope, which is unrecoverable — surface as `dead` so an
  // operator notices.
  let secret: string
  try {
    secret = decryptWebhookOutboxSecret(row.secret)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { kind: 'dead', reason: `secret decrypt failed: ${reason}` }
  }

  // Serialize the payload deterministically so the signature is over
  // bytes the receiver can reproduce. Using `JSON.stringify` directly
  // gives implementation-defined key order; for HMAC over a JSON body,
  // the SIGNED bytes are whatever we POST — receiver verifies the
  // exact body it received, not a re-parsed/re-serialized version. So
  // it's fine to sign whatever JSON.stringify produces, as long as we
  // POST the same string.
  const rawBody = JSON.stringify(row.payload)
  const signature = signWebhookBody(rawBody, secret)

  let response: Response
  try {
    response = await fetch(row.callbackUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SIGNATURE_HEADER]: signature,
        'X-OttoTester-Event': String(row.event),
      },
      body: rawBody,
      signal: AbortSignal.timeout(RECEIVER_TIMEOUT_MS),
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { kind: 'failed', reason: `network: ${reason}` }
  }

  const status = response.status

  if (status >= 200 && status < 300) {
    return { kind: 'sent' }
  }

  if (status === 410) {
    return { kind: 'dead', reason: `receiver returned 410 Gone` }
  }

  if (status === 429) {
    const retryAfter = parseRetryAfter(response.headers.get('Retry-After'))
    return {
      kind: 'failed',
      reason: `429 rate-limited`,
      ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
    }
  }

  if (status === 408 || status >= 500) {
    return { kind: 'failed', reason: `receiver returned ${status}` }
  }

  // 4xx (except 408 + 429 + 410 handled above) — caller bug / auth /
  // not-found. Retrying won't help; an operator needs to look. Mark
  // dead so the DLQ surfaces it.
  if (status >= 400 && status < 500) {
    return { kind: 'dead', reason: `receiver returned ${status}` }
  }

  // 1xx / 3xx and any non-standard status: treat as transient. fetch
  // follows redirects by default so a 3xx here means the receiver
  // returned something unusual (e.g. an unfollowable scheme switch).
  return { kind: 'failed', reason: `unexpected status ${status}` }
}

/** Parse an HTTP `Retry-After` header value into seconds. Accepts
 * either a delta-seconds integer or an HTTP-date; falls back to
 * `undefined` for anything unparseable (the dispatcher's own backoff
 * curve takes over). */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const n = parseInt(trimmed, 10)
    if (n >= 0 && n <= 24 * 60 * 60) return n // clamp to our 24h max-backoff window
    return undefined
  }
  // HTTP-date form
  const parsedMs = Date.parse(trimmed)
  if (!Number.isFinite(parsedMs)) return undefined
  const deltaMs = parsedMs - Date.now()
  if (deltaMs <= 0) return 0
  const deltaSec = Math.ceil(deltaMs / 1000)
  return Math.min(deltaSec, 24 * 60 * 60)
}
