/**
 * /api/admin/operator-tokens — superadmin-only minting of capability-
 * scoped operator tokens. These are the credential the model
 * an outside tool authenticates with: a Better Auth api-key stamped with
 * `metadata.capability = 'operator'`, owned by the minting superadmin.
 *
 * Why minting is a SERVER route behind `requireSuperadmin`, never the
 * Better Auth client plugin: the api-key plugin lets ANY signed-in user
 * self-stamp metadata, so a client-side mint of `capability:'operator'`
 * would be a privilege-escalation hole. Setting the capability here —
 * under the superadmin gate — is the first of three confinement layers
 * (the second is `requireOperatorCapability`'s owner-is-superadmin
 * anchor; the third is `rejectOperatorToken` on every other gate). See
 * ADR 0028.
 *
 * Endpoints (the requester's OWN operator tokens — a cross-superadmin
 * registry is a deliberate non-goal for this slice):
 *   - GET    /     — list (safe fields only; never the hashed key)
 *   - POST   /     — mint; the plaintext is returned ONCE
 *   - DELETE /:id  — revoke
 *
 * A minted token is inert until the operator run routes that accept it
 * land (the follow-up slice): every existing gate denies it via
 * `rejectOperatorToken`. Mint + revoke are audited; the token's eventual
 * USE rides the existing `superadmin.access` row.
 *
 * Why a sibling under `routes/admin/`: trust boundary — minting an
 * admin-tier credential is a superadmin operation (CLAUDE.md
 * §"routes/admin/").
 */
import { Router } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  auditRepo,
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()
router.use(requireSession, requireSuperadmin)

/** The metadata marker the auth gate reads. Keep in sync with
 * `requireOperatorCapability` / `rejectOperatorToken` in middleware.ts. */
const OPERATOR_CAPABILITY = 'operator'
/** All operator tokens share a distinguishing prefix so an operator can
 * tell them apart from workspace PATs at a glance. */
const OPERATOR_PREFIX = 'otto_op_'
/** Default lifetime when the caller doesn't pick one. Short by design —
 * an automation credential should rotate. */
const DEFAULT_EXPIRY_DAYS = 30
const MAX_EXPIRY_DAYS = 365
const DAY_SECONDS = 60 * 60 * 24

interface OperatorTokenRow {
  id: string
  name: string | null
  /** Display-only token preview (prefix + first chars). Never the key. */
  start: string | null
  createdAt: string | null
  expiresAt: string | null
}

/** Tolerate metadata as an object or a JSON string — Better Auth's
 * adapter has serialized it both ways across versions (same tolerance as
 * `parseApiKeyMetadata` in the auth middleware). */
function readCapability(metadata: unknown): string | undefined {
  let meta: { capability?: unknown } | null = null
  if (metadata && typeof metadata === 'object') {
    meta = metadata as { capability?: unknown }
  } else if (typeof metadata === 'string') {
    try {
      meta = JSON.parse(metadata) as { capability?: unknown }
    } catch {
      meta = null
    }
  }
  return typeof meta?.capability === 'string' ? meta.capability : undefined
}

function toIso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'string') return v
  return null
}

/** Better Auth's `listApiKeys` returns the session user's keys. Narrow
 * to the requester's operator tokens. Cast through `unknown` because the
 * plugin's response type isn't surfaced in our call-site types. */
async function listOperatorKeysForRequester(
  headers: Headers,
): Promise<Array<Record<string, unknown>>> {
  // The server API returns the keys wrapped (`{ apiKeys: [...] }`, same
  // shape the `/api/auth/api-key/list` HTTP endpoint surfaces) — not a
  // bare array. Normalize either form (and anything unexpected → empty)
  // so a shape change can't throw a 500 on this admin surface.
  const result = (await getAuth().api.listApiKeys({ headers })) as unknown
  const raw = Array.isArray(result)
    ? result
    : (result as { apiKeys?: unknown } | null)?.apiKeys
  const keys = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
  return keys.filter((k) => readCapability(k.metadata) === OPERATOR_CAPABILITY)
}

// ── GET ───────────────────────────────────────────────────────────────────

/** List the requester's own operator tokens. Safe fields only — the
 * hashed key is never returned, and the one-time plaintext is only ever
 * surfaced by the create response. */
