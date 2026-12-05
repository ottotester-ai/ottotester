/**
 * Default workspace boot migration.
 *
 * Backfills the `workspaceId` foreign key on pre-tenancy documents
 * inserted before workspace scoping shipped. Idempotent — runs at
 * server startup, only writes when there are unscoped docs to adopt.
 *
 * For fresh installs there is no pre-tenancy data and no migration
 * workspace yet. The onboarding flow is responsible
 * for creating the org + first workspace; this boot migration is a
 * no-op with a guidance log when the migration workspace doesn't
 * exist.
 *
 * `apps/server/src/scripts/bootstrapOrgFromExisting.ts` is *only* for
 * migrating an existing pre-Phase-4 single-user DB (exactly one user,
 * one workspace, and a legacy `Workspace.id === Organization.id`
 * record) into the new nested model. It is not a fresh-install
 * bootstrap — for that, sign up through the auth flow and wait for
 * Phase 5 onboarding.
 */
import {
  MIGRATION_WORKSPACE_NAME,
  getMigrationWorkspace,
} from '@server/domain/workspaces/index.js'
import { getWorkspaceScopedModels } from '@server/db/scoped.js'

export interface MigrationResult {
  workspaceId: string | null
  perModel: Array<{ collection: string; backfilled: number }>
}

/** Rows that have no workspace on purpose, by model, left as they are.
 * A late-charge lookup for a call given up outside a run belongs to the
 * organization alone; giving it the migration workspace would tie its
 * charge to a workspace it has nothing to do with. */
const SKIP_BY_MODEL: Record<string, Record<string, unknown>> = {
  CallChargeLookupOutbox: { target: { $ne: 'org' } },
}

export async function migrateDefaultWorkspace(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<MigrationResult> {
  const existing = await getMigrationWorkspace()
  if (!existing) {
    log('info', `Migration workspace '${MIGRATION_WORKSPACE_NAME}' not found — skipping backfill (fresh install or post-onboarding state)`)
    return { workspaceId: null, perModel: [] }
  }
  const workspaceId = existing._id

  const models = await getWorkspaceScopedModels()
  const perModel: MigrationResult['perModel'] = []

  for (const Model of models) {
    // updateMany + $set bypasses document-level validation, so this
    // works even when the existing doc currently lacks the field.
    // `workspaceId` is immutable on every scoped schema, which would make
    // Mongoose drop this $set; `overwriteImmutable` lets it through. The
    // filter keeps it to documents with no workspace, so it fills a
    // missing id and never moves a set one.
    const r = await Model.updateMany(
      { workspaceId: { $exists: false }, ...(SKIP_BY_MODEL[Model.modelName] ?? {}) },
      { $set: { workspaceId } },
      { overwriteImmutable: true },
    )
    perModel.push({ collection: Model.collection.name, backfilled: r.modifiedCount ?? 0 })
    if ((r.modifiedCount ?? 0) > 0) {
      log('info', `Backfilled ${r.modifiedCount} doc(s) in '${Model.collection.name}'`)
    }
  }

  return { workspaceId, perModel }
}
