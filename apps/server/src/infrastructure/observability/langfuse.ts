/**
 * Langfuse: the Langfuse tracing tool's adapter (see `TracingToolAdapter`
 * in `provider.ts`). Selected by `TRACING_TOOL=langfuse`.
 *
 * What is Langfuse's, and only Langfuse's:
 *   - Traces go to `${LANGFUSE_BASE_URL}/api/public/otel/v1/traces`, the
 *     traces path of its standard OpenTelemetry endpoint, signed in with
 *     Basic auth built from the project's public and secret keys. Langfuse
 *     keys the trace by its OpenTelemetry trace id, the same id a run
 *     saves.
 *   - Scores go to its scores API (`POST /api/public/scores`), one per
 *     auditor score, against that trace id.
 *   - A trace page lives at `/project/<project id>/traces/<trace id>` on
 *     `LANGFUSE_PUBLIC_URL`, or on the base address when that is unset.
 *     The keys belong to one project, so its id is looked up once from
 *     `GET /api/public/projects` and remembered.
 *
 * This file talks to Langfuse over plain HTTP; the span calls are shared
 * OpenTelemetry in `otelProvider.ts`. No Langfuse SDK: the exporter is
 * the same OTLP one Phoenix uses, pointed at a different address.
 */
import type {
  ScoreInput,
  ToolSettingValues,
  TracingToolAdapter,
  ScorePostOutcome,
} from './provider.js'

const BASE_URL = 'LANGFUSE_BASE_URL'
const PUBLIC_KEY = 'LANGFUSE_PUBLIC_KEY'
const SECRET_KEY = 'LANGFUSE_SECRET_KEY'
const PUBLIC_URL = 'LANGFUSE_PUBLIC_URL'

/** How long a call to Langfuse may take before it counts as unreachable. */
const REQUEST_TIMEOUT_MS = 5_000

function base(values: ToolSettingValues): string {
  return (values[BASE_URL] ?? '').replace(/\/+$/, '')
}

/** Basic auth: the public key is the user name, the secret key the
 * password. */
function authHeader(values: ToolSettingValues): Record<string, string> {
  const pair = `${values[PUBLIC_KEY] ?? ''}:${values[SECRET_KEY] ?? ''}`
  return { Authorization: `Basic ${Buffer.from(pair, 'utf8').toString('base64')}` }
}

async function safeReadResponseText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500)
  } catch {
    return '<unreadable body>'
  }
}

/** POST one auditor score against the run's trace. The one builder for
 * the score body. */
async function postScore(
  values: ToolSettingValues,
  traceId: string,
  input: ScoreInput,
): Promise<{ ok: true } | { ok: false; problem: string }> {
  try {
    const res = await fetch(`${base(values)}/api/public/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader(values) },
      body: JSON.stringify({
        traceId,
        name: input.name,
        value: input.value,
        dataType: 'NUMERIC',
        ...(input.comment ? { comment: input.comment } : {}),
        metadata: { runId: input.runId },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (res.ok) return { ok: true }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, problem: `Langfuse refused the keys (status ${res.status})` }
    }
    return { ok: false, problem: `status ${res.status}: ${await safeReadResponseText(res)}` }
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : String(err) }
  }
}

interface LangfuseProject {
  id: string
  name?: string
}

/** The keys' project, or why there is none: `status` 0 means no answer
 * at all, with `timedOut` telling a slow Langfuse from an unreachable
 * one. A 200 without a project is not Langfuse: its keys always belong
 * to exactly one. */
async function fetchProject(values: ToolSettingValues): Promise<
  { ok: true; project: LangfuseProject } | { ok: false; status: number; timedOut?: boolean }
> {
  try {
    const res = await fetch(`${base(values)}/api/public/projects`, {
      headers: { Accept: 'application/json', ...authHeader(values) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) return { ok: false, status: res.status }
    const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: unknown; name?: unknown }> } | null
    const first = body?.data?.[0]
    if (!first || typeof first.id !== 'string' || first.id.length === 0) {
      return { ok: false, status: res.status }
    }
    return { ok: true, project: { id: first.id, ...(typeof first.name === 'string' ? { name: first.name } : {}) } }
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name
    return { ok: false, status: 0, timedOut: name === 'TimeoutError' || name === 'AbortError' }
  }
}

// Project id lookups by (address, public key). The lookup itself is
// kept, not just its answer, so the many links one page builds at once
// share a single request. Only a found id stays; a failed lookup is
// asked again next time.
const projectIds = new Map<string, Promise<string | null>>()

function lookupProjectId(values: ToolSettingValues): Promise<string | null> {
  const key = `${base(values)}\n${values[PUBLIC_KEY] ?? ''}`
  let pending = projectIds.get(key)
  if (!pending) {
    const lookup = fetchProject(values).then((r) => (r.ok ? r.project.id : null))
    pending = lookup
    projectIds.set(key, lookup)
    void lookup.then((id) => {
      if (!id && projectIds.get(key) === lookup) projectIds.delete(key)
    })
  }
  return pending
}

/** Forget looked-up project ids. Tests only. */
export function __resetLangfuseProjectIdsForTesting(): void {
  projectIds.clear()
}

export const langfuseTool: TracingToolAdapter = {
  id: 'langfuse',
  label: 'Langfuse',
  settings: [
    {
      name: BASE_URL,
      required: true,
      secret: false,
      url: true,
      headers: false,
      label: 'Langfuse address',
      help: 'Where the server sends traces, such as https://cloud.langfuse.com, or http://langfuse-web:3000 inside Docker.',
    },
    {
      name: PUBLIC_KEY,
      required: true,
      secret: false,
      url: false,
      headers: false,
      label: 'Public key',
      help: "From your Langfuse project's settings, under API keys. It starts with pk-lf-.",
    },
    {
      name: SECRET_KEY,
      required: true,
      secret: true,
      url: false,
      headers: false,
      label: 'Secret key',
      help: 'Made together with the public key. It starts with sk-lf-. It is saved encrypted and never shown again.',
    },
    {
      name: PUBLIC_URL,
      required: false,
      secret: false,
      url: true,
      headers: false,
      label: 'Link address',
      help: 'The address your browser opens for "Open in Langfuse" on a run. Leave it empty when it is the same as the Langfuse address.',
    },
  ],

  destination(values) {
    return { url: `${base(values)}/api/public/otel/v1/traces`, headers: authHeader(values) }
  },

  async recordScores(values, run, scores): Promise<ScorePostOutcome> {
    let failed = 0
    let lastError: string | undefined
    for (const score of scores) {
      const r = await postScore(values, run.traceId, score)
      if (!r.ok) { failed++; lastError = r.problem }
    }
    return { failed, ...(lastError ? { lastError } : {}) }
  },

  async traceUrl(values, traceId) {
    const projectId = await lookupProjectId(values)
    if (!projectId) return null
    const linkBase = (values[PUBLIC_URL] ?? base(values)).replace(/\/+$/, '')
    return `${linkBase}/project/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`
  },

  async testConnection(values) {
    const r = await fetchProject(values)
    if (r.ok) return { ok: true }
    if (r.status === 401 || r.status === 403) return { ok: false, problem: 'refused' }
    if (r.status === 0) return { ok: false, problem: r.timedOut ? 'timeout' : 'unreachable' }
    return { ok: false, problem: 'not-this-tool' }
  },

  refusedMessage: 'Langfuse refused the keys. Check the public and secret key.',

  testTraceHint() {
    return 'Open Langfuse and look under Traces.'
  },
}
