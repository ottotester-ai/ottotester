/**
 * /api/admin/orgs — superadmin-only org provisioning.
 *
 * Org creation is a privileged, tenant-creating operation: it spins up
 * a new billing entity, a new governance footprint, and a new support
 * surface. That's qualitatively different from creating a workspace
 * (an intra-org action that any org Owner / Admin / Member already
 * does) — so the create flow moved out of `/api/orgs` (self-serve in
 * an earlier shape) into this admin-tier router and now requires a
 * superadmin caller. Admin-provisioned, not user-self-serve.
 *
 * Two endpoints:
 *
 *   - `GET  /api/admin/orgs` — every active (non-soft-deleted) org with
 *     owner email + workspace count, sorted by createdAt asc. The
 *     superadmin lands here from `/admin` → "Organizations" and uses it
 *     as a directory of who exists. Soft-deleted orgs are out of scope
 *     here; recovery lives on the per-user recovery surface.
 *
 *   - `POST /api/admin/orgs` — create an org and assign a designated
 *     user as its first owner. Body is `{ name, ownerEmail }`. The
 *     ownerEmail is resolved against the `users` collection; missing
 *     emails return 400 (the user must sign up before they can own an
 *     org — same shape as `INITIAL_SUPERADMINS` bootstrap). The
 *     calling superadmin is NOT added as a member — better-auth's
 *     `createOrganization({ userId })` honors the explicit userId and
 *     enrolls only that user, so the org's membership list starts at
 *     [<designated-owner>], not [<superadmin>, <designated-owner>].
 *
 * Both endpoints sit behind `requireSession` + `requireSuperadmin`
 * (mounted at module scope, same shape as `admin/pricing.ts`). The
 * frontend `<RequireSuperadmin>` route wrapper is UX defense-in-depth;
 * this middleware is the actual data-protection boundary.
 *
 * Why a sibling file rather than another handler in `routes/orgs.ts`:
 * trust boundary. `routes/admin/` groups routes by gate, and every
 * file inside is "this lives behind the admin-tier gate" (see CLAUDE.md
 * §"routes/admin/ — trust-boundary grouping"). Org create is now
 * purely superadmin-gated, so it belongs here. The other org-scoped
 * routes (GET/PATCH/DELETE/members/invitations) remain in
 * `routes/orgs.ts` — they're user-context / workspace-member gated,
 * not superadmin.
 */
