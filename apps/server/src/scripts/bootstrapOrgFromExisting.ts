/**
 * bootstrapOrgFromExisting — one-shot migration to the nested org model.
 *
 * The codebase once implicitly assumed `Workspace.id ===
 * Organization.id` (a flat 1:1 model). The first dev DB was hand-seeded
 * under that assumption: an `organization` doc whose `_id` matches the
 * single workspace's `_id`, and a `member` doc linking the existing
 * user as owner of that org. The nested model
 * (Org → Workspace → App → Variant) lets one org own many
 * workspaces, so the legacy 1:1 records are now malformed.
 *
 * What this script does:
 *   1. Validates the DB matches the pre-tenancy shape (one user,
 *      one workspace, one legacy org whose _id matches the workspace).
 *   2. Drops the legacy `organization` + `member` records.
 *   3. Creates a fresh org (default name "OttoTester Internal", overridable
 *      via `--org-name`) with a new UUID `_id`.
 *   4. Creates a `member` record linking the existing user as owner of
 *      the new org.
 *   5. Sets `workspace.orgId` on the existing workspace so it points at
 *      the new org.
 *
 * Idempotent: if the workspace already has an `orgId` and that org has
 * a member for the user, the script reports and exits success without
 * modifying anything.
 *
 * Usage:
 *   npx tsx apps/server/src/scripts/bootstrapOrgFromExisting.ts            # apply
 *   npx tsx apps/server/src/scripts/bootstrapOrgFromExisting.ts --dry-run  # preview only
 *   npx tsx apps/server/src/scripts/bootstrapOrgFromExisting.ts --org-name "Acme Corp"
 *
 * Run from the host (not inside the docker container). Set
 * MONGODB_HOST_URI in your env if Mongo is mapped to a non-default port.
 */
import { config } from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'

// Resolve repo-root .env from the script's own location so the
// invocation works regardless of CWD. The previous CWD-relative path
// silently no-op'd when invoked from anywhere other than apps/server.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
config({ path: path.resolve(__dirname, '../../../../.env') })

if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import crypto from 'crypto'
import mongoose from 'mongoose'
import { connectDB, disconnectDB } from '@server/db/connection.js'
import {
  listAllWorkspaces,
  setWorkspaceOrgIdById,
} from '@server/domain/workspaces/index.js'

