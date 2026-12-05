/**
 * /api/me — single source of truth the frontend reads on boot to
 * resolve "who am I, what orgs am I in, do I need onboarding?"
 *
 * Returning everything in one call means there's no race between
 * "fetch user", "fetch orgs", "decide route" — the frontend renders
 * deterministically off a single payload. Avoids the flicker between
 * a partially-loaded shell and the onboarding wizard.
 *
 * Shape:
 *   {
 *     user: { id, email, name, emailVerified, isSuperadmin?, isInternalSupport?, timezone? },
 *     orgs: [{ _id, name, slug, role, ... }],
 *     workspaceRoles: { [workspaceId]: 'admin'|'tester'|'reviewer' },
 *     needsOnboarding: orgs.length === 0,
 *     impersonation: { actorUserId } | null
 *   }
 *
 * `workspaceRoles` lets the frontend's `useCanIWorkspace` hook do a
 * real `hasWorkspacePermission` check without per-request lookups.
 * Covers every workspace the user can reach (all three resolution
 * paths — same as the middleware's `requireWorkspaceMember`):
 *   - Direct WorkspaceMembership grants → that row's role
 *   - Team-mediated grants → max role across every team the user is
 *     in that has a grant on this workspace
 *   - Implicit reach for org Owners → `admin` on every workspace in
 *     the orgs they own (the break-glass)
 * Owner implicit always wins (resolution MAX), so a user who's
 * both org Owner and explicit reviewer on a workspace gets `admin`
 * in the map.
 *
 * `user.isSuperadmin` reflects the **persisted flag** — not the
 * escalated state. The frontend's `useCanAccessAdmin` reads it to
 * decide whether to render the admin sidebar entry; the actual
 * `x-superadmin-mode` opt-in lives in `auth/superadminMode.ts` and is
 * a separate per-request choice (NIST AC-6(2) two-factor pattern).
 *
 * `impersonation` is non-null when the current session was created
 * via Better Auth's `/api/auth/admin/impersonate-user` — it carries
 * the acting superadmin's user id. The frontend reads this to render
 * the amber impersonation banner so the operator never forgets which
 * identity they're acting as.
 *
 * Soft-deleted orgs are filtered out by `listOrgsForUser`, so a user
 * whose only org is in its 30-day recovery window correctly reads as
 * `needsOnboarding: true` (frontend lands them on the wizard; recovery
 * happens via a separate URL).
 *
 */
import { Router } from 'express'
import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { getUserDeletedAt } from '@server/domain/users/index.js'
import { RECOVERY_WINDOW_MS, RECOVERY_WINDOW_DAYS } from '@server/domain/orgs/index.js'
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import { entitlement, gateApplies, type BillingGateState } from '@server/application/entitlement/index.js'
import { billingHandoffStartUrl } from '@server/infrastructure/accounts/index.js'
import * as notificationRepo from '@server/domain/notifications/notificationRepository.js'
import * as prefRepo from '@server/domain/notifications/notificationPreferenceRepository.js'
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { PreferenceMatrix } from '@server/db/models/NotificationPreference.js'
import { canSend } from '@server/infrastructure/email/transport.js'
import {
  listEventsInScopeForUser,
  loadUserScopeFacts,
  isScopeVisibleToUser,
  describeRolesForUser,
} from '@server/application/notifications/userScope.js'
import {
  EVENT_METADATA,
  type NotificationEventMetadata,
} from '@server/application/notifications/events/metadata.js'

const router = Router()

/** Project the in-scope event metadata + the user's saved prefs into
 * the wire shape the Notifications settings UI renders. Shared by the
 * preferences GET and PUT so both return an identical row shape.
 *
 * `scope` is surfaced so the frontend can badge each
 * group with the roles that see it and fence the superadmin-scoped
 * `Platform` group apart — it never re-derives scope from the event
 * type, keeping the registry the single source of truth.
 *
 * `description` carries the event's email sentence only when this
 * installation can send email. */
function projectPreferenceEvents(
  visible: NotificationEventMetadata[],
  matrix: PreferenceMatrix,
) {
  return visible.map((meta) => ({
    type: meta.type,
    label: meta.label,
    description:
      meta.emailNote && canSend() ? `${meta.description} ${meta.emailNote}` : meta.description,
    group: meta.group,
    scope: meta.scope,
    prefs: matrix[meta.type],
  }))
}

