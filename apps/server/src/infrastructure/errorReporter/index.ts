/**
 * Error reporter adapter — public surface app code uses to report
 * errors.
 *
 * This file exists to hide the concrete error-capture vendor from app
 * code. Application modules (route handlers, agent runners, the
 * orchestrator) import `getErrorReporter()` from here and call the
 * `ErrorReporter` methods. They MUST NOT import from `@sentry/*`
 * directly — the acceptance check is `git grep "@sentry/"` returning
 * matches ONLY inside this module's implementation files.
 *
 * Why this layer exists
 * ─────────────────────
 * The primary integration wires the Sentry SDK pointed at
 * Sentry SaaS. The operator may later want to:
 *   - Revert error capture entirely — one env var flip
 *     (`ERROR_REPORTER_ENABLED=false`)
 *   - Swap the SDK for a different provider that uses different code
 *     (e.g. Highlight.io, PostHog, Bugsnag) — the new provider gets a
 *     new branch in `createReporter()` below; app code stays untouched.
 *
 * Without the adapter, every one of those is a multi-PR codebase
 * sweep. With it, they are a config change.
 *
 * Master toggle
 * ─────────────
 * `ERROR_REPORTER_ENABLED=true|false`. When `false` (the default), the
 * adapter returns a no-op implementation — every method is a no-op
 * except for `captureException` / `captureMessage`, which log at
 * `console.warn` so operators still see the error locally even when
 * remote capture is off. A deploy that omits the env var ships with
 * capture OFF; no accidental event leakage.
 *
 * Provider parameter
 * ──────────────────
 * `ERROR_REPORTER_PROVIDER=sentry-saas|none`. Default `none`. The
 * `sentry-saas` value routes through the `@sentry/node` SDK pointed
 * at the operator's Sentry SaaS DSN. A future provider that needs
 * different SDK code adds a new branch to `createReporter()`.
 *
 * Revert path
 * ───────────
 * Set `ERROR_REPORTER_ENABLED=false` in the deploy env and restart.
 * All capture stops; the rest of the system is unaffected. No
 * application code needs to change.
 */

/**
 * Context attached to a single capture call. `tags` become
 * fingerprint-relevant indexed labels; `extra` is unstructured payload
 * attached to the event for triage. `level` overrides the default
 * `'error'` severity.
 */
export interface ErrorContext {
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  level?: 'info' | 'warn' | 'error' | 'fatal'
}

/**
 * Vendor-neutral error reporter surface. Modeled on the Sentry SDK's
 * top-level API because that's the de-facto industry shape — most
 * SDKs (Bugsnag, Rollbar, Highlight, Honeybadger) expose the same
 * shape under different names. A future provider whose SDK uses a
 * different idiom adapts inside its implementation file; app code
 * stays at this shape.
 *
 * `flush` returns `true` when in-flight events were transmitted
 * within the timeout, `false` otherwise. Callers in graceful-shutdown
 * paths await it but don't gate exit on the result.
 */
export interface ErrorReporter {
  /** Capture a thrown exception. Best-effort: never throws. */
  captureException(err: unknown, context?: ErrorContext): void
  /** Capture an unstructured message. Default level is `'info'`. */
  captureMessage(
    message: string,
    level?: 'info' | 'warn' | 'error',
    context?: ErrorContext,
  ): void
  /** Attach structured context to all subsequent events on the
   * current scope (request scope, agent scope, etc.). */
  setContext(name: string, ctx: Record<string, unknown>): void
  /** Append a breadcrumb to the trail attached to the next event. */
  addBreadcrumb(crumb: {
    category: string
    message: string
    level?: string
    data?: Record<string, unknown>
  }): void
  /** Identify the user-or-actor on subsequent events. `null` clears. */
  setUser(user: { id?: string; workspaceId?: string } | null): void
  /** Indexed key/value tag on subsequent events. */
  setTag(key: string, value: string): void
  /** Flush queued events. Best-effort, bounded by `timeout` ms. */
  flush(timeout?: number): Promise<boolean>
}

