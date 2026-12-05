/**
 * Typed HTTP client over the endpoints the bake-off uses. The
 * shapes come from `@ottotester/shared-types`, so a server-side change to
 * either breaks this file's build rather than drifting silently. Uses
 * Node's global `fetch` (Node >= 18) — no HTTP dependency.
 *
 * **One credential.** Everything here — the preflight, the
 * launch, the results read — uses a personal access token against a
 * workspace-scoped route. The operator token is gone: reading a run's
 * scores and cost was the last thing needing it, and that is now
 * readable with the same token as the rest.
 */
import type {
  RunLaunchRequest,
  RunLaunchResponse,
  OperatorRunResultView,
} from '@ottotester/shared-types'

/** Why a bake-off can't run with this token. Shared with the matrix runner's
 * own check, so both say the same thing. */
export const COST_ACCESS_MESSAGE =
  "This token can't read run costs. OttoTester sends a run's cost only to a global admin's personal access token. " +
  'Make OTTO_TOKEN while signed in as a global admin, then start the bake-off again. Nothing was launched.'

export class BakeoffApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export class BakeoffClient {
  private readonly base: string

  /**
   * One credential and one workspace.
   *
   * `token` is a personal access token carrying its owner's workspace
   * authority. `workspaceId` is needed because every route this client
   * reaches is workspace-scoped, including the results read.
   */
  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly workspaceId: string,
  ) {
    this.base = baseUrl.replace(/\/+$/, '')
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = { authorization: `Bearer ${this.token}` }
    if (json) h['content-type'] = 'application/json'
    return h
  }

  /** Fail-fast token probe. A GET for a run id that can't exist returns
   * 404 once the operator gate has ACCEPTED the token, and 401/403 if it
   * rejected it — so we learn the token is good without launching (and
   * paying for) a run. */
  async checkAuth(): Promise<void> {
    // Probes the results route, which is what the token now has to reach and
    // the one gate that can reject it outright. The launch route refuses per
    // workspace and needs a real template to say anything useful.
    const res = await fetch(
      `${this.base}/api/workspaces/${this.workspaceId}/bi/runs/__bakeoff_preflight__`,
      { headers: this.headers() },
    )
    if (res.status === 401 || res.status === 403) {
      throw new BakeoffApiError(
        'Token was rejected. Check OTTO_TOKEN, that it was minted on this instance, and that it can reach otto.workspaceId.',
        res.status,
      )
    }
    if (res.status !== 404 && !res.ok) {
      throw new BakeoffApiError(`Unexpected ${res.status} from ${this.base} — is otto.baseUrl correct?`, res.status)
    }
    await this.checkCostAccess()
  }

  /** A run's cost in cents reaches only a request with global-admin
   * authority; everyone else gets AI credits, which a bake-off can't
   * compare across agents and which are absent where credits are off. So
   * refuse here, before anything is launched or spent, rather than finding
   * out run by run. `/api/me` reports the same flag the results route
   * reads, and it is false for a coding agent's token. */
  private async checkCostAccess(): Promise<void> {
    const res = await fetch(`${this.base}/api/me`, { headers: this.headers() })
    if (!res.ok) {
      throw new BakeoffApiError(`Unexpected ${res.status} from ${this.base}/api/me while checking the token.`, res.status)
    }
    const me = (await res.json()) as { user?: { isSuperadmin?: boolean } }
    if (me.user?.isSuperadmin !== true) {
      throw new BakeoffApiError(COST_ACCESS_MESSAGE, 403)
    }
  }

  /** Launch a run. Returns the runId to poll. */
  async launch(req: RunLaunchRequest): Promise<RunLaunchResponse> {
    // The workspace route with the personal token. Unscoped on purpose and
    // the only such path here: it resolves the workspace from the template.
    const res = await fetch(`${this.base}/api/runs`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(req),
    })
    if (!res.ok) {
      const detail = await this.errorDetail(res)
      throw new BakeoffApiError(`Launch failed (${res.status}): ${detail}`, res.status)
    }
    return (await res.json()) as RunLaunchResponse
  }

  /** Poll a run's results. Returns null while the run is still in flight
   * (404 — not terminal + materialized yet), the result view once it's
   * done. */
  async poll(runId: string): Promise<OperatorRunResultView | null> {
    const res = await fetch(
      `${this.base}/api/workspaces/${this.workspaceId}/bi/runs/${encodeURIComponent(runId)}`,
      { headers: this.headers() },
    )
    if (res.status === 404) return null
    if (!res.ok) {
      const detail = await this.errorDetail(res)
      throw new BakeoffApiError(`Poll failed (${res.status}): ${detail}`, res.status)
    }
    return (await res.json()) as OperatorRunResultView
  }

  private async errorDetail(res: Response): Promise<string> {
    try {
      const body = (await res.json()) as { error?: string; message?: string }
      return body.error ?? body.message ?? res.statusText
    } catch {
      return res.statusText
    }
  }
}
