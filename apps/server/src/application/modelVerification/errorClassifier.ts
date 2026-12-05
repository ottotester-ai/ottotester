/**
 * errorClassifier — classify a provider/SDK error into one of six
 * documented error classes.
 *
 * Pure function. The output drives the fix-message mapper and the
 * UI status pill. Six classes:
 *
 *   - `auth` — credential rejected (401 / 403 / "invalid api key" /
 *     "incorrect api key"). The single most operationally-relevant
 *     class: this is the "I rotated the key" failure mode the issue
 *     was opened to catch.
 *   - `network` — couldn't reach the provider (DNS / connect /
 *     ECONNREFUSED / fetch failed / timeout BEFORE the request
 *     completed). Operators check the base URL env var.
 *   - `modelNotFound` — the provider knows the credential but doesn't
 *     know the model id (404 / "model does not exist" / "model not
 *     found"). Operators check the model env var.
 *   - `quota` — credential + model are fine but the provider account
 *     is over its limit (429 / "quota" / "rate limit" / "insufficient
 *     credits"). Operators look at the provider dashboard.
 *   - `dimMismatch` — embedding-only. The embed call succeeded but
 *     returned a vector length different from `EMBEDDING_DIMENSIONS`.
 *     Set externally by the verifier (this classifier is text-based
 *     and never sees the dimension count).
 *   - `unknown` — anything that doesn't match. Operators see the raw
 *     provider error prefixed with "Provider returned:".
 *
 * **Why text matching.** AI-SDK + provider SDKs throw a wide variety
 * of error shapes (`APIError` with `.status`, plain `Error` with a
 * status code in the message, fetch errors with no status at all).
 * Text matching is the lowest-common-denominator detector. Where
 * status codes are available we prefer them, but we always fall
 * through to text matching when the shape isn't recognizable.
 *
 * The string matchers are intentionally loose — provider error
 * messages are surface-level English that drifts. We match on
 * substrings rather than exact phrases so a future SDK rewording
 * doesn't silently de-classify the error into "unknown".
 */
import type { ModelVerificationErrorClass } from '@server/db/models/ModelVerificationStatus.js'

export interface ClassifiedError {
  errorClass: ModelVerificationErrorClass
  /** Raw message captured from the error. The UI shows the
   * plain-language fix message; the raw goes in the error-row for
   * deeper diagnosis. */
  rawMessage: string
}

/** Read a numeric status code off an error if the provider SDK
 * exposes one. AI SDK wraps the underlying provider's response in an
 * `APICallError` (or similar) and surfaces the HTTP status on a
 * top-level field. We probe the most common field names. */
function readStatusCode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const e = err as Record<string, unknown>
  for (const key of ['status', 'statusCode', 'code']) {
    const v = e[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  // Nested response.status (common in OpenAI SDK error shapes).
  const resp = e.response
  if (typeof resp === 'object' && resp !== null) {
    const s = (resp as Record<string, unknown>).status
    if (typeof s === 'number' && Number.isFinite(s)) return s
  }
  return undefined
}

/** Read the raw error message. Falls back to JSON.stringify for
 * non-Error throws so the diagnostic surface never loses signal. */
function readMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

/**
 * Whether an error means the call REACHED the model but its OUTPUT was
 * truncated — "max_tokens" / "output limit" / "could not finish the
 * message". For verification this is SUCCESS, not failure: the request
 * authenticated, routed to the model, and the model executed; only the
 * (deliberately tiny) output budget was exhausted. Reasoning models
 * (gpt-5.x, o-series) hit this routinely on the small probe because they
 * spend the output budget on internal reasoning before emitting any
 * visible token, so the provider throws "Could not finish the message
 * because max_tokens or model output limit was reached" instead of
 * returning text. Treating that as a failure was a false negative.
 *
 * Matches only TRUNCATION phrasings — the generation happened and was
 * cut off ("…was reached", "could not finish the message", a finish/stop
 * reason of length/max_tokens). It deliberately does NOT match:
 *   - bare "limit" → would swallow a `quota` / "rate limit" error;
 *   - bare "max_tokens" / "maximum output tokens" → those also appear in
 *     PARAMETER-VALIDATION rejections ("max_tokens must be ≤ 8192",
 *     "the maximum output tokens for this model is 8192"), where the
 *     request was REJECTED and the model never ran. Treating those as a
 *     pass would be a false positive.
 */
export function isOutputLimitReached(err: unknown): boolean {
  const lower = readMessage(err).toLowerCase()
  return (
    // AI-SDK truncation message (the case the dev scanner actually hit).
    lower.includes('could not finish the message') ||
    lower.includes('output limit was reached') ||
    lower.includes('output token limit was reached') ||
    lower.includes('max_tokens reached') ||
    lower.includes('max tokens reached') ||
    // Raw provider finish/stop reasons that mean "ran, then truncated".
    lower.includes('finish reason: length') ||
    lower.includes('finish_reason: length') ||
    lower.includes('stop reason: max_tokens') ||
    lower.includes('stop_reason: max_tokens')
  )
}

/** Classify by HTTP status first (most reliable), then by text. */
export function classifyError(err: unknown): ClassifiedError {
  const rawMessage = readMessage(err)
  const status = readStatusCode(err)
  const lower = rawMessage.toLowerCase()

  // Status-code path (most reliable when the SDK exposes it).
  if (status === 401 || status === 403) {
    return { errorClass: 'auth', rawMessage }
  }
  if (status === 429) {
    return { errorClass: 'quota', rawMessage }
  }
  if (status === 404) {
    return { errorClass: 'modelNotFound', rawMessage }
  }

  // Text-substring path. Order matters — auth + model-not-found can
  // both surface as 4xx responses; check the most specific phrasings
  // first.
  if (
    lower.includes('invalid api key') ||
    lower.includes('incorrect api key') ||
    lower.includes('invalid_api_key') ||
    lower.includes('authentication') ||
    lower.includes('unauthorized')
  ) {
    return { errorClass: 'auth', rawMessage }
  }
  if (
    lower.includes('model does not exist') ||
    lower.includes('model not found') ||
    lower.includes('does not exist or you do not have access') ||
    lower.includes('the model `') // OpenAI's "The model `foo` does not exist..."
  ) {
    return { errorClass: 'modelNotFound', rawMessage }
  }
  if (
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('insufficient_quota') ||
    lower.includes('insufficient credits') ||
    lower.includes('exceeded your current quota')
  ) {
    return { errorClass: 'quota', rawMessage }
  }
  if (
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('failed to fetch') ||
    lower.includes('getaddrinfo')
  ) {
    return { errorClass: 'network', rawMessage }
  }

  return { errorClass: 'unknown', rawMessage }
}
