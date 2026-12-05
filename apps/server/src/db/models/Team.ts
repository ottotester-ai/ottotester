import mongoose, { Schema, Document } from 'mongoose'

/**
 * Team — an org-scoped grouping of users that can be granted into
 * workspaces with a role (see ADR 0010).
 *
 * Every team belongs to exactly one org. There are no cross-org teams
 * and no nested teams (no teams-of-teams) — the v1 access model
 * deliberately keeps the team graph flat to avoid recursive grant
 * resolution and cycle prevention; see ADR 0010 "Alternatives
 * considered — Nested teams".
 *
 * A team is granted access to a workspace by writing a
 * `WorkspaceMembership` row with `subjectType: 'team'` and
 * `subjectId: <team._id>`. Every member of the team inherits that
 * grant; multi-grant resolution is union/max (a user reached by
 * direct + team grants takes the most permissive role).
 *
 * Lifecycle: team-delete cascades the team's WorkspaceMembership
 * rows (via `domain/workspaces/memberships/cascade.ts`
 * `cascadeOnTeamDelete`) AND the TeamMember rows (handled in
 * `domain/teams/cascade.ts`). Org-member-removal cascades the user's
 * TeamMember rows within that org (`cascadeOnOrgMemberRemoval` in
 * `domain/teams/cascade.ts`).
 *
 * Pattern matches `db/models/Workspace.ts`: string `_id` (UUID), the
 * Mongoose model is exported as a named const, and there is no
 * soft-delete on teams (a deleted team is gone immediately — teams
 * don't own customer data the way workspaces do, so the 30-day
 * recovery window doesn't apply).
 */
export interface ITeam extends Document<string> {
  _id: string
  orgId: string
  name: string
  description?: string
  /** userId of the actor who created this team. */
  createdBy: string
  createdAt: Date
  updatedAt: Date
}

const TeamSchema = new Schema<ITeam>(
  {
    _id: { type: String },
    orgId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    description: { type: String },
    createdBy: { type: String, required: true },
  },
  { timestamps: true, collection: 'teams' },
)

// A team name is unique WITHIN an org. The same string can be a team
// name in two different orgs without collision (Acme's "Engineering"
// and Globex's "Engineering" are independent). Enforced at the index,
// the repo's create/update methods, and the route handlers (three-
// layer defense — same pattern as WorkspaceMembership uniqueness).
TeamSchema.index({ orgId: 1, name: 1 }, { unique: true })

export const Team = mongoose.model<ITeam>('Team', TeamSchema)
