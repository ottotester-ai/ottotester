/**
 * Translates a save-with-commit-message HTTP request into the
 * `{ author, message }` overrides that `upsertCanonicalOnMain` /
 * `syncCanonicalById` accept.
 *
 * Two outcomes:
 *
 *   • Caller supplied a `commitMessage` → returns a `UserAuthor`
 *     (built from `req.user`'s name + email) and a normalized commit
 *     message: subject on line 1, optional `details` body after a
 *     blank line (standard git convention).
 *
 *   • Caller did NOT supply `commitMessage` → returns `undefined`.
 *     `upsertCanonicalOnMain` then keeps its legacy behavior: anonymous
 *     `'ui-edit'` PhaseAuthor + auto-generated message. This preserves
 *     compatibility with non-edit paths (metadata-only inline saves,
 *     internal callers).
 *
 * Returns `null` when the request supplies `commitMessage` but it's
 * blank after trim — a validation failure the route should reject with
 * 400. Surfacing this as a tri-state (override / no override / invalid)
 * keeps the validation co-located with the parsing, so the routes
 * don't grow their own copy of "is this string empty after trim".
 */
import type { CommitAuthor, UserAuthor } from './gitClient.js'

export interface UserCommitInput {
  commitMessage?: unknown
  commitDetails?: unknown
}

export interface SessionUserLike {
  id: string
  email: string
  name?: string
}

export type UserCommitResult =
  | { kind: 'override'; author: CommitAuthor; message: string }
  | { kind: 'none' }
  | { kind: 'invalid'; reason: string }

export function buildUserCommit(
  body: UserCommitInput,
  user: SessionUserLike | undefined,
): UserCommitResult {
  const raw = body.commitMessage
  if (raw === undefined || raw === null) return { kind: 'none' }
  if (typeof raw !== 'string') {
    return { kind: 'invalid', reason: 'commitMessage must be a string' }
  }
  const subject = raw.trim()
  if (subject.length === 0) {
    return { kind: 'invalid', reason: 'commitMessage cannot be blank' }
  }

  if (!user) {
    // Defense-in-depth: routes already gate on requireWorkspacePermission,
    // which guarantees req.user. If we ever wire this helper somewhere
    // without that guarantee, refuse rather than minting a phantom
    // identity.
    return { kind: 'invalid', reason: 'no authenticated user for commit attribution' }
  }

  const detailsRaw = body.commitDetails
  let message = subject
  if (typeof detailsRaw === 'string') {
    const details = detailsRaw.trim()
    if (details.length > 0) message = `${subject}\n\n${details}`
  }

  const author: UserAuthor = {
    kind: 'user',
    name: user.name || user.email,
    email: user.email,
    userId: user.id,
  }
  return { kind: 'override', author, message }
}
