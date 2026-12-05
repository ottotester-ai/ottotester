/**
 * `auditedAction` — wrap an async operation so its outcome is
 * recorded in the audit log automatically.
 *
 * Call sites pass the audit context
 * (action key, actor, target) plus the work itself; the helper takes
 * care of both branches:
 *
 *   - Success: runs `fn`, records `result: 'success'`, optionally
 *     captures an `after` snapshot derived from the result, returns
 *     the result.
 *   - Failure: catches the thrown error, records `result: 'failure'`
 *     with `failureReason = error.message`, then **re-throws** the
 *     original error so the caller's error handling is unchanged.
 *
 * Audit-write failures (Mongo down, schema regression, etc.) are
 * intentionally swallowed and logged — they MUST NOT block the
 * wrapped operation. Losing a single audit event is better than
 * propagating an infra failure to an end-user-facing flow; the
 * compensating control is operational (monitor the warn).
 *
 * Membership / credential / org-lifecycle routes call this. This file
 * only provides the primitive — no route integration here on purpose.
 */
import { auditRepo, type AuditEventInput } from './repo.js'

/** Context passed to `auditedAction`. Mirrors `AuditEventInput`
 * minus the fields the helper sets itself (`result`, `after`,
 * `failureReason`). */
export interface AuditedActionContext {
  action: string
  actorUserId: string
  actorOrgId?: string
  targetType: string
  targetId: string
  before?: Record<string, unknown>
  meta?: Record<string, unknown>
}

/** Optional post-success snapshot deriver. Receives the wrapped fn's
 * result; returns the `after` object (or `undefined` to skip).
 * Separated from the result type so callers can derive a sanitized
 * snapshot rather than blindly serializing the whole return value. */
export type CaptureAfter<T> = (result: T) => Record<string, unknown> | undefined

export async function auditedAction<T>(
  ctx: AuditedActionContext,
  fn: () => Promise<T>,
  captureAfter?: CaptureAfter<T>,
): Promise<T> {
  try {
    const result = await fn()
    const after = captureAfter ? captureAfter(result) : undefined
    await safeRecord({
      ...ctx,
      after,
      result: 'success',
    })
    return result
  } catch (err) {
    const failureReason = err instanceof Error ? err.message : String(err)
    await safeRecord({
      ...ctx,
      result: 'failure',
      failureReason,
    })
    throw err
  }
}

/** Record an audit event without letting a record failure bubble up
 * — losing one audit row must NOT fail the wrapped operation. Logs
 * with `[audit]` prefix matching the rest of `infrastructure/`. */
async function safeRecord(event: AuditEventInput): Promise<void> {
  try {
    await auditRepo.record(event)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(
      `[audit] failed to record event action="${event.action}" target=${event.targetType}/${event.targetId}: ${msg}`,
    )
  }
}