router.get('/', requireSession, async (req, res) => {
  try {
    // Account scheduled for deletion: a re-logged-in user must
    // land on the restore prompt, not the app. Recovery is an explicit
    // action (POST /api/account/recover) — never a side effect of
    // logging in — so we only surface the pending state + countdown here.
    const deletedAt = await getUserDeletedAt(req.user!.id)
    if (deletedAt) {
      return res.json({
        user: req.user,
        deletionPending: true,
        recoverableUntil: deletedAt.getTime() + RECOVERY_WINDOW_MS,
      })
    }

    const orgs = await listOrgsForUser(req.user!.id)
    const activeWorkspaces =
      orgs.length > 0 ? await listWorkspacesInOrgs(orgs.map((o) => o._id)) : []

    // Workspace-tier role map. Three sources, MAX wins (direct grant,
    // team-mediated grant, org-Owner implicit) — see
    // `resolveWorkspaceRolesForUser` for the resolution rules. The
    // map covers only ACTIVE workspaces the user can actually reach,
    // matching what `requireWorkspaceMember` enforces, so the
    // frontend's `useCanIWorkspace` hook can trust it.
    const workspaceRoles = await resolveWorkspaceRolesForUser(
      req.user!.id,
      orgs,
      activeWorkspaces,
    )

    // `impersonatedBy` comes from the raw Better Auth session that
    // `resolveSession` already cached on `req` — no second
    // getSession call means no failure path that could fail-open
    // and silently hide the impersonation banner. If the upstream
    // session resolution didn't populate the raw session (shouldn't
    // happen post-requireSession but defensive), we surface null.
    const impersonatedBy = req._sessionRaw?.impersonatedBy ?? null

    // Which onboarding screen to show, on a deployment that bills its
    // customers. Asked on every identity read, not only the first,
    // because a payment that was started and abandoned leaves somebody with
    // an organization and no plan: checked once at signup, they would land
    // in a product where nothing works and nothing says why.
    //
    // ASKED, never read from a field here. The engine no longer keeps any
    // local place that might hold one, so a gate built on a local field
    // would have nothing to read.
    //
    // One call, and only when there is an organization to ask about. On every
    // install that does not bill its customers the port answers `fine`
    // without going anywhere near a network.
    // Every organization, not just the oldest. A user can belong to several,
    // and this answer applies to every route they take, so reading one and
    // applying it everywhere would block somebody over an organization they
    // were not working in. They are let through if ANY of their
    // organizations can work; the state shown is the first one's, so the
    // screen has something true to say about why they are held.
    //
    // Stops at the first healthy one, so the common case of a single
    // organization is a single call.
    let billing: BillingGateState = 'fine'
    for (const [i, org] of orgs.entries()) {
      const state = await entitlement().billingGateState(org._id)
      if (state === 'fine') { billing = 'fine'; break }
      if (i === 0) billing = state
    }

    res.json({
      user: req.user,
      orgs,
      workspaceRoles,
      // Still means exactly what it has always meant: this user has no
      // organization. NOT widened to cover a billing problem, because the
      // onboarding screen's own provisioning effect keys off it and would
      // then re-provision, or reopen a stale checkout, for an existing
      // customer whose only problem is an unpaid plan. The gate combines
      // the two itself.
      needsOnboarding: orgs.length === 0,
      billing,
      // Whether this deployment bills its customers at all. The same
      // predicate the onboarding gate keys off, surfaced so the frontend can
      // show the Billing entry only where there is billing to reach and hide
      // it entirely on a self-hosted engine. Rides this boot payload rather
      // than a separate endpoint.
      billingEnabled: gateApplies(),
      // Where the billing gate's button sends a hosted customer to
      // start the sign-in handoff, or null when this install hands nobody
      // over. Rides the boot payload the gate already reads, so there is no
      // separate config endpoint.
      billingHandoffUrl: billingHandoffStartUrl(),
      // How many days a deleted org / workspace / account is held before
      // it's gone for good — 0 means no hold (deletes are permanent on the
      // spot). The delete-confirm dialogs read this to say "permanent" vs
      // "held N days" without deleting first. It is the same value the
      // recovery math uses, so the copy can't disagree with the hold
      // that's actually enforced.
      recoveryWindowDays: RECOVERY_WINDOW_DAYS,
      impersonation: impersonatedBy ? { actorUserId: impersonatedBy } : null,
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve identity',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// Personal-org provisioning is no longer a `/me` endpoint. It now happens
// inside `POST /api/onboarding/resolve`, the single onboarding entry
// point: the gate calls /resolve, which provisions the personal org and drops
// the user into their workspace. The old `POST /api/me/provision` was a second
// way to do the provision half alone — retired here so there's one path, not
// two (ADR 0027). The provisioner itself (`provisionPersonalOrg`) is
// unchanged; /resolve owns the session-forwarding call now.

// ── /api/me/notifications — bell-icon backing endpoints ──
//
// All six endpoints are user-scoped: the userId comes from the
// session (`req.user!.id`); the route handlers do not accept a
// userId query param. This is structural enforcement of ownership —
// the repo's `markRead(id, userId)` / `deleteForUser(id, userId)`
// filter on both _id AND userId so a caller cannot touch another
// user's notification, but the route never even exposes the option.

/** Feed pull. Cursor-paginated via `before` (ISO date string), capped
 * at `limit` (default 20, max 100). Returns newest-first. */
router.get('/notifications', requireSession, async (req, res) => {
  try {
    const userId = req.user!.id
    const limitRaw = Number.parseInt(String(req.query.limit ?? '20'), 10)
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(limitRaw, 1), 100)
      : 20

    let before: Date | undefined
    if (typeof req.query.before === 'string' && req.query.before.length > 0) {
      const parsed = new Date(req.query.before)
      if (Number.isNaN(parsed.getTime())) {
        res.status(400).json({ error: 'Invalid `before` cursor (must be an ISO date string)' })
        return
      }
      before = parsed
    }

    const items = await notificationRepo.listForUser(userId, { limit, before })
    res.json({ items })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load notifications',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Unread count for the bell-icon badge. Cheap query (`countDocuments`
 * on the `{userId, read}` compound index). Frontend polls this every
 * 30s while the page is visible. */
router.get('/notifications/unread-count', requireSession, async (req, res) => {
  try {
    const count = await notificationRepo.unreadCount(req.user!.id)
    res.json({ count })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load unread count',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Mark a single notification read. Idempotent — marking an already-
 * read notification returns 200 with `updated: false`. Ownership
 * enforced by the repo's compound filter (userId + _id). */
router.post('/notifications/:id/read', requireSession, async (req, res) => {
  try {
    const id = String(req.params.id)
    const updated = await notificationRepo.markRead(id, req.user!.id)
    res.json({ updated })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to mark read',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Mark every unread notification for the user as read. Returns the
 * count actually flipped (zero if everything was already read). */
router.post('/notifications/mark-all-read', requireSession, async (req, res) => {
  try {
    const updated = await notificationRepo.markAllRead(req.user!.id)
    res.json({ updated })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to mark all read',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Dismiss (hard-delete) a single notification. Idempotent —
 * dismissing a missing / already-dismissed notification returns 200
 * with `deleted: false`. Ownership enforced by the repo's compound
 * filter (userId + _id). */
router.delete('/notifications/:id', requireSession, async (req, res) => {
  try {
    const id = String(req.params.id)
    const deleted = await notificationRepo.deleteForUser(id, req.user!.id)
    res.json({ deleted })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to dismiss notification',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Clear (hard-delete) every notification for the user — read and
 * unread alike. Returns the count actually deleted (zero if the feed
 * was already empty). */
router.delete('/notifications', requireSession, async (req, res) => {
  try {
    const deleted = await notificationRepo.deleteAllForUser(req.user!.id)
    res.json({ deleted })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to clear notifications',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── /api/me/notifications/preferences — settings matrix ──

/** Read the user's preference matrix, role-scoped. Returns
 * ONLY events the user could ever be a recipient of, with their
 * current `{ inApp, email }` resolution. Metadata (label, description,
 * group) is returned alongside so the frontend renders without
 * hardcoded copy.
 *
 * Out-of-scope events are filtered entirely — a tester user doesn't
 * see `agent.budget_tripped`'s row, can't opt in via the matrix,
 * and won't receive the notification (defense-in-depth — the fan-out
 * resolver enforces this independently). */
router.get('/notifications/preferences', requireSession, async (req, res) => {
  try {
    const userId = req.user!.id
    const [matrix, visible, roleContext] = await Promise.all([
      prefRepo.getMatrixForUser(userId),
      listEventsInScopeForUser(userId),
      // The viewer's resolved roles, so the UI can show WHY this set
      // of events appears (the role-context strip).
      describeRolesForUser(userId),
    ])

    // `events` carries copy + scope so the UI renders without
    // hardcoded strings; `roleContext` backs the role-context strip.
    const events = projectPreferenceEvents(visible, matrix)
    res.json({ events, roleContext })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load notification preferences',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Update the user's preference matrix. Body shape:
 *   { preferences: { '<eventType>': { inApp: boolean, email: boolean }, ... } }
 *
 * Partial matrices are accepted (event keys absent from the body
 * leave existing values alone). Unknown event-type keys are silently
 * filtered by the repo (typed `NOTIFICATION_EVENT_TYPES` set). Per-
 * key validation here rejects non-boolean transport values with a
 * 400 so a malformed UI bug surfaces as an HTTP error rather than
 * silently dropping a setting. */
router.put('/notifications/preferences', requireSession, async (req, res) => {
  try {
    const body = req.body as { preferences?: unknown } | undefined
    const raw = body?.preferences
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: '`preferences` must be an object keyed by event type' })
      return
    }

    const matrix: Record<
      string,
      { inApp: boolean; email: boolean; settings?: Record<string, string> }
    > = {}
    for (const [eventType, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') {
        res.status(400).json({
          error: `Invalid value for "${eventType}": expected { inApp, email, settings? }`,
        })
        return
      }
      const v = value as { inApp?: unknown; email?: unknown; settings?: unknown }
      if (typeof v.inApp !== 'boolean' || typeof v.email !== 'boolean') {
        res.status(400).json({
          error: `Invalid transport values for "${eventType}": inApp and email must be booleans`,
        })
        return
      }
      // Optional `settings` — per-event keys (e.g. `pdfType` for
      // `run.completed`). Only string values accepted; the per-
      // event valid-key registry lives in the consumer (the
      // attachment builder for run.completed, etc.). Unknown keys
      // round-trip silently — same forgiveness pattern as unknown
      // event types in the repo.
      let settings: Record<string, string> | undefined
      if (v.settings !== undefined) {
        if (typeof v.settings !== 'object' || v.settings === null || Array.isArray(v.settings)) {
          res.status(400).json({
            error: `Invalid settings for "${eventType}": expected an object`,
          })
          return
        }
        const cleaned: Record<string, string> = {}
        for (const [k, sv] of Object.entries(v.settings as Record<string, unknown>)) {
          if (typeof sv !== 'string') {
            res.status(400).json({
              error: `Invalid setting "${eventType}.${k}": expected a string`,
            })
            return
          }
          cleaned[k] = sv
        }
        if (Object.keys(cleaned).length > 0) settings = cleaned
      }
      matrix[eventType] = settings
        ? { inApp: v.inApp, email: v.email, settings }
        : { inApp: v.inApp, email: v.email }
    }

    // Role-scope guard — reject writes to events the user
    // can't receive, even if their frontend somehow sent them. The
    // matrix UI hides these rows, but a stale build or hand-crafted
    // POST shouldn't be able to poison the pref doc with rows that
    // have no runtime meaning. Defense-in-depth.
    const userId = req.user!.id
    const facts = await loadUserScopeFacts(userId)
    for (const eventType of Object.keys(matrix)) {
      const meta = EVENT_METADATA[eventType as NotificationEventType]
      if (!meta) {
        // Unknown event types are silently dropped by the repo, but
        // this layer surfaces them — useful operator signal.
        res.status(400).json({ error: `Unknown event type: "${eventType}"` })
        return
      }
      if (!isScopeVisibleToUser(meta.scope, facts)) {
        res.status(403).json({
          error: `Event "${eventType}" is not in your role scope; preference cannot be set.`,
        })
        return
      }
    }

    // Cast to the typed shape — the repo filters unknown keys against
    // NOTIFICATION_EVENT_TYPES at the runtime layer; TypeScript can't
    // statically narrow the keys from a JSON body.
    await prefRepo.upsertForUser(
      userId,
      matrix as Partial<
        Record<
          NotificationEventType,
          { inApp: boolean; email: boolean; settings?: Record<string, string> }
        >
      >,
    )

    // Return the post-write scoped events shape so the client
    // replaces in-memory state without a second GET.
    const [updatedMatrix, visible] = await Promise.all([
      prefRepo.getMatrixForUser(userId),
      listEventsInScopeForUser(userId),
    ])
    // Same projection as GET (scope included) so the client's post-
    // save state replacement keeps the group badges intact. The
    // role-context strip is loaded once on GET and doesn't change on
    // a preference write, so it isn't re-sent here.
    const events = projectPreferenceEvents(visible, updatedMatrix)
    res.json({ events })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to save notification preferences',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
