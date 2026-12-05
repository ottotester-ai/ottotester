/**
 * Audit module — public surface.
 *
 * Application code interacts with audit through exactly two things:
 *   1. `auditRepo` — append (`record`) and read (`query`) only. The
 *      type carries no mutating methods, so attempts to call
 *      `update`/`delete`/`updateOne` etc. are TypeScript errors.
 *      Returned rows are plain POJOs (not Mongoose Documents), so
 *      they have no `.save()` / `.deleteOne()` instance methods to
 *      bypass the repo with.
 *   2. `auditedAction()` — the recommended wrapper: it runs an async
 *      action and records the event for you (success or failure).
 *
 * The Mongoose model handle is defined inline in `./repo.ts` and is
 * NOT exported anywhere — not even at the module-internal level. A
 * deep import to `@server/infrastructure/audit/repo.js` cannot reach
 * it. This is the load-bearing layer of the append-only enforcement
 * story; see `./repo.ts` header for the full rationale and the
 * tests in `__tests__/auditRepo.test.ts` for the pinning.
 *
 * Membership, credential, and org-lifecycle routes call
 * `auditedAction()`; that integration is **not** in this module's scope.
 */
export { auditRepo } from './repo.js'
export type {
  AuditRepo,
  AuditEvent,
  AuditEventInput,
  AuditQueryFilter,
  AuditQueryOptions,
  AuditResult,
  AuditTargetType,
} from './repo.js'

export { auditedAction } from './auditedAction.js'
export type {
  AuditedActionContext,
  CaptureAfter,
} from './auditedAction.js'

export { AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from './actions.js'
