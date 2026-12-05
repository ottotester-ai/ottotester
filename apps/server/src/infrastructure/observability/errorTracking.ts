/**
 * Error tracking — Sentry SDK init pointed at Sentry SaaS.
 * Lives next to Phoenix's OTel init under
 * `infrastructure/observability/` because the two surfaces are siblings,
 * not separate concerns: Phoenix owns LLM/agent trace context, this
 * module owns error fingerprint + dedup + auto-issue creation.
 *
 * Design rails:
 *
 *   1. **Tool-fit observability split.** Phoenix owns the
 *      OpenTelemetry pipeline and the LLM/agent trace tree; Sentry owns
 *      errors. `@sentry/node` 11 leaves OpenTelemetry setup to the host
 *      by default (`enableOpenTelemetrySetup` is false), so it never
 *      stands up a competing tracer provider. The `tracesSampler` below
 *      is kept, but Sentry receives no spans in this setup: the HTTP
 *      tracing integrations are filtered out, and Sentry 11 has no way
 *      to turn our OpenTelemetry spans into Sentry spans (it removed the
 *      span processor that tried to; under OpenTelemetry 2.x it never
 *      attached anyway). Backend APM in Sentry would mean exporting the
 *      spans over OTLP to Sentry's endpoint (`getOtlpTracesEndpoint`).
 *
 *   2. **OTel trace ID propagation.** `Sentry.openTelemetryIntegration()`
 *      attaches each captured event to the OpenTelemetry span active at
 *      that moment, so the event carries the trace ID of the span
 *      registered via `initOtel()`. Both capture helpers (`captureExplicit`
 *      here and the error reporter's) also stamp it directly as the
 *      `trace_id` tag, through `tagActiveTraceId`. Then, on the way out,
 *      `beforeSend` adds `trace_tool` and `trace_url` for any event that
 *      has the tag and a tracing tool on: a link to that trace in the
 *      tool, built by the tool's adapter, for the auto-filed GitHub issue
 *      body. One place, so every way an error is captured gets the link.
 *
 *   3. **Privacy mandatory.** `dataCollection` is set explicitly to the
 *      restrictive level: no user info or IP address, no cookies, no
 *      request or response bodies, no database query data and no AI
 *      inputs or outputs. Sentry 11 collects all of those when the
 *      option is left unset. `beforeSend` runs the existing redaction primitive
 *      (`maskRecursive`) on `event.request.headers`, `event.request.data`,
 *      `event.extra`, `event.contexts` so registered run-time bearers
 *      (login.gov tokens, etc.) are scrubbed. A static field-name
 *      allowlist (`SCRUB_HEADERS` + `SCRUB_FIELDS`) covers
 *      auth-credentials patterns the bearer registry can't know about
 *      because they're hard-coded in customer scripts.
 *
 *   4. **No vendor lock-in.** Pure `@sentry/node` pointing at a DSN.
 *      Swapping to a different provider goes through the errorReporter
 *      adapter — see `infrastructure/errorReporter/index.ts`.
 *
 * Disabled mode: when `SENTRY_DSN_BACKEND` is unset/empty, this
 * module is a no-op. `captureExplicit` returns without doing anything.
 * Contributors without a configured DSN still boot cleanly.
 */
import * as Sentry from '@sentry/node'
import { trace, isSpanContextValid } from '@opentelemetry/api'
import type { Span } from '@opentelemetry/api'
import type { ErrorRequestHandler } from 'express'

import { maskRecursive } from './redaction.js'
import { activeTool, traceLinkFor } from './tracingTools.js'

let _initialized = false

/** Headers and query parameters that name a person or their address. */
const IDENTIFYING_KEYS = ['forwarded', '-ip', 'remote-', 'via', '-user']

