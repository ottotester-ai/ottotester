/**
 * Frontend error tracking — `@sentry/react` SDK pointed at Sentry SaaS.
 * Mirrors the backend's `infrastructure/observability/
 * errorTracking.ts` design but for the browser surface: uncaught JS
 * errors, unhandled promise rejections, and explicit captures from the
 * React error boundary.
 *
 * Phoenix does not capture browser errors today — it only sees the
 * backend's OTel spans. Sentry fills the gap so a customer hitting
 * a TypeScript runtime error in the SPA surfaces as a fingerprinted
 * event alongside server errors, with the same dedup + auto-issue
 * flow.
 *
 * Disabled mode: when `VITE_SENTRY_DSN` is unset, `initErrorTracking`
 * is a no-op and `captureExplicit` does nothing. Contributors without
 * a configured DSN ship a clean bundle that does not phone home.
 *
 * Privacy rails:
 *   - `dataCollection` set to the restrictive level — no IP, user
 *     info, cookies or bodies attached (`SENTRY_DATA_COLLECTION`).
 *   - `beforeSend` strips known-credential field VALUES (by case-
 *     insensitive key match) from `event.extra`, `event.contexts`,
 *     and `breadcrumb.data`. URL / query-string scrubbing is NOT
 *     done here today — `dataCollection` already keeps Sentry
 *     from harvesting cookie headers / IP / UA in the first place,
 *     and the browser SDK does not capture HTTP request bodies. If a
 *     surface ever lands here that puts credentials into URLs or
 *     query strings (none today), extend the scrubber to walk those.
 *   - The DSN is a "public" token by Sentry's design — it's safe to
 *     ship in a browser bundle. Sentry rate-limits on the server
 *     side; abuse of a public DSN affects only that project's quota.
 *
 * No vendor lock-in: pure `@sentry/react` pointing at a DSN. Swapping
 * to a different provider later goes through the errorReporter
 * adapter — see `lib/errorReporter/index.ts`.
 */
import * as Sentry from '@sentry/react'

let _initialized = false

/** Headers and query parameters that name a person or their address. */
const IDENTIFYING_KEYS = ['forwarded', '-ip', 'remote-', 'via', '-user']

/**
 * What Sentry may collect, set category by category: the restrictive
 * level Sentry 10 applied when `sendDefaultPii` was off. Sentry 11
 * collects every category below when the option is left out. The server
 * keeps the same list in its own error tracking; the two apps share no
 * code. Exported so a test holds every category closed.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { deny: IDENTIFYING_KEYS }, response: { deny: IDENTIFYING_KEYS } },
  httpBodies: [],
  urlQueryParams: { deny: IDENTIFYING_KEYS },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
} satisfies NonNullable<Sentry.BrowserOptions['dataCollection']>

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
  'authorization',
])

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

/**
 * Initialize the SDK. Call once from `main.tsx` before `ReactDOM.render`.
 * No-op when `VITE_SENTRY_DSN` is unset OR when called twice.
 */
export function initErrorTracking(): void {
  if (_initialized) return

  const dsn = import.meta.env.VITE_SENTRY_DSN as string | undefined
  if (!dsn) return

  const environment =
    (import.meta.env.VITE_SENTRY_ENVIRONMENT as string | undefined) ||
    (import.meta.env.MODE === 'production' ? 'prod' : 'local')
  const release = import.meta.env.VITE_SENTRY_RELEASE as string | undefined

  Sentry.init({
    dsn,
    environment,
    release: release || undefined,

    // Collect nothing personal. Sentry 11 replaced `sendDefaultPii`
    // with this option and, left unset, collects user info and IP,
    // cookies, request and response bodies and more. Every category is
    // set to the restrictive level Sentry 10 used, matching the server.
    dataCollection: SENTRY_DATA_COLLECTION,

    // Phoenix owns trace surface; we only want error events.
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,

    integrations: [
      // Keep the default unhandled-error / unhandled-rejection
      // listeners; drop tracing / browser-profiling / replay
      // integrations the default config would auto-register. The
      // explicit list keeps the bundle small and the event surface
      // narrow.
      Sentry.browserApiErrorsIntegration(),
      Sentry.globalHandlersIntegration({
        onerror: true,
        onunhandledrejection: true,
      }),
      Sentry.linkedErrorsIntegration(),
      Sentry.httpContextIntegration(),
      Sentry.dedupeIntegration(),
    ],

    beforeSend(event) {
      try {
        if (event.extra) {
          event.extra = scrubFieldsByKey(event.extra) as typeof event.extra
        }
        if (event.contexts) {
          event.contexts = scrubFieldsByKey(event.contexts) as typeof event.contexts
        }
        if (event.breadcrumbs) {
          event.breadcrumbs = event.breadcrumbs.map((b) => ({
            ...b,
            data: b.data ? (scrubFieldsByKey(b.data) as typeof b.data) : b.data,
          }))
        }
      } catch {
        // Fail closed: if scrub crashes, drop structured payload data
        // rather than ship raw values.
        event.extra = undefined
        event.contexts = undefined
      }
      return event
    },
  })

  _initialized = true
}

/**
 * Capture an exception explicitly. Useful from React error boundaries
 * + try/catch blocks that swallow the error to surface a recoverable
 * UI state. No-op when SDK is not initialized.
 */
export function captureExplicit(
  error: unknown,
  ctx?: { component?: string; extra?: Record<string, unknown> },
): void {
  if (!_initialized) return
  try {
    Sentry.withScope((scope) => {
      if (ctx?.component) scope.setTag('component', ctx.component)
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
 * React error boundary wrapper. Catches errors thrown during render,
 * constructor, and lifecycle methods within a subtree, and ships them
 * to Sentry before rendering the fallback. Re-exports
 * `Sentry.ErrorBoundary` directly so the consumer can use the full
 * prop surface (`fallback`, `onReset`, `showDialog`, etc.).
 *
 * What the boundary does NOT catch (React's design, not ours):
 *   - Errors thrown inside event handlers (use try/catch + `captureExplicit`)
 *   - Errors thrown asynchronously inside effects, timeouts, or promises
 *     (use try/catch in the async body or attach `.catch(captureExplicit)`)
 *   - SSR errors (we are an SPA — irrelevant here)
 *
 * The two SDK integrations (`globalHandlersIntegration` +
 * `browserApiErrorsIntegration`) cover the gaps the boundary doesn't:
 * they install `window.onerror` + `unhandledrejection` listeners and
 * wrap browser API callbacks (setTimeout, addEventListener) to capture
 * async errors. The boundary is layered ON TOP of those, not the only
 * capture surface.
 */
export const ErrorBoundary = Sentry.ErrorBoundary
