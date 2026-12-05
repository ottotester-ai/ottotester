/**
 * Register the account service as this install's one OAuth client, at
 * boot.
 *
 * **Why a seed and not the registration endpoint.** The plugin's own
 * create-client endpoint refuses every caller (our `clientPrivileges`
 * returns false) and needs a signed-in session, neither of which a boot
 * step has. That refusal is the point: no one registers a client at
 * runtime on a published install. The one client we DO want is written
 * here instead, straight through the adapter, which is the same path
 * `getClient()` reads back, so the two cannot disagree about the
 * collection name.
 *
 * **Idempotent.** Runs every boot. Creates the row the first time and
 * reconciles it after, so a changed secret, redirect or id in settings
 * takes effect on the next restart without a migration. Dormant when
 * this install hands nobody over: no config, no row, nothing written.
 *
 * **The secret is stored the way the plugin stores it.** With the JWT
 * plugin on (our case) the plugin keeps client secrets "hashed", which
 * it defines as base64url(SHA-256(secret)) with no padding. We write the
 * same, so the value the account service sends at the token endpoint
 * hashes to what is stored here. Node's `digest('base64url')` is that
 * exact encoding, unpadded. The introspect test proves the match rather
 * than trusting this comment: a wrong hash makes client auth 401.
 *
 * Layer note: infrastructure. It writes one auth row through the auth
 * adapter and holds no policy of its own.
 */
import { createHash } from 'node:crypto'

import { accountServiceOAuthClient } from './accountServiceOAuth.js'

/** The plugin's model name for a client; the adapter maps it to the
 * collection, wherever that is. */
const CLIENT_MODEL = 'oauthClient'

/**
 * A fixed owner tag written on the client we seed, in the schema's own
 * `referenceId` field. It lets a later boot find the client we wrote
 * before, by something other than its id, so that changing the id in
 * settings can retire the old row rather than leave it accepted. Not the
 * id and not the name, both of which can change; a stable marker only we
 * write.
 */
const SEEDED_BY = 'account-service-oauth'

/**
 * Better Auth's default "hashed" client-secret storage: base64url of the
 * SHA-256 digest, no padding. Kept as a small local function rather than
 * reaching for the plugin's internal hasher, which is not exported; the
 * algorithm is standard and a change to it upstream would break every
 * client at once, not drift silently.
 */
function hashClientSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url')
}

/** The minimal fields the auth flow reads off a confidential,
 * consent-skipping client. */
function clientRow(clientId: string, hashedSecret: string, redirectUri: string) {
  return {
    clientId,
    clientSecret: hashedSecret,
    redirectUris: [redirectUri],
    // Us, not a third party, so no consent screen.
    skipConsent: true,
    disabled: false,
    // A confidential client that authenticates with its secret at the
    // token endpoint, and the one flow we allow: authorization code.
    tokenEndpointAuthMethod: 'client_secret_basic',
    grantTypes: ['authorization_code'],
    responseTypes: ['code'],
    name: 'Account service',
    referenceId: SEEDED_BY,
  }
}

type WhereClause = { field: string; value: unknown }
interface Adapter {
  findOne: (args: { model: string; where: WhereClause[] }) => Promise<unknown>
  findMany: (args: { model: string; where: WhereClause[] }) => Promise<Array<{ clientId?: string }>>
  create: (args: { model: string; data: Record<string, unknown> }) => Promise<unknown>
  update: (args: {
    model: string
    where: WhereClause[]
    update: Record<string, unknown>
  }) => Promise<unknown>
  updateMany?: (args: {
    model: string
    where: WhereClause[]
    update: Record<string, unknown>
  }) => Promise<unknown>
}

/**
 * Seed or reconcile the account-service client. Pass the built auth
 * instance; the adapter is read from its context. Does nothing on an
 * install with no account-service OAuth config.
 */
export async function seedAccountServiceOAuthClient(auth: {
  $context: Promise<{ adapter: unknown }>
}): Promise<void> {
  const client = accountServiceOAuthClient()
  if (!client) return

  // The auth context's adapter type is Better Auth's own and broader
  // than the three methods used here; narrowed at the boundary.
  const adapter = (await auth.$context).adapter as Adapter
  const where: WhereClause[] = [{ field: 'clientId', value: client.clientId }]
  const existing = await adapter.findOne({ model: CLIENT_MODEL, where })
  const row = clientRow(
    client.clientId,
    hashClientSecret(client.clientSecret),
    client.redirectUri,
  )
  const now = new Date()

  if (existing) {
    await adapter.update({
      model: CLIENT_MODEL,
      where,
      update: { ...row, updatedAt: now },
    })
  } else {
    await adapter.create({
      model: CLIENT_MODEL,
      data: { ...row, createdAt: now, updatedAt: now },
    })
  }

  // Retire any client we seeded under a previous id. Changing
  // ACCOUNT_SERVICE_OAUTH_CLIENT_ID would otherwise leave the old row
  // accepted with its old secret, so a rotation would add a client
  // rather than replace one. We only ever want one, so every row we
  // tagged whose id is not the current one is disabled. Found by the
  // owner tag, not the id or name, so it survives an id change.
  const seeded = await adapter.findMany({
    model: CLIENT_MODEL,
    where: [{ field: 'referenceId', value: SEEDED_BY }],
  })
  const stale = seeded.filter((c) => c.clientId && c.clientId !== client.clientId)
  for (const c of stale) {
    await adapter.update({
      model: CLIENT_MODEL,
      where: [{ field: 'clientId', value: c.clientId }],
      update: { disabled: true, updatedAt: now },
    })
  }
}