/**
 * What Sentry may collect, set category by category. This is the
 * restrictive level Sentry 10 applied when `sendDefaultPii` was off.
 * Sentry 11's default, when the option is left out, collects every
 * category below, including AI prompts and replies. Exported so a test
 * holds every category closed.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { deny: IDENTIFYING_KEYS }, response: { deny: IDENTIFYING_KEYS } },
  httpBodies: [],
  urlQueryParams: { deny: IDENTIFYING_KEYS },
  genAI: { inputs: false, outputs: false },
  // Not in Sentry's migration table, but on by default: MCP tool
  // arguments and results, which for us carry page content.
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
} satisfies NonNullable<Sentry.NodeOptions['dataCollection']>

/** Default APM sampling — OFF. Sentry stays error-only until an
 * operator sets `SENTRY_TRACES_SAMPLE_RATE`, so the APM half stays
 * inert and only turns on when deliberately enabled. */
const DEFAULT_TRACES_SAMPLE_RATE = 0

/**
 * Resolve the backend APM sample rate from `SENTRY_TRACES_SAMPLE_RATE`.
 * Fraction of real HTTP/DB transactions sent to Sentry APM.
 * Falls back to the default (0 = off) on unset / non-numeric /
 * out-of-[0,1] values — a fallback, not a clamp, so a typo keeps the
 * documented behavior instead of silently sampling everything.
 */
export function resolveSentryTracesSampleRate(): number {
  const raw = process.env.SENTRY_TRACES_SAMPLE_RATE?.trim()
  if (!raw) return DEFAULT_TRACES_SAMPLE_RATE
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_TRACES_SAMPLE_RATE
  if (parsed < 0 || parsed > 1) return DEFAULT_TRACES_SAMPLE_RATE
  return parsed
}

/** Span/transaction names that are high-frequency background-poller
 * noise — dropped from Sentry APM (they're also filtered out of
 * Phoenix). Matched against the transaction (root) name. Outbox
 * dispatchers poll `findOneAndUpdate` every few seconds; the scheduled
 * runner polls `find`. Sending these to Sentry would flood it and burn
 * transaction quota for zero signal. */
const POLLER_NAME_PATTERNS: RegExp[] = [
  /Outbox\.(findOneAndUpdate|updateOne|find)\b/,
  /Scheduled(Job|Run)\.find\b/,
]

/**
 * Decide the Sentry APM sample rate for one transaction by its root
 * name. The keep/drop half of the tool-fit split:
 *   - AI spans (`ai.`/`agent:`/`tool:`) → 0 (Phoenix owns the agent tree)
 *   - background-poller spans → 0 (noise)
 *   - everything else (real HTTP requests, meaningful DB) → `rate`
 *
 * Pure + exported so the routing is unit-testable without standing up
 * the Sentry SDK. Sampling never decides which events carry a trace ID:
 * `openTelemetryIntegration()` links an error to the active span either
 * way, so an error during an agent run still carries the run's
 * `trace_id` even though the run is never sampled into Sentry APM.
 */
export function decideSentrySampleRate(name: string, rate: number): number {
  // A blank/unnamed root (e.g. `ctx.name` undefined) is low-signal —
  // don't sample it into APM (avoids quota burn on anonymous spans).
  if (!name.trim()) return 0
  if (name.startsWith('ai.') || name.startsWith('agent:') || name.startsWith('tool:')) return 0
  if (POLLER_NAME_PATTERNS.some((re) => re.test(name))) return 0
  return rate
}

/**
 * Header names whose values must be scrubbed before any event leaves
 * the process. Auth credentials, cookies, and API-key headers should
 * never reach the error tracker — even the existence of a value can
 * leak the shape of an authenticated request. We replace the value
 * entirely (not the key), so the operator can still see the header
 * was present.
 */
const SCRUB_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'proxy-authorization',
  'x-amz-security-token',
  'x-csrf-token',
])

/**
 * Body / extra field names that should never ship. Any object key
 * matching one of these (case-insensitive) is replaced with
 * `[REDACTED]` recursively. The list covers the obvious credential
 * patterns that show up in customer-authored Playwright scripts (the
 * runtime carries cred payloads through structured args).
 */
