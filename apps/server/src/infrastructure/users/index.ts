/**
 * `infrastructure/users/` — public surface.
 *
 * User-lookup primitives for cross-cutting display enrichment and
 * admin workflows. See `./userLookups.ts` for the fail-soft /
 * fail-loud rationale.
 */
export { resolveUsersByIds, resolveUserIdsByEmail, resolveUserCreatedAt } from './userLookups.js'
