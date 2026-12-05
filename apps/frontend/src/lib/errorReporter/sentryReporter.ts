/**
 * Sentry-backed reporter implementation for the frontend (the
 * swappability rails).
 *
 * This file and `./errorBoundary.ts` are the ONLY places in
 * `apps/frontend/src` (outside of the existing
 * `lib/errorTracking.ts` which carries the SDK init) that import from
 * `@sentry/*`. The acceptance grep `git grep "@sentry/" apps/frontend/src`
 * MUST return matches only inside `lib/errorReporter/` and
 * `lib/errorTracking.ts`.
 *
 * Why three frontend files import `@sentry/*`
 * ──────────────────────────────────────────
 * `lib/errorTracking.ts` carries the primary `Sentry.init({...})` call
 * + the `beforeSend` scrubber. This adapter wraps Sentry's capture
 * idioms (`withScope` + `captureException`, etc.) into the vendor-
 * neutral `ErrorReporter` shape. `./errorBoundary.ts` re-exports
 * `Sentry.ErrorBoundary` so React consumers can use it without
 * touching `@sentry/*` themselves.
 *
 * Three files, one boundary: they all stay inside the adapter
 * directory and the existing `lib/errorTracking.ts`. App code outside
 * never imports `@sentry/*`.
 */
import * as Sentry from '@sentry/react'
import { initErrorTracking } from '../errorTracking.js'

import type { ErrorContext } from './index.js'

let _initialized = false

/**
 * Init the underlying Sentry SDK. Delegates to the existing
 * `initErrorTracking()` so the integration set + scrub pipeline
 * remain a single source of truth.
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

export function sentryCaptureException(err: unknown, ctx?: ErrorContext): void {
  try {
    Sentry.withScope((scope) => {
      applyContext(scope, ctx)
      const wrapped = err instanceof Error ? err : new Error(String(err))
      Sentry.captureException(wrapped)
    })
  } catch {
    // Best-effort.
  }
}

export function sentryCaptureMessage(
  message: string,
  level: 'info' | 'warn' | 'error' = 'info',
  ctx?: ErrorContext,
): void {
  try {
    Sentry.withScope((scope) => {
      applyContext(scope, ctx)
      const sentryLevel = level === 'warn' ? 'warning' : level
      Sentry.captureMessage(message, sentryLevel)
    })
  } catch {
    // Best-effort.
  }
}

export function sentrySetContext(name: string, ctx: Record<string, unknown>): void {
  try {
    Sentry.setContext(name, ctx)
  } catch {
    // Best-effort.
  }
}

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
      level: crumb.level as Sentry.SeverityLevel | undefined,
      data: crumb.data,
    })
  } catch {
    // Best-effort.
  }
}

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
    })
    if (user.workspaceId) {
      Sentry.setTag('workspaceId', user.workspaceId)
    }
  } catch {
    // Best-effort.
  }
}

export function sentrySetTag(key: string, value: string): void {
  try {
    Sentry.setTag(key, value)
  } catch {
    // Best-effort.
  }
}

/**
 * Flush queued events. The browser SDK exposes `Sentry.flush(timeout)`
 * with the same contract as the node SDK. Bounded so a stuck
 * transport never blocks a navigation / unload.
 */
export async function sentryFlush(timeoutMs = 2000): Promise<boolean> {
  try {
    return await Sentry.flush(timeoutMs)
  } catch {
    return false
  }
}
