/**
 * /api/orgs/:orgId/audit — the customer-facing Organization Audit Log
 * read route.
 *
 * Read-only, gated by `requireOrgPermission('audit.read')` (owner/admin).
 * The route is a thin shell: it parses pagination/time params and
 * delegates to `readOrgAuditLog`, which scopes to `req.org`, enforces the
 * visible-action whitelist, and returns server-redacted rows (no
 * before/after/meta/targetId ever crosses the wire — see
 * `application/audit/orgAuditView.ts`).
 *
 * Mounts on the `/api/orgs` base alongside `orgsRouter` / `usageRouter`;
 * kept a separate router because the audit read is its own concern (its
 * own permission + read use-case). `req.org` is populated by the gate.
 */
import { Router } from 'express'
import { requireOrgPermission } from '@server/infrastructure/auth/middleware.js'
import { readOrgAuditLog } from '@server/application/audit/orgAuditReader.js'
import { resolveUserIdsByEmail } from '@server/infrastructure/users/index.js'

const router = Router()

/** Parse a non-negative integer query param; undefined when absent or
 * malformed (the reader clamps to its own bounds). */
function intParam(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : undefined
}

/** Parse an ISO date query param; undefined when absent or invalid. */
function dateParam(raw: unknown): Date | undefined {
  if (typeof raw !== 'string') return undefined
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? undefined : d
}

/** Parse a non-empty trimmed string query param; undefined otherwise. */
function strParam(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const t = raw.trim()
  return t.length > 0 ? t : undefined
}

router.get('/:orgId/audit', requireOrgPermission('audit.read'), async (req, res) => {
  try {
    const actor = strParam(req.query.actor)
    // Actor filter resolves the query (email) → user ids (mirrors the admin
    // Audit route). The resolved list — including `[]` for "no match" — is
    // handed to the reader, which owns the empty short-circuit + clamping so
    // the response shape is identical on every path.
    const actorUserIds = actor ? await resolveUserIdsByEmail(actor) : undefined

    const page = await readOrgAuditLog(req.org!._id, {
      limit: intParam(req.query.limit),
      offset: intParam(req.query.offset),
      since: dateParam(req.query.since),
      until: dateParam(req.query.until),
      category: strParam(req.query.category),
      actorUserIds,
    })
    res.json(page)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to read the audit log',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
