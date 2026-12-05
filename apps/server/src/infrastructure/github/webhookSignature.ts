/**
 * GitHub webhook signature verification.
 *
 * GitHub HMAC-SHA256-signs every webhook delivery and puts the digest
 * in the `X-Hub-Signature-256` header. The receiver recomputes the
 * HMAC over the EXACT raw request body with the App's webhook secret
 * and constant-time-compares — this is the only authentication on the
 * webhook endpoint (GitHub's servers carry no ottotester session).
 */
import { createHmac, timingSafeEqual } from 'crypto'

/** Verify a GitHub webhook signature.
 *
 * @param rawBody          The exact raw request body bytes. Must be
 *   the unparsed body — re-serializing parsed JSON changes the bytes
 *   and the HMAC will not match.
 * @param signatureHeader  The `X-Hub-Signature-256` header value
 *   (`sha256=<hex>`), or undefined if absent.
 * @param secret           The App's webhook secret.
 * @returns true iff the signature is present, well-formed, and matches.
 */
export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false
  const expected =
    'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
  const received = Buffer.from(signatureHeader)
  const computed = Buffer.from(expected)
  // `timingSafeEqual` throws on length mismatch — guard first so a
  // wrong-length signature is a clean `false`, not an exception.
  if (received.length !== computed.length) return false
  return timingSafeEqual(received, computed)
}
