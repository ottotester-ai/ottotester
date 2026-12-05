/**
 * Arize Phoenix: the Phoenix tracing tool's adapter (see
 * `TracingToolAdapter` in `provider.ts`). Selected by
 * `TRACING_TOOL=phoenix`, or by `PHOENIX_ENDPOINT` alone when
 * `TRACING_TOOL` is unset (see `tracingTools.ts`).
 *
 * What is Phoenix's, and only Phoenix's:
 *   - Traces go to `${PHOENIX_ENDPOINT}/v1/traces` as OTLP protobuf, with
 *     an optional Bearer key and optional extra headers
 *     (`PHOENIX_HEADERS`, for a proxy or a hosted Phoenix). Phoenix files
 *     each trace under the project named in the
 *     `openinference.project.name` resource attribute, which the sender
 *     adds to every batch, so a changed project applies with no restart.
 *   - Scores attach as span notes ("annotations") on the run's top span,
 *     through `POST /v1/span_annotations`. The span has to exist in
 *     Phoenix first, which is why the provider posts them only after the
 *     run's trace is flushed.
 *   - A trace page lives at `/projects/<project id>/traces/<trace id>` on
 *     the address a browser can reach (`PHOENIX_PUBLIC_URL`, not the
 *     docker-internal endpoint). The project's id, a short encoded
 *     string, not its name: an address with the name opens Phoenix's
 *     error page. The id is looked up once by name and remembered.
 *
 * The span calls themselves are plain OpenTelemetry and live in
 * `otelProvider.ts`, shared with every other tool.
 */
import { SEMRESATTRS_PROJECT_NAME } from '@arizeai/openinference-semantic-conventions'

import type {
  ScoreInput,
  ToolSettingValues,
  TracingToolAdapter,
  ScorePostOutcome,
} from './provider.js'
import { parseHeaderSetting } from './headerSetting.js'

const ENDPOINT = 'PHOENIX_ENDPOINT'
const API_KEY = 'PHOENIX_API_KEY'
const PROJECT = 'PHOENIX_PROJECT'
const PUBLIC_URL = 'PHOENIX_PUBLIC_URL'
const HEADERS = 'PHOENIX_HEADERS'

/** How long a call to Phoenix may take before it counts as unreachable.
 * Keeps a dead Phoenix from holding up the start-up check or a page. */
const REQUEST_TIMEOUT_MS = 5_000

function base(values: ToolSettingValues): string {
  return (values[ENDPOINT] ?? '').replace(/\/+$/, '')
}

function project(values: ToolSettingValues): string {
  return values[PROJECT] ?? 'default'
}

/** Every request to Phoenix carries these: the extra headers, for a
 * proxy or a hosted Phoenix, then the key, which always wins. A headers
 * value that does not read is left out here; the save check refuses one
 * typed on the page, and the settings file is the operator's to fix. */
function requestHeaders(values: ToolSettingValues): Record<string, string> {
  const raw = values[HEADERS]
  const parsed = raw ? parseHeaderSetting(raw) : null
  const extra = parsed?.ok ? parsed.headers : {}
  const key = values[API_KEY]
  return key ? { ...extra, Authorization: `Bearer ${key}` } : extra
}

/** True for the error fetch throws when its time limit runs out. */
function isTimeout(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

/** A response body as text, capped, for a log line. */
async function safeReadResponseText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500)
  } catch {
    return '<unreadable body>'
  }
}

/** POST one auditor score as a note on the run's top span. The one
 * builder for the note body.
 *
 * `sync=true`: scores are few, and a reader may look right after a run,
 * so synchronous ingest buys read-your-writes for a few ms.
 * `identifier: runId` keeps Phoenix from overwriting a same-named note;
 * each (name, run) pair is sent once and a rerun gets a fresh run id. */