router.get('/', async (req, res) => {
  try {
    const keys = await listOperatorKeysForRequester(fromNodeHeaders(req.headers))
    const rows: OperatorTokenRow[] = keys.map((k) => ({
      id: String(k.id ?? ''),
      name: typeof k.name === 'string' ? k.name : null,
      start: typeof k.start === 'string' ? k.start : null,
      createdAt: toIso(k.createdAt),
      expiresAt: toIso(k.expiresAt),
    }))
    res.json({ tokens: rows })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list operator tokens',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── POST ──────────────────────────────────────────────────────────────────

interface CreateBody {
  name?: unknown
  expiresInDays?: unknown
}

/** Mint an operator token owned by the requesting superadmin. The
 * plaintext is returned exactly once. The audit row is written AFTER
 * success so its targetId is the real key id (and a failed mint — which
 * creates nothing — leaves no audit row). */
router.post('/', async (req, res) => {
  const body = req.body as CreateBody | undefined
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  if (!name) {
    return res.status(400).json({ error: 'Give the token a name so you can recognize it later.' })
  }
  if (name.length > 80) {
    return res.status(400).json({ error: 'That name is too long — keep it under 80 characters.' })
  }

  let days = DEFAULT_EXPIRY_DAYS
  if (body?.expiresInDays !== undefined) {
    const n = Number(body.expiresInDays)
    if (!Number.isFinite(n) || n < 1 || n > MAX_EXPIRY_DAYS) {
      return res.status(400).json({ error: `Pick an expiry between 1 and ${MAX_EXPIRY_DAYS} days.` })
    }
    days = Math.floor(n)
  }

  try {
    // Create through Better Auth so the key is hashed at rest and the
    // plaintext is surfaced exactly once. `userId` ties ownership to the
    // minting superadmin (the gate's owner-is-superadmin anchor reads
    // it); `capability` is the marker the gate honors. The endpoint's
    // body type is derived from a Zod schema that doesn't surface the
    // server-only `userId` field, so cast the call to a loose signature —
    // `auth.api.createApiKey` honors `userId` at runtime server-side.
    const createApiKey = getAuth().api.createApiKey as unknown as (args: {
      body: Record<string, unknown>
      headers: Headers
    }) => Promise<Record<string, unknown>>
    const created = await createApiKey({
      body: {
        name,
        prefix: OPERATOR_PREFIX,
        expiresIn: days * DAY_SECONDS,
        metadata: { capability: OPERATOR_CAPABILITY },
        userId: req.user!.id,
      },
      headers: fromNodeHeaders(req.headers),
    })

    await auditRepo.record({
      action: AUDIT_ACTIONS.operatorToken.created,
      actorUserId: req.user!.id,
      targetType: AUDIT_TARGET_TYPES.operator_token,
      targetId: String(created.id ?? ''),
      meta: { name, expiresAt: toIso(created.expiresAt) },
      result: 'success',
    })

    res.status(201).json({
      token: {
        id: String(created.id ?? ''),
        name,
        // Plaintext — the ONLY time it's returned. The client surfaces
        // it once and drops it.
        key: String(created.key ?? ''),
        createdAt: toIso(created.createdAt),
        expiresAt: toIso(created.expiresAt),
      },
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to create operator token',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── DELETE ──────────────────────────────────────────────────────────────────

/** Revoke one of the requester's own operator tokens. Confirms the
 * target is the requester's operator token BEFORE deleting (so this
 * endpoint can't delete an arbitrary api-key id, and the audit row's
 * `before.name` is real). Revoke takes effect on the next request — the
 * gate re-reads the key every time. */
router.delete('/:id', async (req, res) => {
  const rawId = req.params.id
  const id = Array.isArray(rawId) ? rawId[0] : rawId
  if (!id) {
    return res.status(400).json({ error: 'id path param is required' })
  }

  let name: string | null = null
  try {
    const keys = await listOperatorKeysForRequester(fromNodeHeaders(req.headers))
    const match = keys.find((k) => String(k.id ?? '') === id)
    if (!match) {
      return res.status(404).json({ error: 'No operator token with that id.' })
    }
    name = typeof match.name === 'string' ? match.name : null
  } catch (err) {
    return res.status(500).json({
      error: 'Failed to look up operator token',
      message: err instanceof Error ? err.message : String(err),
    })
  }

  try {
    await auditedAction(
      {
        action: AUDIT_ACTIONS.operatorToken.revoked,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.operator_token,
        targetId: id,
        before: { name },
        meta: { via: req.originalUrl },
      },
      async () => {
        await getAuth().api.deleteApiKey({
          body: { keyId: id },
          headers: fromNodeHeaders(req.headers),
        })
      },
    )
    res.status(204).end()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to revoke operator token',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