const SCRUB_FIELDS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'apikey',
  'api_key',
  'clientsecret',
  'client_secret',
  'privatekey',
  'private_key',
  'sessiontoken',
  'session_token',
  // Frameworks frequently lift the `Authorization` header into a
  // structured body field of the same name; scrub it from bodies as
  // well as from header dictionaries (the latter handled separately
  // by SCRUB_HEADERS) so a request log that captures both ends up
  // scrubbed in both places.
  'authorization',
])

/**
 * Recursively walk `value` and replace any property whose key matches
 * `SCRUB_FIELDS` (case-insensitive) with the literal string
 * `[REDACTED]`. Combined with `maskRecursive` (which scrubs registered
 * bearer values regardless of key), this gives two layered seams:
 * key-based scrubbing for known-credential shapes + value-based
 * scrubbing for runtime bearers.
 */
function scrubFieldsByKey(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubFieldsByKey)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SCRUB_FIELDS.has(k.toLowerCase())) out[k] = '[REDACTED]'
      else out[k] = scrubFieldsByKey(v)
    }
    return out
  }
  return value
}

/** Scrub the headers object by key. Headers may be flat strings or
 * string arrays; the lookup is case-insensitive. */
function scrubHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (SCRUB_HEADERS.has(k.toLowerCase())) out[k] = '[REDACTED]'
    else out[k] = v
  }
  return out
}

/**
 * Initialize Sentry SDK. Safe to call from the boot path; no-op when
 * `SENTRY_DSN_BACKEND` is unset or when this function has already run.
 *
 * Call it after `initOtel()`, so the spans `openTelemetryIntegration()`
 * links events to come from the tracer provider Phoenix registered.
 */
