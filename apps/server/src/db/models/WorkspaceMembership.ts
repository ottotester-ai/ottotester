import mongoose, { Schema, Document } from 'mongoose'

/**
 * WorkspaceMembership — per-workspace access grant for a user OR a
 * team. The sole positive permission seam at the workspace tier
 * (see ADR 0010).
 *
 * Full-replacement model: there is no fallback to org role. A user
 * with no `WorkspaceMembership` row for a workspace has no access to
 * that workspace, with one structural exception — **org Owners have
 * implicit workspace `admin`** on every workspace in their org,
 * resolved at middleware time and audited per-access with
 * `meta.tier = 'org-owner-implicit'`. No other org role (Admin,
 * Billing, Member) confers implicit workspace access.
 *
 * Polymorphic subject. `(subjectType, subjectId)` is either
 * `('user', userId)` for a direct user grant or `('team', teamId)`
 * for a team-mediated grant. The schema carried the polymorphism
 * before team grants shipped, so the unique index + cascade logic
 * needed no follow-up migration when they did.
 *
 * Multi-grant resolution is union/max: when the same user is reached
 * by multiple grants (direct + team A + team B), effective role is
 * the most permissive. See `domain/workspaces/memberships/repo.ts`
 * `getEffectiveRole()` for the resolution implementation; ADR 0010
 * for the rationale (vs. narrow-only / Snowflake active-role).
 */

/** Roles on a `(workspace, subject)` membership. Distinct enum from
 * `OrgRole` because the two tiers answer different questions —
 * `WorkspaceRole` is operational ("what can this subject do inside
 * this workspace") whereas `OrgRole` is governance ("what can this
 * user do at the org level"). See ADR 0010.
 *
 *   admin    — workspace settings + member management + all tester powers
 *   tester   — author / edit / delete tests, runs (no settings,
 *              no workspace member changes)
 *   reviewer — read-only + comment
 *
 * No `owner` role at the workspace tier — that word is reserved for
 * the org tier so the system can talk about "owner" without
 * disambiguation. The most-permissive workspace role is `admin`. */
export type WorkspaceRole = 'admin' | 'tester' | 'reviewer'

/** All three roles in permissiveness order. Useful for UI sorting
 * and the union/max resolution in `getEffectiveRole`. */
export const WORKSPACE_ROLES: readonly WorkspaceRole[] = ['admin', 'tester', 'reviewer']

/** Numeric rank for union/max comparisons. Higher = more permissive.
 * Not exposed to consumers as an API — they pass `WorkspaceRole`
 * strings — but the repo uses this internally to pick the max when
 * multiple grants resolve to the same user. Kept here (not in the
 * repo) so the schema validators and the repo agree on rank without
 * duplicating the table. */
export const WORKSPACE_ROLE_RANK: Readonly<Record<WorkspaceRole, number>> = {
  admin: 3,
  tester: 2,
  reviewer: 1,
}

/** The two grant-subject kinds. `user` is a direct grant (the
 * subject is a user id). `team` is a team-mediated grant (the
 * subject is a team id; every member of that team inherits the
 * grant). */
export type GrantSubjectType = 'user' | 'team'

/** Provenance of the grant — captured for audit chain rendering
 * and for the future "show me how this person got this access" UI.
 *
 *   direct                 — admin clicked grant in the UI / API
 *   workspace-creator-auto — written by the workspace-create
 *                            transaction so the creator lands as
 *                            workspace Admin (per ADR 0010); the
 *                            invariant that this row exists is part
 *                            of workspace creation, not a separate
 *                            optional step. */
export type GrantOrigin = 'direct' | 'workspace-creator-auto'

export interface IWorkspaceMembership extends Document<string> {
  _id: string
  workspaceId: string
  subjectType: GrantSubjectType
  subjectId: string
  role: WorkspaceRole
  /** userId of the actor who granted this membership. For
   * `workspace-creator-auto` rows this is the workspace creator
   * (same as `subjectId` when `subjectType === 'user'`). */
  grantedBy: string
  grantedOrigin: GrantOrigin
  createdAt: Date
  updatedAt: Date
}

const WorkspaceMembershipSchema = new Schema<IWorkspaceMembership>(
  {
    _id: { type: String },
    workspaceId: { type: String, required: true, index: true },
    subjectType: { type: String, required: true, enum: ['user', 'team'] },
    subjectId: { type: String, required: true },
    role: { type: String, required: true, enum: WORKSPACE_ROLES as unknown as string[] },
    grantedBy: { type: String, required: true },
    grantedOrigin: {
      type: String,
      required: true,
      enum: ['direct', 'workspace-creator-auto'] satisfies GrantOrigin[],
    },
  },
  { timestamps: true, collection: 'workspaceMemberships' },
)

// Unique: at most one row per (workspace, subject). A given user or
// team can't have two grants on the same workspace — role changes
// happen via updateOne, revocations via deleteOne. Enforced at the
// index, the repo's grant methods, and the route handlers (three-
// layer defense — same pattern as `audit/repo.ts` append-only).
WorkspaceMembershipSchema.index(
  { workspaceId: 1, subjectType: 1, subjectId: 1 },
  { unique: true },
)

// "What workspaces is X in?" — the per-user / per-team reverse
// lookup. Drives the workspace switcher, the org-removal cascade,
// and the team-removal cascade.
WorkspaceMembershipSchema.index({ subjectType: 1, subjectId: 1, workspaceId: 1 })

export const WorkspaceMembership = mongoose.model<IWorkspaceMembership>(
  'WorkspaceMembership',
  WorkspaceMembershipSchema,
)
