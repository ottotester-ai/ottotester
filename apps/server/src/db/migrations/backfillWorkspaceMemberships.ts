/**
 * Backfill `WorkspaceMembership` rows for every existing org member ×
 * workspace pair.
 *
 * Under the older single-tier model, every org member implicitly
 * had access to every workspace in their org with their org-tier
 * role. Workspace-tier membership replaced that, and route enforcement
 * consults it. Without this backfill, every existing non-Owner org
 * member would lose access to every workspace until manually granted
 * in — broken local-dev experience and broken e2e tests.
 *
 * The backfill maps the old org-tier role to its workspace-tier
 * equivalent:
 *
 *   org owner    → no row written (Owner has implicit `admin` reach
 *                  via the middleware fallback; explicit row would
 *                  be redundant and would have to be cleaned up
 *                  when PR 4's grant-chain audit lands)
 *   org admin    → workspace `admin`
 *   org tester   → workspace `tester`
 *   org reviewer → workspace `reviewer`
 *
 * Idempotent: skips writes when a row already exists for
 * `(workspaceId, 'user', userId)`. Re-running the migration after
 * subsequent membership changes won't overwrite manual grants
 * (someone who was promoted to workspace admin after PR 1 ships
 * keeps their admin even if the source org role was tester).
 *
 * Greenfield production: no users → no rows → no work. The migration
 * is for local-dev databases that were populated under the old model.
 *
 * Lifetime: this migration is meaningful only while the org-tier
 * enum still carries `tester` and `reviewer`. Once PR 3 reshapes the
 * enum to `owner | admin | billing | member`, those values are gone
 * and re-running this migration becomes a no-op for any future org
 * member. The file stays in the migrations directory for at least
 * one release after PR 3 lands so any partially-migrated dev DBs can
 * still complete the backfill on next boot.
 */
import mongoose from 'mongoose'
import {
  WorkspaceMembership,
  type WorkspaceRole,
} from '@server/db/models/WorkspaceMembership.js'
// OrgRole intentionally NOT imported — `mapOrgRoleToWorkspaceRole`
// accepts `string` so legacy values ('tester' / 'reviewer'), no
// longer in the current OrgRole union, still flow through at
// runtime. The mapper is the single chokepoint that knows about
// both the old and current vocabularies.
import type { MemberDoc } from '@server/domain/orgs/index.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { randomUUID } from 'crypto'

/** Map a (possibly legacy) org-tier role string to its workspace-tier
 * equivalent. Returns null for `owner` (no row needed — implicit
 * reach), null for the new post-PR-3 governance-only values
 * (`billing` and `member` don't map to any workspace role — those
 * users get explicit grants via the new POST endpoint, not via this
 * backfill), and the matching workspace role for the legacy
 * operational values (`tester` / `reviewer`).
 *
 * Typed as `string` (not `OrgRole`) because the input may carry
 * legacy values that are no longer in the current `OrgRole` union —
 * `tester` and `reviewer` used to be org-tier roles and may
 * still be present in dev DBs being upgraded. The switch is the
 * single chokepoint that knows about both the old and current
 * vocabularies. */
function mapOrgRoleToWorkspaceRole(role: string): WorkspaceRole | null {
  switch (role) {
    case 'admin':
      return 'admin'
    case 'tester':
      return 'tester'
    case 'reviewer':
      return 'reviewer'
    // owner: implicit Admin reach, no explicit row
    // billing / member: governance-only post-PR-3, no operational grant
    default:
      return null
  }
}

export interface BackfillResult {
  membersScanned: number
  membersSkippedOwner: number
  rowsWritten: number
  rowsSkippedExisting: number
}

export async function backfillWorkspaceMemberships(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) {
    log('warn', 'mongoose.connection.db not available — skipping backfill')
    return { membersScanned: 0, membersSkippedOwner: 0, rowsWritten: 0, rowsSkippedExisting: 0 }
  }
  const members = await db.collection<MemberDoc>('members').find({}).toArray()
  const result: BackfillResult = {
    membersScanned: members.length,
    membersSkippedOwner: 0,
    rowsWritten: 0,
    rowsSkippedExisting: 0,
  }
  if (members.length === 0) {
    log('info', 'no members in DB — nothing to backfill (fresh install)')
    return result
  }

  // Group members by orgId so we can fetch each org's workspaces
  // once instead of once per member.
  const byOrg = new Map<string, MemberDoc[]>()
  for (const m of members) {
    const key = String(m.organizationId)
    const arr = byOrg.get(key) ?? []
    arr.push(m)
    byOrg.set(key, arr)
  }

  // listWorkspacesInOrgs takes a string[] orgIds — we already have
  // the keys in `byOrg`. Fetch in one call to minimize Mongo hops.
  const orgIds = Array.from(byOrg.keys())
  const workspaces = await listWorkspacesInOrgs(orgIds)
  const workspacesByOrg = new Map<string, string[]>()
  for (const w of workspaces) {
    const arr = workspacesByOrg.get(w.orgId) ?? []
    arr.push(w._id)
    workspacesByOrg.set(w.orgId, arr)
  }

  for (const [orgId, orgMembers] of byOrg) {
    const wsIds = workspacesByOrg.get(orgId) ?? []
    if (wsIds.length === 0) continue // org has no workspaces; nothing to grant
    for (const m of orgMembers) {
      const mapped = mapOrgRoleToWorkspaceRole(m.role)
      if (mapped === null) {
        if (m.role === 'owner') result.membersSkippedOwner++
        continue
      }
      for (const workspaceId of wsIds) {
        // Idempotent — `findOne` first, skip if a row exists. The
        // unique index would also catch duplicates, but checking
        // first keeps the log line accurate.
        const existing = await WorkspaceMembership.findOne({
          workspaceId,
          subjectType: 'user',
          subjectId: String(m.userId),
        }).exec()
        if (existing) {
          result.rowsSkippedExisting++
          continue
        }
        await WorkspaceMembership.create({
          _id: randomUUID(),
          workspaceId,
          subjectType: 'user',
          subjectId: String(m.userId),
          role: mapped,
          grantedBy: String(m.userId), // self-grant for the migration; no human actor
          grantedOrigin: 'direct',
        })
        result.rowsWritten++
      }
    }
  }

  log(
    'info',
    `scanned ${result.membersScanned} member(s); wrote ${result.rowsWritten} membership row(s); ` +
      `skipped ${result.rowsSkippedExisting} existing; skipped ${result.membersSkippedOwner} owner(s)`,
  )
  return result
}
