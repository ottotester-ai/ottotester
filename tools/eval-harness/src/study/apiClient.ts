/**
 * HTTP client wrappers for the study runner.
 *
 * Every operation goes through the PAT-authenticated API surface — no
 * direct DB / server-module imports. Keeps the runner a pure
 * "external research tool" per the layering decision.
 *
 * The eval-harness CSV-mode client (`../apiClient.ts`) is kept for
 * the legacy A/B/N runner. This module's `StudyApiClient` is a
 * superset focused on the lifecycle the study runner needs:
 *   - find-or-create per-user Research org (orgs CRUD)
 *   - per-trial workspace/app/variant lifecycle (CRUD)
 *   - scan + scan-injection
 *   - run start / poll / cancel
 *   - persisted-run + scores + scripts fetch
 *   - preflight (POST /api/eval/preflight)
 *
 * All requests carry `Authorization: Bearer <token>` from the
 * caller-supplied PAT. The shape mirrors the legacy client's auth
 * routing, with the cookie-shape fallback dropped — this is new code
 * for a new flow, no back-compat surface to preserve.
 */
import type { Scenario } from '../matrix/types.js'

export interface StudyApiClientOptions {
  baseUrl: string
  /** A PAT minted via Account → API tokens. Cookie shape not
   * supported here — the study runner is new code. */
  apiToken: string
}

/** Org row returned by `GET /api/orgs` (the `OrgWithRole` shape from
 * `domain/orgs/orgRepository.ts`). Only the fields the study runner
 * reads. */
export interface OrgRow {
  _id: string
  name: string
  role?: string
}

export interface WorkspaceRow {
  _id: string
  orgId: string
  name: string
}

export interface ApplicationRow {
  _id: string
  workspaceId: string
  name: string
  applicationSummary?: string
  applicationDomain?: string
  applicationUsageContext?: string
  templates: Array<{ id: string; name: string; isDefault?: boolean }>
}

export interface VariantRow {
  _id: string
  workspaceId: string
  applicationId: string
  name: string
  baseUrl: string
  /** Opaque — we cache and replay this on subsequent trials of the
   * same siteUrl. */
  scan?: unknown
}

/** Preflight envelope from `POST /api/eval/preflight`. */
export interface PreflightEnvelope {
  ok: boolean
  perAgent: Array<{
    agent: string
    ok: boolean
    resolved: { model: string; modelSource: string; temperature?: number }
  }>
  failures: Array<{ agent: string; source: string; reason: string }>
}

/** Live run progress shape from `GET /api/runs/:runId`. The
 * orchestrator emits this on every state transition; once the run
 * completes the in-memory map drops the entry and the endpoint 404s. */
export interface RunProgress {
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  phase?: string
  progress?: number
  testCount?: number
  /** The run's cost in cents. Sent only to a superadmin caller. Once the
   * run has finished it is the figure saved on the run's `RunMetrics`,
   * the one record that owns a run's cost. */
  costCents?: number
}

export interface PersistedRun {
  _id: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  summary?: {
    total: number
    passed: number
    failed: number
    skipped: number
  }
  /** Filled by Playwright reporting; mirrors RunExecutionSummary fields
   * we care about. */
  results?: Array<{ name: string; status: string }>
}