async function postSpanAnnotation(
  values: ToolSettingValues,
  spanId: string,
  input: ScoreInput,
): Promise<{ ok: true } | { ok: false; problem: string }> {
  try {
    const res = await fetch(`${base(values)}/v1/span_annotations?sync=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...requestHeaders(values) },
      body: JSON.stringify({
        data: [{
          span_id: spanId,
          name: input.name,
          annotator_kind: 'LLM',
          result: {
            score: input.value,
            ...(input.comment ? { explanation: input.comment } : {}),
          },
          identifier: input.runId,
          metadata: { runId: input.runId },
        }],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (res.ok) return { ok: true }
    return { ok: false, problem: `status ${res.status}: ${await safeReadResponseText(res)}` }
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : String(err) }
  }
}

// Project id lookups by (endpoint, project name). The lookup itself is
// kept, not just its answer, so the many links one page builds at once
// share a single request. Only a found id stays: a project Phoenix has
// not created yet (it makes one on the first trace) is asked again.
const projectIds = new Map<string, Promise<string | null>>()

function lookupProjectId(values: ToolSettingValues): Promise<string | null> {
  const key = `${base(values)}\n${project(values)}`
  let pending = projectIds.get(key)
  if (!pending) {
    const lookup = fetchProjectId(values)
    pending = lookup
    projectIds.set(key, lookup)
    void lookup.then((id) => {
      if (!id && projectIds.get(key) === lookup) projectIds.delete(key)
    })
  }
  return pending
}

/** Ask Phoenix for the project's id by name. Never throws. */
async function fetchProjectId(values: ToolSettingValues): Promise<string | null> {
  try {
    const res = await fetch(`${base(values)}/v1/projects/${encodeURIComponent(project(values))}`, {
      headers: { Accept: 'application/json', ...requestHeaders(values) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { data?: { id?: unknown } }
    const id = body.data?.id
    return typeof id === 'string' && id.length > 0 ? id : null
  } catch {
    return null
  }
}

/** Forget looked-up project ids. Tests only. */
export function __resetPhoenixProjectIdsForTesting(): void {
  projectIds.clear()
}

export const phoenixTool: TracingToolAdapter = {
  id: 'phoenix',
  label: 'Phoenix',
  settings: [
    {
      name: ENDPOINT,
      required: true,
      secret: false,
      url: true,
      headers: false,
      label: 'Phoenix address',
      help: 'Where the server sends traces. Inside Docker this is usually http://phoenix:6006.',
    },
    {
      name: API_KEY,
      required: false,
      secret: true,
      url: false,
      headers: false,
      label: 'API key',
      help: 'Only needed when your Phoenix asks for one. It is saved encrypted and never shown again.',
    },
    {
      name: PROJECT,
      required: false,
      secret: false,
      url: false,
      headers: false,
      label: 'Project name',
      help: "Phoenix groups traces by project. This install's traces go under this name. With none, they go under \"default\".",
    },
    {
      name: PUBLIC_URL,
      required: false,
      secret: false,
      url: true,
      headers: false,
      label: 'Link address',
      help: 'The address your browser opens for "Open in Phoenix" on a run. It is often different from the Phoenix address above. With none, runs show no Phoenix link.',
    },
    {
      name: HEADERS,
      required: false,
      secret: true,
      url: false,
      headers: true,
      label: 'Headers',
      help: 'Extra headers sent with each trace, for a proxy or a hosted Phoenix. Write each name and value in quotes, inside braces, as shown. Saved encrypted and never shown again.',
    },
  ],

  destination(values) {
    return { url: `${base(values)}/v1/traces`, headers: requestHeaders(values) }
  },

  resourceAttributes(values) {
    return { [SEMRESATTRS_PROJECT_NAME]: project(values) }
  },

  async recordScores(values, run, scores): Promise<ScorePostOutcome> {
    let failed = 0
    let lastError: string | undefined
    for (const score of scores) {
      const r = await postSpanAnnotation(values, run.rootSpanId, score)
      if (!r.ok) { failed++; lastError = r.problem }
    }
    return { failed, ...(lastError ? { lastError } : {}) }
  },

  async traceUrl(values, traceId) {
    const publicUrl = values[PUBLIC_URL]
    if (!publicUrl) return null
    const projectId = await lookupProjectId(values)
    if (!projectId) return null
    return `${publicUrl.replace(/\/+$/, '')}/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`
  },

  /** Phoenix's project list answers JSON whose `data` is a list.
   * Anything else at the address, even a 200 (a web page, another API,
   * `{"data": null}`), is not Phoenix. */
  async testConnection(values) {
    try {
      const res = await fetch(`${base(values)}/v1/projects?limit=1`, {
        headers: { Accept: 'application/json', ...requestHeaders(values) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (res.status === 401 || res.status === 403) return { ok: false, problem: 'refused' }
      if (!res.ok) return { ok: false, problem: 'not-this-tool' }
      const body = (await res.json().catch(() => null)) as { data?: unknown } | null
      return Array.isArray(body?.data) ? { ok: true } : { ok: false, problem: 'not-this-tool' }
    } catch (err) {
      return { ok: false, problem: isTimeout(err) ? 'timeout' : 'unreachable' }
    }
  },

  refusedMessage: "Phoenix refused the API key. Check it, or remove it if your Phoenix doesn't use one.",

  testTraceHint(values) {
    return `Open Phoenix and look in the "${project(values)}" project.`
  },
}