export function initErrorTracking(): void {
  if (_initialized) return

  const dsn = process.env.SENTRY_DSN_BACKEND?.trim()
  if (!dsn) {
    // Disabled — clearing the DSN is the documented kill switch.
    // Backend boots fine without error capture.
    return
  }

  const environment = process.env.SENTRY_ENVIRONMENT?.trim() || 'local'
  const release = process.env.SENTRY_RELEASE?.trim() || undefined

  Sentry.init({
    dsn,
    environment,
    release,

    // Collect nothing personal. Sentry 11 replaced `sendDefaultPii`
    // with this option and, left unset, collects user info and IP,
    // cookies, request and response bodies, database queries and AI
    // inputs and outputs (an agent's prompts and the model's replies).
    // Every category is set to the restrictive level Sentry 10 used.
    // The `beforeSend` scrubber adds a second layer of defense for
    // fields that slip in anyway.
    dataCollection: SENTRY_DATA_COLLECTION,

    // Backend APM. Phoenix owns the LLM/agent tree; Sentry
    // owns errors + HTTP/DB performance. The sampler routes by the
    // transaction's root name: AI spans and background pollers → 0
    // (Phoenix-only / noise), everything else → the env-configured
    // rate. Default rate is 0, so APM is OFF until an operator sets
    // `SENTRY_TRACES_SAMPLE_RATE` — this stays inert until enabled.
    tracesSampler: (ctx) =>
      decideSentrySampleRate(String(ctx.name ?? ''), resolveSentryTracesSampleRate()),

    // CRITICAL — Phoenix already owns the OTel pipeline. Letting
    // Sentry stand up its own SDK would register a competing tracer
    // provider, force-flush at conflicting times, and double-record
    // HTTP spans Phoenix already emits. `@sentry/node` 11 leaves that
    // setup off by default (`enableOpenTelemetrySetup: false`), so
    // nothing is set here; setting it to true would break Phoenix.

    // Explicit integration set — error capture, NOTHING else. Start
    // from the performance-free defaults (drops HTTP / fs / express
    // tracing integrations) and filter to just the unhandled-error
    // catchers + context-line / linked-error / RequestData helpers.
    // RequestData is kept because it's the integration that populates
    // `event.request` from Express's `req` — without it we lose the
    // URL / method context that makes errors actionable.
    // `openTelemetryIntegration()` links each event to the active
    // OpenTelemetry span, which is how an event gets its run's trace ID.
    //
    // `defaultIntegrations: false` is what makes the list the whole set:
    // Sentry APPENDS an `integrations` array to its defaults rather than
    // replacing them, so without it the HTTP, Express, database and other
    // tracing integrations stayed installed, and in Sentry 11 the HTTP one
    // creates spans of its own. The HTTP integration is added back with
    // spans, trace headers and outgoing-request breadcrumbs off: it is the
    // piece that records the incoming request `RequestData` reads, so
    // errors keep their URL and method. Phoenix's OpenTelemetry setup
    // already propagates `traceparent`, and outgoing URLs can carry tokens
    // in their query strings.
    defaultIntegrations: false,
    integrations: [
      ...Sentry.getDefaultIntegrationsWithoutPerformance().filter(
        (i) =>
          i.name === 'OnUncaughtException' ||
          i.name === 'OnUnhandledRejection' ||
          i.name === 'ContextLines' ||
          i.name === 'LinkedErrors' ||
          i.name === 'RequestData',
      ),
      Sentry.httpIntegration({ spans: false, tracePropagation: false, breadcrumbs: false }),
      Sentry.openTelemetryIntegration(),
    ],

    // The privacy scrub. Runs on the event AFTER all integrations
    // have populated it but BEFORE transmission. Order of operations:
    //   1. Scrub known credential header values by name
    //   2. Scrub known credential body / extra field values by name
    //   3. Apply `maskRecursive` for currently-registered bearers
    //      (login.gov tokens etc. that the orchestrator added at
    //      run start)
    async beforeSend(event) {
      // First, while the tags are still the caller's: the trace link.
      // Best-effort and bounded by the adapter's own timeout.
      await addTraceLink(event)
      try {
        if (event.request?.headers) {
          event.request.headers = scrubHeaders(
            event.request.headers as Record<string, unknown>,
          ) as Record<string, string>
        }
        if (event.request?.data !== undefined) {
          event.request.data = maskRecursive(
            scrubFieldsByKey(event.request.data),
          )
        }
        if (event.extra) {
          event.extra = maskRecursive(
            scrubFieldsByKey(event.extra),
          ) as typeof event.extra
        }
        if (event.contexts) {
          event.contexts = maskRecursive(
            scrubFieldsByKey(event.contexts),
          ) as typeof event.contexts
        }
        if (event.breadcrumbs) {
          event.breadcrumbs = event.breadcrumbs.map((b) => ({
            ...b,
            data: b.data
              ? (maskRecursive(scrubFieldsByKey(b.data)) as typeof b.data)
              : b.data,
          }))
        }
      } catch {
        // A scrub failure must NOT block transmission — but the event
        // still has to be considered scrubbed. If we can't scrub, drop
        // EVERY structured payload surface that might carry credentials,
        // INCLUDING headers (RequestData populates `event.request.headers`
        // from Express's `req` before `beforeSend` runs, so a partial
        // scrub crash that already cleared `data` but never reached
        // headers would still leak the `Authorization` value). Defense-
        // in-depth: if the scrubber is broken, refuse to ship structured
        // payload data on every field that could carry creds.
        if (event.request) {
          event.request.headers = undefined
          event.request.cookies = undefined
          event.request.data = '[scrub-failed]'
        }
        event.extra = undefined
        event.contexts = undefined
        event.breadcrumbs = undefined
      }
      return event
    },
  })

  // No span processor to wire: Sentry 11 removed the one that turned
  // OpenTelemetry spans into Sentry spans (and under OpenTelemetry 2.x
  // the tracer provider no longer had the `addSpanProcessor` hook it
  // relied on, so it had silently never attached). The global propagator
  // is left alone, so W3C `traceparent` propagation for the tracing tool
  // is unchanged. Both capture helpers stamp the active trace ID directly
  // (`tagActiveTraceId`) as a defense-in-depth fallback.

  _initialized = true
  console.log(
    `[errorTracking] Sentry SDK initialized — environment=${environment} release=${release ?? '(unset)'}`,
  )
}

