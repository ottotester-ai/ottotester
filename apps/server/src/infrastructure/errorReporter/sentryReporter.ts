/**
 * Sentry-backed reporter implementation.
 *
 * This file is the ONLY place in `apps/server/src` (outside of
 * `infrastructure/observability/errorTracking.ts` — which it
 * delegates init to) that imports from `@sentry/*`. The acceptance
 * grep `git grep "@sentry/" apps/server/src` MUST return matches
 * only inside this directory and the existing `errorTracking.ts`.
 *
 * Why two server-side files import `@sentry/*`
 * ───────────────────────────────────────────
 * `errorTracking.ts` was the primary integration — it
 * carries the Sentry `init()` call with OTel-trace-id wiring, the
 * privacy `beforeSend` scrubber, and an Express error middleware.
 * The Swappability follow-up adds this adapter on top: a thin
 * `Sentry.withScope` wrapper that adds the surface app code calls
 * through (`captureException`, `captureMessage`, `setContext`,
 * `addBreadcrumb`, `setUser`, `setTag`, `flush`). We do not duplicate
 * the init logic — `initSentryReporter()` here re-uses
 * `initErrorTracking()` from `observability/errorTracking.ts` so the
 * carefully-tuned integration set + scrub pipeline are not forked.
 *
 * Two files import `@sentry/*` because the adapter wrappers are
 * structurally simpler and the orchestrator-level wrappers
 * (`expressErrorHandler`, the OTel span processor wiring) belong with
 * the init, not with the per-call wrappers. Both files stay inside
 * the adapter boundary; app code never imports from either of them
 * directly.
 */
import * as Sentry from '@sentry/node'
import {
  initErrorTracking,
  flushErrorTracking,
  tagActiveTraceId,
} from '@server/infrastructure/observability/errorTracking.js'

import type { ErrorContext } from './index.js'

let _initialized = false

/**
 * Init the underlying Sentry SDK. Delegates to the existing
 * `initErrorTracking()` so the integration set, OTel span processor
 * wiring, and `beforeSend` scrubber remain a single source of truth.
 *
 * Safe to call multiple times — `initErrorTracking()` is itself
 * idempotent (guarded by its own `_initialized` flag).
 */
export function initSentryReporter(): void {
  if (_initialized) return
  initErrorTracking()
  _initialized = true
}

/**
 * Apply an `ErrorContext` to the current scope. Maps our public
 * `'warn'` level to Sentry's internal `'warning'` — the SDK's
 * `SeverityLevel` enum uses the long form while our adapter surface
 * keeps the short form for ergonomics.
 */
function applyContext(scope: Sentry.Scope, ctx?: ErrorContext): void {
  if (!ctx) return
  if (ctx.level) {
    const sentryLevel: Sentry.SeverityLevel =
      ctx.level === 'warn' ? 'warning' : ctx.level
    scope.setLevel(sentryLevel)
  }
  if (ctx.tags) {
    for (const [k, v] of Object.entries(ctx.tags)) scope.setTag(k, v)
  }
  if (ctx.extra) {
    for (const [k, v] of Object.entries(ctx.extra)) scope.setExtra(k, v)
  }
}

/**
 * Capture an exception. Best-effort: a failure inside the SDK must
 * not propagate to the caller's recovery path. The wrapped error is
 * always a real `Error` (Sentry's fingerprinter requires it) — a raw
 * value is wrapped in `new Error(String(value))`.
 */
export function sentryCaptureException(err: unknown, ctx?: ErrorContext): void {
  try {
    Sentry.withScope((scope) => {
      applyContext(scope, ctx)
      // The active run's trace id, read now while the caller's span is
      // still active; `beforeSend` turns it into a trace link.
      tagActiveTraceId(scope)
      const wrapped = err instanceof Error ? err : new Error(String(err))
      Sentry.captureException(wrapped)
    })
  } catch {
    // Best-effort.
  }
}

/**
 * Capture an unstructured message. The default level is `'info'`
 * (matches the Sentry SDK default), bumped via the `level` param.
 */
export function sentryCaptureMessage(
  message: string,
  level: 'info' | 'warn' | 'error' = 'info',
  ctx?: ErrorContext,
): void {
  try {
    Sentry.withScope((scope) => {
      applyContext(scope, ctx)
      tagActiveTraceId(scope)
      // Sentry's SeverityLevel includes 'warning' (not 'warn'); map.
      const sentryLevel = level === 'warn' ? 'warning' : level
      Sentry.captureMessage(message, sentryLevel)
    })
  } catch {
    // Best-effort.
  }
}

/**
 * Attach structured context to subsequent events on the current
 * scope. Unlike `setExtra`, this lives on a named slot
 * (`event.contexts[name]`) and survives in the Sentry UI as a
 * dedicated panel — useful for "runContext" / "agentContext"
 * payloads.
 */
export function sentrySetContext(name: string, ctx: Record<string, unknown>): void {
  try {
    Sentry.setContext(name, ctx)
  } catch {
    // Best-effort.
  }
}

/**
 * Append a breadcrumb to the trail attached to the next event.
 * Bounded by the SDK's default `maxBreadcrumbs` (100); older
 * breadcrumbs drop off the trail.
 */
export function sentryAddBreadcrumb(crumb: {
  category: string
  message: string
  level?: string
  data?: Record<string, unknown>
}): void {
  try {
    Sentry.addBreadcrumb({
      category: crumb.category,
      message: crumb.message,
      // Sentry's SeverityLevel is restricted; let the SDK clamp
      // anything unexpected to its default.
      level: crumb.level as Sentry.SeverityLevel | undefined,
      data: crumb.data,
    })
  } catch {
    // Best-effort.
  }
}

/**
 * Identify the user-or-actor on subsequent events. `null` clears the
 * scope's user binding (Sentry's default). The `workspaceId` is
 * surfaced as a tag too so dashboards can group by workspace.
 */
export function sentrySetUser(
  user: { id?: string; workspaceId?: string } | null,
): void {
  try {
    if (user === null) {
      Sentry.setUser(null)
      return
    }
    Sentry.setUser({
      id: user.id,
      // Sentry indexes `user.id`; pass `workspaceId` as a tag so it's
      // queryable without polluting the user dimension.
    })
    if (user.workspaceId) {
      Sentry.setTag('workspaceId', user.workspaceId)
    }
  } catch {
    // Best-effort.
  }
}

/** Indexed key/value tag on subsequent events. */
export function sentrySetTag(key: string, value: string): void {
  try {
    Sentry.setTag(key, value)
  } catch {
    // Best-effort.
  }
}

/**
 * Flush in-flight events. Delegates to the existing
 * `flushErrorTracking()` so the bounded shutdown path stays a single
 * source of truth. Returns `true` on a clean flush, `false`
 * otherwise — `flushErrorTracking()` is best-effort and doesn't
 * surface failure today, so we treat its successful return as a
 * clean flush.
 */
export async function sentryFlush(timeoutMs = 2000): Promise<boolean> {
  try {
    await flushErrorTracking(timeoutMs)
    return true
  } catch {
    return false
  }
}
