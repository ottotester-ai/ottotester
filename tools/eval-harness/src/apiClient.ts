/**
 * Thin fetch wrapper for the ottotester API.
 *
 * Auth path: tokens are scoped Personal Access Tokens minted from the
 * Account → API tokens UI. Pass the plaintext token via `--api-token`
 * (or `OTTOTESTER_API_TOKEN` env var) and the client sends it as
 * `Authorization: Bearer <token>` on every request.
 *
 * Back-compat: callers who paste in a raw `Cookie:` header value (the
 * older shape — `better-auth.session_token=...`) still authenticate,
 * because the client detects the `<name>=<value>` form and routes it
 * to the `Cookie` header instead of `Authorization: Bearer`. A one-time
 * stderr warn nudges those callers to migrate. Mixing the two on one
 * invocation is not supported (the cookie path is purely a soft-landing
 * for existing scripts).
 */
import type {
  TestRunRequest,
  TestRunProgress,
} from './types.js'

export interface ApiClientOptions {
  baseUrl: string
  /** Either a Bearer token (recommended) or a raw
   * `Cookie:` header value for back-compat. See file header. */
  apiToken: string
}

export interface StartRunResponse {
  runId: string
  status: string
}

export interface RunScoresResponse {
  runId: string
  scores: Array<{
    testName: string
    dimension: string
    value: number
    comment?: string
  }>
  summary: {
    composite: number
    perDimension: {
      robustness?: number
      assertionMateriality?: number
      oracleAlignment?: number
      flakinessRisk?: number
    }
    testCount: number
  }
}

/** Classify the `--api-token` value. Cookie-shape tokens look like
 * `<name>=<value>`; Bearer tokens are opaque strings (the plugin's
 * default prefix is `otto_pat_`). */
function looksLikeCookieValue(raw: string): boolean {
  // A cookie value contains '=' before any whitespace and starts with
  // an identifier-ish name. Bearer tokens (otto_pat_...) never contain '='.
  return /^[A-Za-z0-9._-]+=[^\s]+/.test(raw.trim())
}

export class ApiClient {
  private warnedCookieShape = false

  constructor(private readonly opts: ApiClientOptions) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const token = this.opts.apiToken
    const base: Record<string, string> = {
      Accept: 'application/json',
      ...extra,
    }
    if (looksLikeCookieValue(token)) {
      if (!this.warnedCookieShape) {
        this.warnedCookieShape = true
        console.warn(
          '[eval-harness] --api-token looks like a raw Cookie value. This shape is still supported for older scripts but is deprecated — generate a PAT from Account → API tokens and pass it as Authorization: Bearer.',
        )
      }
      base.Cookie = token
    } else {
      base.Authorization = `Bearer ${token}`
    }
    return base
  }

  /** POST /api/runs — start a new run. Mirrors the body shape the
   * server's `resolveStartRunWorkspace` middleware expects:
   * `{ request, browserConfig? }`. */
  async startRun(request: TestRunRequest): Promise<StartRunResponse> {
    const res = await fetch(`${this.opts.baseUrl}/api/runs`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ request }),
    })
    if (!res.ok) {
      throw new Error(`POST /api/runs failed: ${res.status} ${await safeText(res)}`)
    }
    return (await res.json()) as StartRunResponse
  }

  /** GET /api/runs/:id — poll status. Returns the in-memory progress
   * payload while the run is live, 404 once the run drops out of the
   * orchestrator's in-memory map. Callers should treat 404 as "the
   * run finished and its scores are queryable" rather than a hard
   * error. */
  async getRunStatus(runId: string): Promise<TestRunProgress | null> {
    const res = await fetch(`${this.opts.baseUrl}/api/runs/${encodeURIComponent(runId)}`, {
      headers: this.headers(),
    })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(`GET /api/runs/${runId} failed: ${res.status} ${await safeText(res)}`)
    }
    return (await res.json()) as TestRunProgress
  }

  /** GET /api/runs/:id/scores — the endpoint added in the server
   * half. Returns the flattened auditor score envelope. */
  async getRunScores(runId: string): Promise<RunScoresResponse> {
    const res = await fetch(`${this.opts.baseUrl}/api/runs/${encodeURIComponent(runId)}/scores`, {
      headers: this.headers(),
    })
    if (!res.ok) {
      throw new Error(`GET /api/runs/${runId}/scores failed: ${res.status} ${await safeText(res)}`)
    }
    return (await res.json()) as RunScoresResponse
  }
}

/** Exposed for unit tests — public so tests can pin the classifier
 * behavior without reaching into the class. */
export { looksLikeCookieValue as _looksLikeCookieValueForTest }

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500)
  } catch {
    return '<unreadable>'
  }
}