/**
 * Capture an exception explicitly. Use at known-painful seams the
 * SDK's unhandled-exception catcher would miss — e.g. an agent runner
 * that catches an LLM error, logs it, and returns an error result
 * instead of rethrowing. The tracing tool's trace still carries the full
 * agent span; this layers a fingerprinted event on top.
 *
 * No-op when SDK is not initialized (DSN unset). Best-effort: a
 * capture failure must not crash the caller's recovery path.
 *
 * `component` is a hint the GitHub-integration uses to infer the
 * area label on the auto-filed issue ("agent:planner", "route:runs",
 * "scheduler:dispatch"). Stays optional; the SDK still captures the
 * event without it.
 */
export function captureExplicit(
  error: unknown,
  ctx?: { component?: string; extra?: Record<string, unknown> },
): void {
  if (!_initialized) return
  try {
    Sentry.withScope((scope) => {
      if (ctx?.component) scope.setTag('component', ctx.component)
      tagActiveTraceId(scope)
      if (ctx?.extra) {
        for (const [k, v] of Object.entries(ctx.extra)) scope.setExtra(k, v)
      }
      const err = error instanceof Error ? error : new Error(String(error))
      Sentry.captureException(err)
    })
  } catch {
    // Best-effort.
  }
}

/**
 * Stamp the active OpenTelemetry span's trace id on a capture's scope,
 * as the `trace_id` tag. Called synchronously by every capture helper,
 * inside the caller's context, which is the only moment that span is
 * still the active one. Defense in depth beside
 * `openTelemetryIntegration()`: the tag is what the trace link and the
 * GitHub-issue body key on, so it must not depend on the integration.
 * An invalid (all-zero) id, which a no-op tracer hands out when tracing
 * is off, is left out.
 */
export function tagActiveTraceId(scope: Pick<Sentry.Scope, 'setTag'>): void {
  const context = (trace.getActiveSpan() as Span | undefined)?.spanContext()
  if (context && isSpanContextValid(context)) scope.setTag('trace_id', context.traceId)
}

/**
 * Add `trace_tool` and `trace_url` to an event carrying a `trace_id`
 * tag, when a tracing tool is on: the run's trace in that tool, built by
 * its adapter. Runs in `beforeSend`, so it covers every capture path.
 * Never throws; an event with no link is sent as it is. Exported for
 * tests.
 */
export async function addTraceLink(event: { tags?: Record<string, unknown> }): Promise<void> {
  const traceId = event.tags?.trace_id
  if (typeof traceId !== 'string' || !traceId || !activeTool()) return
  try {
    const link = await traceLinkFor(traceId)
    if (link) event.tags = { ...event.tags, trace_tool: link.label, trace_url: link.url }
  } catch {
    // Best-effort: the event still goes out, without the link.
  }
}

/**
 * Flush buffered events to the transport. Called from the graceful
 * shutdown path so an SDK queue with in-flight events doesn't drop
 * them on container stop.
 *
 * Best-effort: returns immediately on disabled mode; bounded by
 * `timeoutMs` so a stuck transport never blocks shutdown.
 */
export async function flushErrorTracking(timeoutMs = 2000): Promise<void> {
  if (!_initialized) return
  try {
    await Sentry.flush(timeoutMs)
  } catch {
    // Best-effort.
  }
}

/**
 * Express error middleware. Mount LAST after all routes. Captures
 * any error that reaches Express's default error handler — covers
 * route handlers that throw without catching, and `next(err)` from
 * deeper middleware.
 *
 * No-op when SDK is not initialized. Always calls `next(err)` so the
 * default Express error handler still runs (or any subsequent
 * middleware the operator mounted).
 */
export function expressErrorHandler(): ErrorRequestHandler {
  return (err, req, res, next) => {
    captureExplicit(err, {
      component: 'route:express',
      extra: {
        url: req.originalUrl ?? req.url,
        method: req.method,
      },
    })
    next(err)
  }
}
