import mongoose, { Schema, Document } from 'mongoose'

/**
 * Workspace — a tenancy unit owned by an organization.
 *
 * Every user-data collection (applications, variants, runs, test plans,
 * etc.) carries a `workspaceId` foreign key into this collection. Server
 * routes scope every read/write by the workspaceId from the URL path
 * (`/api/workspaces/:workspaceId/...`).
 *
 * Hierarchy: Org → Workspace → App → Variant. Membership lives at the
 * org level (Better Auth's `member` collection); a user with access to
 * an org can see every workspace under it. Per-workspace overrides are
 * deferred to a later phase.
 *
 * `SystemFixture` is the only collection deliberately exempt from
 * workspace scoping — it's admin-seeded, version-stamped, and shared
 * across every workspace.
 */
export interface IWorkspace extends Document<string> {
  _id: string
  orgId: string
  name: string
  /** Set by `softDeleteWorkspace` when the workspace enters its
   * recovery window; cleared (via `$unset`) by `recoverWorkspace`.
   *
   * Field-presence semantics by intent: active workspaces have NO
   * `deletedAt` field at all, soft-deleted workspaces have a Date.
   * Any other state (null, string, missing-after-recovery) is a
   * shape bug. Queries use `$exists: false` for "active" and
   * `{ $type: 'date' }` for "soft-deleted" — `$lte: cutoff` alone
   * would have matched the BSON-`null` of a default value and
   * caused the cron sweep to hard-delete every active workspace
   * (see commit c54d406). Removing the `default` here is the
   * structural fix; the migration `cleanDeletedAtNulls` cleans up
   * any pre-existing rows that were stamped with a literal null. */
  deletedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const WorkspaceSchema = new Schema<IWorkspace>({
  _id: { type: String },
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  // No `default` — see field-presence comment on IWorkspace.deletedAt.
  // The sparse index means active rows (no field at all) take zero
  // index space; only the soft-deleted minority lands in the index.
  deletedAt: { type: Date, index: true, sparse: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

export const Workspace = mongoose.model<IWorkspace>('Workspace', WorkspaceSchema)

/** Migration target: name of the workspace into which all pre-tenancy
 * data is bucketed. Surfaced as a constant so the migration, the
 * `/me` route, and any future seed code agree on it. */
export const MIGRATION_WORKSPACE_NAME = 'Demos and Tests'

/** System default name used when a user creates a new workspace
 * without specifying one. Not used by the migration. */
export const DEFAULT_WORKSPACE_NAME = 'Default'