export interface ScoresEnvelope {
  runId: string
  scores: Array<{ testName: string; dimension: string; value: number; comment?: string }>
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

export interface ScriptRow {
  _id: string
  applicationId: string
  variantId: string
  workspaceId: string
  name?: string
  fileName?: string
  /** The script body — a Playwright `.spec.ts`. */
  code?: string
}

export class StudyApiClient {
  constructor(private readonly opts: StudyApiClientOptions) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: 'application/json',
      Authorization: `Bearer ${this.opts.apiToken.trim()}`,
      ...extra,
    }
  }

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      ...init,
      headers: {
        ...this.headers(init?.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers as Record<string, string> | undefined),
      },
    })
    if (!res.ok) {
      const text = await safeText(res)
      throw new Error(`${init?.method ?? 'GET'} ${path} failed: ${res.status} ${text}`)
    }
    return (await res.json()) as T
  }

  // ── Org / workspace / app / variant lifecycle ──────────────────────

  /** List orgs the caller is a member of (`GET /api/orgs`). */
  async listOrgs(): Promise<OrgRow[]> {
    return this.json<OrgRow[]>('/api/orgs')
  }

  /** Create an org. Returns the Better Auth org shape — at minimum
   * carries `id`, which becomes `_id` in our orgRepository normalization.
   * We accept either field name and return a normalized shape. */
  async createOrg(name: string): Promise<{ _id: string; name: string }> {
    const raw = await this.json<{ id?: string; _id?: string; name: string }>('/api/orgs', {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
    const id = raw._id ?? raw.id
    if (!id) throw new Error('createOrg: server returned no id')
    return { _id: String(id), name: raw.name }
  }

  async createWorkspace(orgId: string, name: string): Promise<WorkspaceRow> {
    return this.json<WorkspaceRow>(`/api/orgs/${encodeURIComponent(orgId)}/workspaces`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.json<unknown>(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: 'DELETE',
    })
  }

  async createApplication(
    workspaceId: string,
    body: { name: string; applicationSummary?: string; applicationDomain?: string; applicationUsageContext?: string },
  ): Promise<ApplicationRow> {
    return this.json<ApplicationRow>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/applications`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  }

  async createVariant(
    workspaceId: string,
    body: { applicationId: string; name: string; baseUrl: string; status?: string },
  ): Promise<VariantRow> {
    return this.json<VariantRow>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/variants`,
      { method: 'POST', body: JSON.stringify({ ...body, status: body.status ?? 'active' }) },
    )
  }

  async getVariant(workspaceId: string, variantId: string): Promise<VariantRow> {
    return this.json<VariantRow>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/variants/${encodeURIComponent(variantId)}`,
    )
  }

  async getApplication(workspaceId: string, applicationId: string): Promise<ApplicationRow> {
    return this.json<ApplicationRow>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/applications/${encodeURIComponent(applicationId)}`,
    )
  }

  /** Persist a scan onto an existing variant (no re-running the
   * scanner). Used when the runner already has a cached scan for this
   * siteUrl and wants to inject it directly. */
  async putVariantScan(workspaceId: string, variantId: string, scan: unknown): Promise<void> {
    await this.json<unknown>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/variants/${encodeURIComponent(variantId)}`,
      { method: 'PUT', body: JSON.stringify({ scan }) },
    )
  }

  /** Trigger a rescan against an existing variant. Persists the
   * result to `variant.scan` AND auto-promotes app-context fields
   * onto the parent Application. Returns the scan result so the
   * caller can cache it. */
  async rescanVariant(workspaceId: string, variantId: string): Promise<unknown> {
    return this.json<unknown>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/variants/${encodeURIComponent(variantId)}/rescan`,
      { method: 'POST', body: JSON.stringify({}) },
    )
  }

  // ── Preflight + runs ───────────────────────────────────────────────

  async preflight(agentConfig: unknown): Promise<PreflightEnvelope> {
    return this.json<PreflightEnvelope>('/api/eval/preflight', {
      method: 'POST',
      body: JSON.stringify({ agentConfig }),
    })
  }

  async startRun(body: unknown): Promise<{ runId: string; status: string }> {
    return this.json<{ runId: string; status: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({ request: body }),
    })
  }

  /** Poll the in-memory run progress. Returns `null` on 404 — the
   * orchestrator dropped the entry, the run is terminal. */
  async getRunProgress(runId: string): Promise<RunProgress | null> {
    const res = await fetch(`${this.opts.baseUrl}/api/runs/${encodeURIComponent(runId)}`, {
      headers: this.headers(),
    })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(`GET /api/runs/${runId} failed: ${res.status} ${await safeText(res)}`)
    }
    return (await res.json()) as RunProgress
  }

  async cancelRun(runId: string): Promise<void> {
    await this.json<unknown>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  }

  // ── Post-run reads ─────────────────────────────────────────────────

  async getPersistedRun(workspaceId: string, runId: string): Promise<PersistedRun> {
    return this.json<PersistedRun>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/test-runs/${encodeURIComponent(runId)}`,
    )
  }

  async getScores(runId: string): Promise<ScoresEnvelope> {
    return this.json<ScoresEnvelope>(`/api/runs/${encodeURIComponent(runId)}/scores`)
  }

  async listScripts(workspaceId: string, applicationId: string, variantId: string): Promise<ScriptRow[]> {
    const qs = new URLSearchParams({ applicationId, variantId }).toString()
    return this.json<ScriptRow[]>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/test-scripts?${qs}`,
    )
  }
}

/** Helper exposed for tests. */
export function buildRunRequestBody(
  runId: string,
  scenario: Scenario,
  applicationId: string,
  variantId: string,
  agentConfig: unknown,
): Record<string, unknown> {
  return {
    id: runId,
    applicationId,
    variant: { id: variantId },
    aiInstructions: scenario.intent,
    maxTestCases: scenario.maxTestCases ?? 3,
    agentConfig,
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500)
  } catch {
    return '<unreadable>'
  }
}