interface Args {
  dryRun: boolean
  orgName: string
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    dryRun: argv.includes('--dry-run'),
    orgName: 'OttoTester Internal',
  }
  const nameIdx = argv.indexOf('--org-name')
  if (nameIdx !== -1) {
    const next = argv[nameIdx + 1]
    if (!next || next.startsWith('--')) {
      throw new Error('--org-name requires a value (e.g. --org-name "Acme Corp")')
    }
    args.orgName = next
  }
  return args
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const banner = args.dryRun ? 'DRY-RUN' : 'APPLY'
  console.log(`bootstrapOrgFromExisting — ${banner} mode`)
  console.log(`  target org name: "${args.orgName}"`)
  console.log()

  await connectDB()

  try {
    const db = mongoose.connection.db
    if (!db) throw new Error('mongoose connection has no db handle')

    // Plural collection names per the standardization migration.
    // Run this script AFTER the boot has run `renameCollectionsToPlural`
    // (server start is enough); the legacy singulars no longer exist.
    const userColl = db.collection('users')
    const orgColl = db.collection('organizations')
    const memberColl = db.collection('members')

    const users = await userColl.find({}, { projection: { _id: 1, email: 1, name: 1 } }).toArray()
    const workspaces = await listAllWorkspaces()

    if (users.length !== 1) {
      throw new Error(
        `Expected exactly 1 user, found ${users.length}. This script is for the single-user pre-tenancy DB only — refusing to guess which user owns the org.`,
      )
    }
    if (workspaces.length !== 1) {
      throw new Error(
        `Expected exactly 1 workspace, found ${workspaces.length}. Pre-tenancy DB should have only "Demos and Tests".`,
      )
    }

    const user = users[0]
    const workspace = workspaces[0]
    console.log(`  user:      ${user._id}  (${user.email})`)
    console.log(`  workspace: ${workspace._id}  ("${workspace.name}")`)
    console.log()

    // Idempotency check: workspace already has an orgId, and the org +
    // membership are wired up correctly.
    if (workspace.orgId) {
      const existingOrg = await orgColl.findOne({ _id: workspace.orgId } as never)
      const existingMember = await memberColl.findOne({
        organizationId: workspace.orgId,
        userId: user._id,
      })
      if (existingOrg && existingMember) {
        console.log('Migration already applied — workspace.orgId is set, org exists, member record links user as owner.')
        console.log(`  org:    ${existingOrg._id}  ("${existingOrg.name}")`)
        console.log(`  member: ${existingMember._id}  (role=${existingMember.role})`)
        return
      }
      console.log(`  WARNING: workspace.orgId is set to ${workspace.orgId} but org or member record is missing. Will repair.`)
    }

    // Detect legacy malformed records: an organization whose _id
    // matches the workspace's _id (the old flat-model conflation).
    const legacyOrg = await orgColl.findOne({ _id: workspace._id } as never)
    const legacyMembers = await memberColl
      .find({ organizationId: workspace._id })
      .toArray()

    if (legacyOrg) {
      console.log(`  legacy org found: ${legacyOrg._id}  ("${legacyOrg.name}") — will drop`)
    }
    if (legacyMembers.length > 0) {
      console.log(`  legacy member(s) found: ${legacyMembers.length} record(s) — will drop`)
    }

    const newOrgId = crypto.randomUUID()
    const newMemberId = crypto.randomUUID()
    const slug = slugify(args.orgName)
    if (!slug) {
      throw new Error(
        `--org-name "${args.orgName}" produces an empty slug. Pick a name with at least one alphanumeric character.`,
      )
    }
    const now = new Date()

    console.log()
    console.log('Plan:')
    if (legacyOrg) console.log(`  - delete organization { _id: "${legacyOrg._id}" }`)
    if (legacyMembers.length > 0) {
      console.log(`  - delete ${legacyMembers.length} member record(s) where organizationId = "${workspace._id}"`)
    }
    console.log(`  - insert organization { _id: "${newOrgId}", name: "${args.orgName}", slug: "${slug}" }`)
    console.log(`  - insert member { _id: "${newMemberId}", organizationId: "${newOrgId}", userId: "${user._id}", role: "owner" }`)
    console.log(`  - update workspace { _id: "${workspace._id}" } set orgId = "${newOrgId}"`)

    if (args.dryRun) {
      console.log()
      console.log('Dry-run complete. Re-run without --dry-run to apply.')
      return
    }

    console.log()
    console.log('Applying...')

    if (legacyOrg) {
      await orgColl.deleteOne({ _id: legacyOrg._id } as never)
    }
    if (legacyMembers.length > 0) {
      await memberColl.deleteMany({ organizationId: workspace._id })
    }

    await orgColl.insertOne({
      _id: newOrgId,
      name: args.orgName,
      slug,
      metadata: {},
      createdAt: now,
    } as never)

    await memberColl.insertOne({
      _id: newMemberId,
      organizationId: newOrgId,
      userId: user._id,
      role: 'owner',
      createdAt: now,
    } as never)

    await setWorkspaceOrgIdById(workspace._id, newOrgId)

    console.log('Done.')
    console.log(`  new org:    ${newOrgId}  ("${args.orgName}")`)
    console.log(`  new member: ${newMemberId}  (role=owner)`)
    console.log(`  workspace ${workspace._id} now bound to org ${newOrgId}`)
  } finally {
    await disconnectDB()
  }
}

main().catch((err) => {
  console.error('bootstrapOrgFromExisting failed:', err)
  process.exit(1)
})