/**
 * Resolved configuration the adapter reads at init time. Captured in
 * one place so the boot code is straight-line and the no-op decision
 * is grep-able from a single function.
 */
interface ReporterConfig {
  enabled: boolean
  provider: 'sentry-saas' | 'none'
}

/**
 * Read + sanity-check the env-driven config. Centralizes the parsing
 * rules so the boot path and any future diagnostics agree:
 *   - `ERROR_REPORTER_ENABLED` defaults to `false`; only literal
 *     `'true'` (case-insensitive, trimmed) flips it on. Defense
 *     against typos like `enabled` / `1` being treated as truthy when
 *     the operator's intent was unclear — the safest default is OFF.
 *   - `ERROR_REPORTER_PROVIDER` defaults to `'none'`. `'sentry-saas'`
 *     is the only currently valid value; anything else (typo, future
 *     provider) is downgraded to `'none'` so the adapter no-ops
 *     rather than silently routing somewhere unintended.
 */
function readConfig(): ReporterConfig {
  const enabled = (process.env.ERROR_REPORTER_ENABLED ?? '').trim().toLowerCase() === 'true'
  const providerRaw = (process.env.ERROR_REPORTER_PROVIDER ?? '').trim().toLowerCase()
  let provider: ReporterConfig['provider'] = 'none'
  if (providerRaw === 'sentry-saas') provider = 'sentry-saas'
  return { enabled, provider }
}

/**
 * No-op reporter. Returned when capture is disabled (master toggle off
 * OR provider unrecognized). `captureException` / `captureMessage`
 * still log via `console.warn` so a contributor without a configured
 * provider sees the error surface locally — silence here would mask
 * real bugs.
 */
function createNoopReporter(): ErrorReporter {
  return {
    captureException(err, ctx) {
      // Surface to the local console so a dev running with capture
      // off doesn't have an error swallowed silently. The full error
      // is what the operator would have triaged in Sentry — emit it
      // where they can see it now.
      const message = err instanceof Error ? err.stack ?? err.message : String(err)
      console.warn('[errorReporter:noop] captureException', message, ctx)
    },
    captureMessage(message, level, ctx) {
      console.warn(`[errorReporter:noop] captureMessage [${level ?? 'info'}]`, message, ctx)
    },
    setContext() {
      // No-op — context is only meaningful when events ship.
    },
    addBreadcrumb() {
      // No-op — breadcrumbs are only meaningful when events ship.
    },
    setUser() {
      // No-op.
    },
    setTag() {
      // No-op.
    },
    async flush() {
      // No-op — nothing was queued; the contract returns `true` so
      // callers in graceful-shutdown paths don't treat it as a failure.
      return true
    },
  }
}

/**
 * Build a reporter targeting the existing Sentry-SDK implementation
 * (`./sentryReporter.ts`). The DSN — `SENTRY_DSN_BACKEND` — points the
 * SDK at the operator's Sentry SaaS project. A future provider needing
 * different SDK code adds a new module + branch here.
 *
 * Dynamic import keeps `@sentry/*` out of the require graph when the
 * adapter is in no-op mode — a deploy with `ERROR_REPORTER_ENABLED=false`
 * never instantiates the Sentry SDK, so the master-toggle revert is
 * truly a no-op (no transport, no integration hooks, no OTel span
 * processor wiring).
 */
