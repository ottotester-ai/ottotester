/**
 * TeamMember lifecycle and queries — the only module that imports
 * the `TeamMember` Mongoose model.
 *
 * Companion to `teamRepository.ts`. The two repos own different
 * collections but coexist in this module because the lifecycle of a
 * TeamMember is meaningless without a Team and the cascades line up
 * (team delete → team-member deleteMany; org-member-removal →
 * team-member deleteMany scoped to teams of that org).
 *
 * `listTeamsForUser` is the hot path consumed by the auth
 * middleware's team-mediated-grant resolution. The `userId` index on
 * the model serves it in a single indexed lookup per request.
 */
import { randomUUID } from 'crypto'
import { TeamMember, type ITeamMember } from '@server/db/models/TeamMember.js'
import { Team } from '@server/db/models/Team.js'

// ── Types ────────────────────────────────────────────────────────────

/** Thrown when an add-member call would create a duplicate
 * `(teamId, userId)` row. Routes translate to 409. */
export class TeamMembershipAlreadyExistsError extends Error {
  readonly teamId: string
  readonly userId: string
  constructor(teamId: string, userId: string) {
    super(`User ${userId} is already a member of team ${teamId}.`)
    this.name = 'TeamMembershipAlreadyExistsError'
    this.teamId = teamId
    this.userId = userId
  }
}

/** Thrown when a remove-member call targets a `(teamId, userId)`
 * pair with no existing row. Routes translate to 404. Throwing
 * (rather than returning a sentinel) is load-bearing for audit
 * correctness — the `auditedAction` wrapper records `result:
 * 'failure'` on a throw but `result: 'success'` on a return-of-null.
 * Same pattern as the WorkspaceMembership repo errors. */
export class TeamMembershipNotFoundError extends Error {
  readonly teamId: string
  readonly userId: string
  constructor(teamId: string, userId: string) {
    super(`User ${userId} is not a member of team ${teamId}.`)
    this.name = 'TeamMembershipNotFoundError'
    this.teamId = teamId
    this.userId = userId
  }
}

// ── Reads ─────────────────────────────────────────────────────────────

/** Every member of a team. Used by the team-detail route to render
 * the member list and by callers that need to enumerate before a
 * bulk operation. */
export async function listTeamMembers(teamId: string): Promise<ITeamMember[]> {
  return TeamMember.find({ teamId }).exec()
}

/** Every team the user belongs to. The hot path consumed by the
 * auth middleware on every workspace-scoped request — when `orgId`
 * is passed, the result is narrowed to teams under that org (joins
 * to the Team collection's `orgId` index). When `orgId` is omitted,
 * returns every team membership for the user across every org (used
 * by the org-member-removal cascade's "what should I clean up"
 * preflight in some flows; the cascade itself prefers the
 * `orgId`-scoped variant since membership in an unrelated org's
 * teams stays valid).
 *
 * The implementation does TWO queries because the TeamMember
 * collection doesn't carry `orgId` itself — adding it would be a
 * denormalization that needs maintenance on team-move (not currently
 * supported, but the cost is small to avoid baking in the assumption).
 * Both queries are indexed (`userId` on TeamMember, `orgId` on Team)
 * so the per-request overhead is two indexed lookups, not a
 * collection scan. */
export async function listTeamsForUser(
  userId: string,
  orgId?: string,
): Promise<string[]> {
  const memberships = await TeamMember.find({ userId }).select({ teamId: 1 }).lean<Array<{ teamId: string }>>()
  if (memberships.length === 0) return []
  const teamIds = memberships.map((m) => m.teamId)
  if (!orgId) return teamIds
  const inOrg = await Team.find({ _id: { $in: teamIds }, orgId }).select({ _id: 1 }).lean<Array<{ _id: string }>>()
  return inOrg.map((t) => t._id)
}

// ── Writes ────────────────────────────────────────────────────────────

/** Add a user to a team. Throws `TeamMembershipAlreadyExistsError`
 * on duplicate (E11000 translation). Caller is responsible for the
 * audit row. */
export async function addTeamMember(
  teamId: string,
  userId: string,
  addedBy: string,
): Promise<ITeamMember> {
  try {
    const doc = await TeamMember.create({
      _id: randomUUID(),
      teamId,
      userId,
      addedBy,
      addedAt: new Date(),
    })
    return doc
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new TeamMembershipAlreadyExistsError(teamId, userId)
    }
    throw err
  }
}

/** Remove a user from a team. Throws `TeamMembershipNotFoundError`
 * if no row matched. */
export async function removeTeamMember(teamId: string, userId: string): Promise<void> {
  const r = await TeamMember.deleteOne({ teamId, userId }).exec()
  if ((r.deletedCount ?? 0) === 0) {
    throw new TeamMembershipNotFoundError(teamId, userId)
  }
}

// ── Internals ────────────────────────────────────────────────────────

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000
}
