import mongoose, { Schema, Document } from 'mongoose'

/**
 * TeamMember — the membership row that ties a user into a team
 * (see ADR 0010).
 *
 * A team grants its members workspace access via the team-grant rows
 * in `WorkspaceMembership` (subjectType: 'team'). The middleware's
 * resolver joins TeamMember (this collection) with WorkspaceMembership
 * to compute a user's effective workspace role, then applies union/max
 * across direct + team-mediated grants.
 *
 * Invariants:
 *   - A user appears at most once per team (unique on
 *     `(teamId, userId)`). Re-adding fires the typed
 *     `TeamMembershipAlreadyExistsError`.
 *   - A team member must be an org member of the team's parent org
 *     (enforced at the route layer; teams are org-scoped — see
 *     `Team.ts`).
 *
 * Cascades:
 *   - team delete       → delete every TeamMember for the team
 *   - org-member remove → delete every TeamMember for that user
 *                         within teams of that org (the reverse
 *                         lookup uses the `userId` index below).
 *
 * The schema mirrors `db/models/WorkspaceMembership.ts`: string `_id`
 * (UUID), Mongoose model exported as a named const, timestamps via
 * the `addedAt` field (recorded at grant time so audit reconstruction
 * doesn't need to consult the Mongoose `createdAt`).
 */
export interface ITeamMember extends Document<string> {
  _id: string
  teamId: string
  userId: string
  /** userId of the actor who added this user to the team. */
  addedBy: string
  addedAt: Date
}

const TeamMemberSchema = new Schema<ITeamMember>(
  {
    _id: { type: String },
    teamId: { type: String, required: true, index: true },
    userId: { type: String, required: true },
    addedBy: { type: String, required: true },
    addedAt: { type: Date, default: () => new Date() },
  },
  { collection: 'teamMembers' },
)

// Unique: at most one row per (team, user). Re-adding the same user
// to the same team fires E11000 which the repo translates to a typed
// `TeamMembershipAlreadyExistsError`.
TeamMemberSchema.index({ teamId: 1, userId: 1 }, { unique: true })

// Reverse lookup: "what teams does this user belong to?" Drives the
// middleware's per-request team-mediated-grant resolution AND the
// org-member-removal cascade ("scrub this user's team memberships in
// org X"). Both queries are hot — read-heavy, indexed.
TeamMemberSchema.index({ userId: 1 })

export const TeamMember = mongoose.model<ITeamMember>('TeamMember', TeamMemberSchema)