function createSentryReporter(): ErrorReporter {
  // Synchronous require via `createRequire` would also work, but the
  // module wants to stay ESM-pure. The dynamic-import path is cached
  // by the runtime after first call so the cost is paid once at boot.
  // Capture errors during init never throw — if the SDK can't load
  // for any reason, fall back to no-op so the rest of the system
  // boots cleanly.
  let impl: typeof import('./sentryReporter.js') | null = null
  let initPromise: Promise<void> | null = null

  const ensureLoaded = async (): Promise<void> => {
    if (impl) return
    if (!initPromise) {
      initPromise = import('./sentryReporter.js')
        .then((m) => {
          impl = m
          m.initSentryReporter()
        })
        .catch((err) => {
          // Best-effort: SDK load / init failure must not block app
          // code from running. Log loudly so the operator sees it.
          console.warn(
            `[errorReporter] Sentry SDK init failed; reverting to no-op for this process: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
          impl = null
        })
    }
    await initPromise
  }

  // Kick off the load eagerly so the SDK is ready by the time the
  // first capture call lands. The returned reporter still tolerates
  // pre-load capture calls (drops them); the boot path is synchronous
  // and we don't want to await the dynamic import in `init()`.
  void ensureLoaded()

  return {
    captureException(err, ctx) {
      if (!impl) {
        // Pre-load capture — best-effort drop. Surface to console so
        // dev still sees it.
        console.warn(
          '[errorReporter] capture before SDK ready; logging only',
          err instanceof Error ? err.stack ?? err.message : String(err),
          ctx,
        )
        return
      }
      impl.sentryCaptureException(err, ctx)
    },
    captureMessage(message, level, ctx) {
      if (!impl) {
        console.warn(`[errorReporter] message before SDK ready [${level ?? 'info'}]`, message, ctx)
        return
      }
      impl.sentryCaptureMessage(message, level, ctx)
    },
    setContext(name, ctx) {
      if (!impl) return
      impl.sentrySetContext(name, ctx)
    },
    addBreadcrumb(crumb) {
      if (!impl) return
      impl.sentryAddBreadcrumb(crumb)
    },
    setUser(user) {
      if (!impl) return
      impl.sentrySetUser(user)
    },
    setTag(key, value) {
      if (!impl) return
      impl.sentrySetTag(key, value)
    },
    async flush(timeout) {
      if (!impl) return true
      return impl.sentryFlush(timeout)
    },
  }
}

/**
 * Decide which concrete reporter to build based on the resolved
 * config. The matrix:
 *
 *   enabled=false  any provider   → no-op
 *   enabled=true   none           → no-op (operator didn't pick a provider)
 *   enabled=true   sentry-saas    → Sentry SDK pointed at Sentry SaaS DSN
 *
 * Returning no-op for `enabled=true, provider=none` is deliberate: it
 * surfaces the misconfig in `console.warn` (via the no-op shim) rather
 * than silently routing nowhere. The operator sees the gap in their
 * first local capture.
 */
function createReporter(config: ReporterConfig): ErrorReporter {
  if (!config.enabled) return createNoopReporter()
  switch (config.provider) {
    case 'sentry-saas':
      return createSentryReporter()
    case 'none':
      return createNoopReporter()
  }
}

let _reporter: ErrorReporter | null = null

/**
 * Lazy singleton. App code calls `getErrorReporter()` at every capture
 * site; the first call constructs the reporter per env, subsequent
 * calls return the cached instance. This matches the observability
 * provider's pattern and avoids forcing every consumer to thread the
 * reporter through.
 */
export function getErrorReporter(): ErrorReporter {
  if (!_reporter) {
    _reporter = createReporter(readConfig())
  }
  return _reporter
}

/**
 * Explicit boot-time init. Optional — the lazy singleton path also
 * works — but calling it from the server entry point makes the
 * provider-decision visible in startup logs and lets the boot
 * sequence guarantee the SDK is constructed before the first request.
 *
 * Safe to call multiple times; subsequent calls are no-ops.
 */
export function initErrorReporter(): void {
  if (_reporter) return
  const config = readConfig()
  _reporter = createReporter(config)
  console.log(
    `[errorReporter] initialized — enabled=${config.enabled} provider=${config.provider}`,
  )
}

/**
 * Reset the singleton. Tests use this between cases so a stale
 * provider doesn't leak across them. Production code never calls it.
 */
export function __resetReporterForTesting(): void {
  _reporter = null
}

/**
 * Express error middleware. Re-exported here (rather than in
 * `expressMiddleware.ts` only) so app code has a single import path
 * for everything the adapter exposes — see `apps/server/src/index.ts`
 * where one `import { initErrorReporter, getErrorReporter,
 * expressErrorHandler } from '.../errorReporter/index.js'` is the
 * total adapter surface used by the boot code.
 */
export { expressErrorHandler } from './expressMiddleware.js'