import { Router } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  findUserByEmail,
  findUsersByIds,
} from '@server/infrastructure/auth/userRepository.js'
import mongoose from 'mongoose'
import {
  asId,
  idToString,
} from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import type { OrgDoc, MemberDoc } from '@server/db/models/Org.js'
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'
import { previewSweepCount } from '@server/infrastructure/git/appRepo.js'
import { getWorktreeRetentionDays } from '@server/infrastructure/git/stateLayout.js'
import {
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

/** Slug shape (mirrors `routes/orgs.ts` pre-move): lowercase
 * alphanumerics + hyphens, no leading/trailing hyphens. Kept inline
 * here rather than imported because the old POST handler in
 * `routes/orgs.ts` is being deleted in the same change. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

interface OrgListRow {
  id: string
  name: string
  slug: string
  createdAt: Date
  ownerUserId?: string
  ownerEmail?: string
  workspaceCount: number
}

// ── GET ────────────────────────────────────────────────────────────────

/** List every active org, projected for the admin directory view.
 *
 * Three single-collection reads + one batch user lookup (no N+1):
 *   1. organizations (active only)
 *   2. members (owners only, restricted to the org ids from #1)
 *   3. workspaces (batched by orgIds, soft-deleted excluded)
 *   4. users (batched by owner user ids)
 *
 * Each org may have zero owners (an unusual but possible state when an
 * owner has been removed without ownership transfer — the recovery
 * window cron would eventually catch the org as undeletable; this list
 * still surfaces it so the superadmin can fix it). The first owner per
 * org is the one displayed; the schema doesn't pick "primary" so we
 * pick by membership createdAt ascending. */
router.get('/', async (_req, res) => {
  try {
    const db = mongoose.connection.db
    if (!db) throw new Error('mongoose.connection.db is undefined')

    const orgs = (await db
      .collection<OrgDoc>('organizations')
      .find({ deletedAt: { $exists: false } } as never)
      .sort({ createdAt: 1 })
      .toArray()) as OrgDoc[]
    const orgIds = orgs.map((o) => idToString(o._id))
    if (orgIds.length === 0) {
      return res.json({ orgs: [] satisfies OrgListRow[] })
    }

    const ownerMembers = (await db
      .collection<MemberDoc>('members')
      .find(
        {
          organizationId: { $in: orgIds.map(asId) },
          role: 'owner',
        } as never,
      )
      .sort({ createdAt: 1 })
      .toArray()) as MemberDoc[]
    // Pick the FIRST owner per org (lowest createdAt). The list view
    // only renders one owner per row — multiple owners are legal but
    // rare and the admin can drill into the org's settings to see all.
    const firstOwnerByOrg = new Map<string, string>()
    for (const m of ownerMembers) {
      const oid = idToString(m.organizationId)
      if (!firstOwnerByOrg.has(oid)) {
        firstOwnerByOrg.set(oid, idToString(m.userId))
      }
    }
    const ownerUserIds = [...new Set(firstOwnerByOrg.values())]
    const usersById = await findUsersByIds(ownerUserIds)

    const workspaces = await listWorkspacesInOrgs(orgIds)
    const wsCountByOrg = new Map<string, number>()
    for (const w of workspaces) {
      wsCountByOrg.set(w.orgId, (wsCountByOrg.get(w.orgId) ?? 0) + 1)
    }

    const out: OrgListRow[] = orgs.map((o) => {
      const id = idToString(o._id)
      const ownerUserId = firstOwnerByOrg.get(id)
      return {
        id,
        name: o.name,
        slug: o.slug,
        createdAt: o.createdAt,
        ownerUserId,
        ownerEmail: ownerUserId ? usersById.get(ownerUserId)?.email : undefined,
        workspaceCount: wsCountByOrg.get(id) ?? 0,
      }
    })

    res.json({ orgs: out })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list orgs',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── POST ───────────────────────────────────────────────────────────────

/** Create an org with a designated owner. Body: `{ name, ownerEmail }`.
 *
 * Audit shape mirrors the pre-move handler in `routes/orgs.ts`:
 * manual audit (not `auditedAction`) because the org's real id isn't
 * known until the create returns — auditedAction captures targetId up
 * front. Inlining the record() calls lets the success row carry the
 * real org id and lets us distinguish failure modes ("better-auth
 * returned no org" vs throw vs missing-user).
 */
router.post('/', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    const ownerEmail =
      typeof req.body?.ownerEmail === 'string' ? req.body.ownerEmail.trim() : ''
    if (!name) {
      return res.status(400).json({ error: 'name is required' })
    }
    if (!ownerEmail) {
      return res.status(400).json({ error: 'ownerEmail is required' })
    }
    const slug = slugify(name)
    if (!slug) {
      return res.status(400).json({
        error: `Name "${name}" produces an empty slug — pick a name with at least one alphanumeric character`,
      })
    }

    const ownerUser = await findUserByEmail(ownerEmail)
    if (!ownerUser) {
      // Distinguished from a malformed body — this is "the email
      // doesn't match any signed-up user yet." The superadmin sees a
      // clear message and can have the prospective owner sign up
      // first, then re-run. Same shape as the
      // `INITIAL_SUPERADMINS`-missing-user warning in
      // `superadminBootstrap.ts`.
      return res.status(400).json({
        error: `No user found with email "${ownerEmail}" — they must sign up before they can be made an org owner.`,
      })
    }

    const auth = getAuth()
    let created: Awaited<ReturnType<typeof auth.api.createOrganization>>
    try {
      created = await auth.api.createOrganization({
        body: { name, slug, userId: ownerUser.id },
        headers: fromNodeHeaders(req.headers),
      })
    } catch (err) {
      void auditRepo
        .record({
          action: AUDIT_ACTIONS.org.created,
          actorUserId: req.user!.id,
          targetType: AUDIT_TARGET_TYPES.org,
          targetId: slug,
          meta: {
            name,
            slug,
            ownerUserId: ownerUser.id,
            ownerEmail: ownerUser.email,
            via: req.originalUrl,
          },
          result: 'failure',
          failureReason: err instanceof Error ? err.message : String(err),
        })
        .catch(() => {})
      throw err
    }
    if (!created) {
      void auditRepo
        .record({
          action: AUDIT_ACTIONS.org.created,
          actorUserId: req.user!.id,
          targetType: AUDIT_TARGET_TYPES.org,
          targetId: slug,
          meta: {
            name,
            slug,
            ownerUserId: ownerUser.id,
            ownerEmail: ownerUser.email,
            via: req.originalUrl,
          },
          result: 'failure',
          failureReason: 'Better Auth returned no org',
        })
        .catch(() => {})
      return res.status(500).json({ error: 'Better Auth returned no org' })
    }
    const newOrgId = (created as { id?: string }).id ?? slug
    void auditRepo
      .record({
        action: AUDIT_ACTIONS.org.created,
        actorUserId: req.user!.id,
        actorOrgId: (created as { id?: string }).id,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: newOrgId,
        meta: {
          name,
          slug,
          ownerUserId: ownerUser.id,
          ownerEmail: ownerUser.email,
          via: req.originalUrl,
          provisionedBy: 'admin',
        },
        after: {
          orgId: (created as { id?: string }).id ?? null,
          name,
          slug,
          ownerUserId: ownerUser.id,
        },
        result: 'success',
      })
      .catch(() => {})
    res.status(201).json(created)
  } catch (err) {
    const e = err as { status?: number; message?: string; body?: unknown }
    if (e?.status && typeof e.status === 'number') {
      return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
    }
    res.status(500).json({
      error: 'Failed to create org',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── Per-org CI settings ─────────────────────────────────────────────
// Superadmin-only knobs that the customer-facing Settings page
// deliberately doesn't expose: concurrency cap + artifact retention.
// Future: becomes the override slot under a Plan-layer resolver.

/** GET current values + the env-default each one falls back to when
 * the field is unset. UI uses this to pre-fill the form and to render
 * "(env default: N)" hints next to inputs. */
router.get('/:orgId/ci-settings', async (req, res) => {
  try {
    const orgId = String(req.params.orgId)
    const settings = await orgSettingsRepo.findByOrgId(orgId)
    res.json({
      orgId,
      maxConcurrentRuns: settings?.maxConcurrentRuns ?? null,
      artifactRetentionDays: settings?.artifactRetentionDays ?? null,
      envDefaults: {
        artifactRetentionDays: getWorktreeRetentionDays(),
      },
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to fetch CI settings',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** PATCH — update one or both fields. Pass `null` to clear back to
 * "unset / use env default". Numeric values must be non-negative
 * integers; `0` is a valid value (means "no enforcement" for
 * concurrency, "no retention window" for retention). */
router.patch('/:orgId/ci-settings', async (req, res) => {
  try {
    const orgId = String(req.params.orgId)
    const body = req.body as {
      maxConcurrentRuns?: number | null
      artifactRetentionDays?: number | null
    }

    const patch: { maxConcurrentRuns?: number | null; artifactRetentionDays?: number | null } = {}
    if ('maxConcurrentRuns' in body) {
      const v = body.maxConcurrentRuns
      if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0)) {
        return res.status(400).json({ error: 'maxConcurrentRuns must be a non-negative integer or null' })
      }
      patch.maxConcurrentRuns = v
    }
    if ('artifactRetentionDays' in body) {
      const v = body.artifactRetentionDays
      if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0)) {
        return res.status(400).json({ error: 'artifactRetentionDays must be a non-negative integer or null' })
      }
      patch.artifactRetentionDays = v
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'no fields to update' })
    }

    const before = await orgSettingsRepo.findByOrgId(orgId)
    const updated = await orgSettingsRepo.upsertCiSettingsByOrgId(orgId, patch)

    // Audit trail — superadmin tier change to a tenant config knob.
    // Same shape as other admin/orgs writes (org create + delete).
    void auditRepo
      .record({
        actorUserId: req.user?.id ?? '',
        action: AUDIT_ACTIONS.org.updated,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: orgId,
        meta: {
          via: req.originalUrl,
          field: 'ci-settings',
        },
        before: {
          maxConcurrentRuns: before?.maxConcurrentRuns ?? null,
          artifactRetentionDays: before?.artifactRetentionDays ?? null,
        },
        after: {
          maxConcurrentRuns: updated.maxConcurrentRuns ?? null,
          artifactRetentionDays: updated.artifactRetentionDays ?? null,
        },
        result: 'success',
      })
      .catch(() => {})

    res.json({
      orgId,
      maxConcurrentRuns: updated.maxConcurrentRuns ?? null,
      artifactRetentionDays: updated.artifactRetentionDays ?? null,
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to update CI settings',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** PATCH — classify the org as "OttoTester staff" (runs unbounded, not billed)
 * or clear the flag. This is a CLASSIFICATION change, deliberately
 * separate from plan assignment: it lives under `admin/orgs` (the field
 * classifies the ORG), and its audit payload is the boolean + org id only — no
 * owner email, no session, no page dump. A staff org has no customer plan, so
 * setting the flag also CLEARS any `planId`: the flag is the single
 * lever, and the entitlements resolver / credit balance / write-gate all exempt
 * on it directly. */
router.patch('/:orgId/internal', async (req, res) => {
  try {
    const orgId = String(req.params.orgId)
    const body = req.body as { internal?: unknown }
    if (typeof body.internal !== 'boolean') {
      return res.status(400).json({ error: 'internal must be a boolean' })
    }

    const before = await orgSettingsRepo.findByOrgId(orgId)
    const updated = await orgSettingsRepo.upsertInternalByOrgId(orgId, body.internal)

    void auditRepo
      .record({
        actorUserId: req.user?.id ?? '',
        action: AUDIT_ACTIONS.org.updated,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: orgId,
        // Bounded payload: the org id (targetId), which field changed,
        // and the boolean before/after — nothing else. Unlike the ci-settings
        // audit above, this one deliberately omits `via` (the request URL) to
        // keep the classification record strictly minimal.
        meta: { field: 'internal' },
        before: { internal: before?.internal === true },
        after: { internal: updated.internal === true },
        result: 'success',
      })
      .catch(() => {})

    res.json({ orgId, internal: updated.internal === true })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to update internal classification',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** GET preview of how many on-disk worktrees would be swept if
 * retention dropped to `?days=N`. Read-only, doesn't mutate anything.
 * The UI surfaces this inline before letting the operator save a
 * decrease so a fat-finger doesn't silently delete weeks of forensic
 * data.
 *
 * Delegates to `appRepo.previewSweepCount` so the count is computed
 * by the SAME slug-derivation + mtime-comparison logic the sweeper
 * uses — changes to slug shape in `appRepoSlug` automatically reach
 * both call sites. Orphaned repos (apps deleted but on-disk repo
 * still present) are NOT counted here — they're swept by the
 * env-default rule, not the per-org value. */
router.get('/:orgId/retention-impact', async (req, res) => {
  try {
    const orgId = String(req.params.orgId)
    const daysRaw = req.query.days
    const days = typeof daysRaw === 'string' ? parseInt(daysRaw, 10) : NaN
    if (!Number.isInteger(days) || days < 0) {
      return res.status(400).json({ error: 'days must be a non-negative integer' })
    }
    const affected = await previewSweepCount(orgId, days)
    res.json({ orgId, days, affected })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to compute retention impact',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
