/**
 * Keeps a customer's identity-provider client secret out of the
 * database in readable form.
 *
 * **The problem.** The Better Auth SSO plugin stores a connection's
 * OpenID settings as a JSON string in one column, client secret and
 * all, in clear text. Nothing in the plugin encrypts it, and there is
 * no hook on that model to do it: its schema declares a fixed field
 * set, so we cannot add a sidecar column either. Meanwhile the setup
 * screen tells the customer their secret is stored encrypted, and for
 * the buyers driving this work a customer's Entra secret sitting
 * readable in a collection is the kind of thing that fails a security
 * review on sight.
 *
 * **Why a wrapper around the adapter is the right seam.** Every one of
 * the plugin's fourteen accesses to that row goes through
 * `ctx.context.adapter` — `create`, `findOne`, `findMany`, `update`,
 * `incrementOne`. Nothing reads the database directly and nothing goes
 * through the internal adapter. So a wrapper over those methods sits in
 * every read and write path there is, which is the property that makes
 * this safe rather than merely likely. `createAdapterFactory`'s own
 * input/output transform hooks would have been tidier, but the Mongo
 * adapter already consumes them for its ObjectId handling.
 *
 * `mongodbAdapter(db, opts)` returns a *factory*, not an adapter, so
 * this wraps what the factory produces rather than the factory's own
 * call.
 *
 * **Why the value is re-wrapped rather than stored apart.** The plugin
 * hands the whole JSON blob to the OpenID client. Encrypting only the
 * one key inside it, and putting the blob back, means every other
 * consumer of that column keeps working without knowing this exists.
 *
 * SAML support, when it comes, adds `samlConfig`, which carries a private
 * key. It is deliberately NOT handled here: that work designs the field, and
 * encrypting a value before its owner exists invites a mismatch nobody
 * would notice. The list below is the place to extend.
 */
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'

/** The plugin's model key for a connection row. Better Auth passes the
 * model KEY to adapter methods, not the collection name, so this stays
 * `ssoProvider` even though the collection is `ssoproviders`. */
const SSO_MODEL = 'ssoProvider'

/** JSON columns on that model, and which key inside each holds a
 * secret. One entry today; SAML adds the second. */
const ENCRYPTED_JSON_FIELDS: ReadonlyArray<{ column: string; secretKey: string }> = [
  { column: 'oidcConfig', secretKey: 'clientSecret' },
]

/** Rewrite one JSON-string column, applying `transform` to the secret
 * inside it. Returns the value untouched when it is absent, is not a
 * string, does not parse, or carries no secret — a connection row we
 * cannot read is a row we must not corrupt, and the plugin's own
 * parsing is equally forgiving. */
function mapSecretInJson(
  value: unknown,
  secretKey: string,
  transform: (secret: string) => string | undefined,
): unknown {
  if (typeof value !== 'string' || value === '') return value
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return value
  }
  if (!parsed || typeof parsed !== 'object') return value
  const obj = parsed as Record<string, unknown>
  const secret = obj[secretKey]
  if (typeof secret !== 'string' || secret === '') return value
  const next = transform(secret)
  if (next === undefined || next === secret) return value
  return JSON.stringify({ ...obj, [secretKey]: next })
}

/** Apply `transform` to every configured secret on one row-shaped
 * object. Mutation-free: returns a copy only when something changed, so
 * an untouched row keeps its identity and its other fields exactly. */
function mapRow<T>(row: T, transform: (secret: string) => string | undefined): T {
  if (!row || typeof row !== 'object') return row
  const src = row as Record<string, unknown>
  let out: Record<string, unknown> | null = null
  for (const { column, secretKey } of ENCRYPTED_JSON_FIELDS) {
    if (!(column in src)) continue
    const next = mapSecretInJson(src[column], secretKey, transform)
    if (next === src[column]) continue
    out = out ?? { ...src }
    out[column] = next
  }
  return (out ?? src) as T
}

const encryptRow = <T>(row: T): T => mapRow(row, (s) => encryptSecret(s))
const decryptRow = <T>(row: T): T => mapRow(row, (s) => decryptSecret(s))

/** Minimal shape this wrapper needs. Structural rather than imported so
 * a Better Auth adapter-type reshuffle does not break the build for a
 * signature we only pass through. */
type AdapterLike = Record<string, unknown> & {
  create: (args: { model: string; data: unknown; [k: string]: unknown }) => Promise<unknown>
  update: (args: { model: string; update: unknown; [k: string]: unknown }) => Promise<unknown>
  findOne: (args: { model: string; [k: string]: unknown }) => Promise<unknown>
  findMany: (args: { model: string; [k: string]: unknown }) => Promise<unknown>
}

/**
 * Wrap a Better Auth adapter factory so the connection row's client
 * secret is encrypted on the way in and decrypted on the way out.
 *
 * Every other model passes through untouched, by design: this is not a
 * general field-encryption layer, it is a patch over one plugin's
 * storage of one secret, and widening it silently would make the
 * database's readability depend on a list nobody is reading.
 */
export function withEncryptedSsoSecret<F extends (...args: never[]) => unknown>(factory: F): F {
  return ((...args: never[]) => {
    const base = factory(...args) as AdapterLike

    const wrapped: AdapterLike = {
      ...base,

      async create(argsIn) {
        if (argsIn.model !== SSO_MODEL) return base.create(argsIn)
        const out = await base.create({ ...argsIn, data: encryptRow(argsIn.data) })
        return decryptRow(out)
      },

      async update(argsIn) {
        if (argsIn.model !== SSO_MODEL) return base.update(argsIn)
        const out = await base.update({ ...argsIn, update: encryptRow(argsIn.update) })
        return decryptRow(out)
      },

      async findOne(argsIn) {
        const out = await base.findOne(argsIn)
        return argsIn.model === SSO_MODEL ? decryptRow(out) : out
      },

      async findMany(argsIn) {
        const out = await base.findMany(argsIn)
        if (argsIn.model !== SSO_MODEL) return out
        return Array.isArray(out) ? out.map((row) => decryptRow(row)) : out
      },
    }

    return wrapped
  }) as unknown as F
}

/** Exported for tests: proves a stored row is unreadable without the
 * master key, and that a round trip returns the original. */
export const __testables = { encryptRow, decryptRow, SSO_MODEL }
