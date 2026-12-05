/**
 * Asking OttoCloud which model to recommend for each agent.
 *
 * Recommendations are an OttoCloud service for its customers, asked only
 * when an admin presses "Show recommendations":
 *
 *   - an inference install asks
 *     `GET {ACCOUNT_SERVICE_URL}/v1/account/model-recommendations?supplier=<id>`
 *     with its OttoCloud key;
 *   - our hosted install asks
 *     `GET {ACCOUNT_SERVICE_URL}/v1/organizations/:orgId/model-recommendations?supplier=<id>`
 *     with the same signed call note it sends for entitlements and billing.
 *
 * The answer is OttoCloud's lab-tested picks, plus community picks when the
 * request carries a valid pass in its own `Suggestion-Pass` header (no
 * `Bearer`; see `infrastructure/telemetry/pass.ts`). The request names only
 * the supplier; nothing about the install's apps is sent.
 *
 * **No cache, no shipped fallback.** It runs on a press, so it asks every
 * time, and an answer that does not arrive is reported as such rather than
 * replaced by the picks a release shipped: the screen says OttoCloud didn't
 * answer.
 *
 * **This module does not decide whether to ask.** Who counts as a customer,
 * and whether to send the pass, live with the caller in the application
 * layer. This file only builds the request and reads the reply.
 *
 * The reply's shape and how to read it live in `@ottotester/shared-types`,
 * which the setup wizard reads too, so both read an answer the same way.
 *
 * Layer: `infrastructure/`. An HTTP client.
 */
import {
  keyRecommendationsPath,
  recommendationsFromBody,
  type ModelRecommendation,
} from '@ottotester/shared-types'
import { accountServiceUrl } from './accountServiceConfig.js'
import { signNote } from '@server/infrastructure/auth/deploymentNote.js'

export { cleanRecommendations, type ModelRecommendation, type RecommendationBasis } from '@ottotester/shared-types'

/** How the install shows OttoCloud it is a customer. */
export type RecommendationCredential =
  /** An inference install's OttoCloud key. */
  | { kind: 'key'; key: string }
  /** Our hosted install, for one organization's account. */
  | { kind: 'organization'; orgId: string }

/** What one request found. */
export type RecommendationsAnswer =
  | { kind: 'answered'; recommendations: ModelRecommendation[] }
  /** The organization has no OttoCloud account linked (403 `no_billing`). */
  | { kind: 'noAccount' }
  /** No usable answer: unreachable, timed out, 401, 5xx, or malformed. A
   * 500 from the organization address, OttoCloud failing to look up the
   * link, is this case, not `noAccount`. */
  | { kind: 'unreachable' }

/** Generous: an admin pressed a button and waits for this one answer. */
const TIMEOUT_MS = 10_000

/**
 * OttoCloud's picks for one supplier, asked as a customer. Presents `pass`
 * in `Suggestion-Pass` when given. Never throws.
 */
export async function askRecommendations(
  supplier: string,
  credential: RecommendationCredential,
  pass: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RecommendationsAnswer> {
  let base: string
  try {
    base = accountServiceUrl(env).replace(/\/+$/, '')
  } catch {
    // A malformed ACCOUNT_SERVICE_URL. Boot already names it; here it is
    // simply no answer.
    return { kind: 'unreachable' }
  }
  const query = `?supplier=${encodeURIComponent(supplier)}`
  let url: string
  let bearer: string
  if (credential.kind === 'key') {
    url = `${base}${keyRecommendationsPath(supplier)}`
    bearer = credential.key
  } else {
    const note = await signNote('call', { orgId: credential.orgId }).catch(() => null)
    if (note === null) return { kind: 'unreachable' }
    url = `${base}/v1/organizations/${encodeURIComponent(credential.orgId)}/model-recommendations${query}`
    bearer = note
  }
  const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${bearer}` }
  if (pass) headers['suggestion-pass'] = pass

  let response: Response
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    return { kind: 'unreachable' }
  }

  if (response.status === 403) {
    const body = (await response.json().catch(() => null)) as { reason?: unknown } | null
    return body?.reason === 'no_billing' ? { kind: 'noAccount' } : { kind: 'unreachable' }
  }
  if (!response.ok) return { kind: 'unreachable' }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { kind: 'unreachable' }
  }
  const recommendations = recommendationsFromBody(body, supplier)
  if (recommendations === null) return { kind: 'unreachable' }
  return { kind: 'answered', recommendations }
}
