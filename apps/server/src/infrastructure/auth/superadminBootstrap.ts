/**
 * Superadmin bootstrap — the original env bootstrap plus the move to a
 * database grant collection (a review tightened the seed semantics).
 *
 * **Env is bootstrap-only.** Before grants moved into the database, the
 * env `INITIAL_SUPERADMINS` allowlist was the standing source of truth:
 * every boot re-read it and re-promoted the matched users. Now the
 * grant collection (`superadminGrants`) is the
 * source of truth; the env is consulted ONLY while the grant collection
 * is empty: at boot, and after each account is created. After the first boot has seeded the
 * collection, the env is ignored forever — a new email added to
 * INITIAL_SUPERADMINS has no effect; grants are managed via the admin
 * UI instead. The idempotency check is collection-emptiness, NOT
 * per-email existence, because re-running the bootstrap after a
 * deliberate revoke would otherwise resurrect the revoked grant.
 *
 * **One pass, one gate.** The Copilot review on the original Slice 1
 * PR caught a subtle bug: pre-Copilot-review shape ran a SEPARATE
 * legacy `runSuperadminBootstrap` pass (env → `users.isSuperadmin`
 * flag) UNCONDITIONALLY before the grant seed. That meant an env
 * email added after the first boot would still set the User flag —
 * which `listSuperadminUserIds` reads — granting Better Auth admin /
 * impersonation access without a grant row or audit trail. The
 * current shape collapses both into `runSuperadminGrantSeed`, gated
 * on collection emptiness as a single atomic decision.
 *
 * Surface:
 *   - `ensureSuperadminIndexes` — creates the partial indexes on
 *     `users.isSuperadmin` and `users.isInternalSupport` so the
 *     allowlist lookup is cheap.
 *   - `runSuperadminGrantSeed` — first-boot-only seed for the
 *     `superadminGrants` collection. Upgrades pre-existing
 *     `users.isSuperadmin: true` rows from a pre-grant deployment
 *     into grants, and promotes + grants env-listed emails. See
 *     the function docstring for the strict failure semantics.
 *     When the env names nobody and nothing else was granted, the
 *     install's earliest account becomes the first global admin. The
 *     same pass runs after every account is created (wired through
 *     `createBetterAuth({ afterUserCreated })`), so the first person to
 *     sign up on a fresh install is an admin straight away.
 *   - `reconcileSuperadminFlags` — marks every account that holds a
 *     grant, repairing a pass that stopped between the grant and the
 *     account flag.
 *   - `listSuperadminUserIds` — reads all current superadmin user
 *     ids, fed into `createBetterAuth({ superadminUserIds: [...] })`
 *     so the admin plugin's `adminUserIds` allowlist matches reality.
 *     Reads from the `users.isSuperadmin` flag — which is kept in
 *     sync with the grant collection by the seed pass (first boot)
 *     and by the projection helpers in
 *     `application/access/superadminGrantUserSync.ts` (every
 *     subsequent admin-UI grant or revoke).
 *
 * Lives in `infrastructure/auth/` alongside `betterAuth.ts` rather
 * than as its own module — the concern is a tight extension of the
 * auth seam, and per CLAUDE.md ("new modules are rare; extending
 * existing ones is the default") this stays inside the existing
 * boundary. Splitting from `betterAuth.ts` keeps that file focused
 * on the Better Auth instance composition; bundling here would push
 * it past 600 lines with a separate concern (user-doc reconciliation
 * vs auth instance setup).
 *
 * The User collection itself is owned by Better Auth's MongoDB
 * adapter — there's no Mongoose User model in this codebase. All
 * reads/writes go through the raw `mongoose.connection.db
 * .collection('users')` handle the same way the welcome-email backfill
 * (`db/migrations/backfillWelcomeEmailSentAt.ts`) and the
 * `bootstrapOrgFromExisting` script already do.
 */
import mongoose from 'mongoose'
import {
  countAllGrants,
  createGrant,
  FIRST_ACCOUNT_GRANT_ID,
  FIRST_ACCOUNT_GRANTOR,
  listAllGrants,
  SuperadminGrantAlreadyExistsError,
  SYSTEM_BOOTSTRAP_GRANTOR,
} from '@server/domain/superadminGrants/index.js'

/** Parse the env var into normalized email entries. Comma-separated,
 * trimmed, lowercased, empty entries dropped, de-duplicated.
 * Exported for the unit tests; internal callers go through
 * `runSuperadminGrantSeed` and don't see the env directly. */
export function parseInitialSuperadminsEnv(raw: string | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase()
    if (normalized) seen.add(normalized)
  }
  return [...seen]
}

/** Create partial indexes on `users.isSuperadmin` and
 * `users.isInternalSupport` — ONLY documents matching `{ <field>: true }`
 * appear in the index, so the privilege-lookup index stays tight
 * (handful of rows, not the whole users collection).
 *
 * Why partial, not sparse: sparse indexes only skip rows where the
 * field is MISSING. Since `betterAuth.ts` gives both fields
 * `defaultValue: false`, every newly created user has the field set
 * (to `false`), and a sparse index would grow with the whole users
 * collection. Partial-filter is the right primitive for the
 * "small allowlist among many users" shape we actually have.
 *
 * Idempotent — `createIndex` on an existing index is a no-op as long
 * as name + key + options match. Index name carries `_partial` so
 * an old `_sparse` index (from before this fix) lingers harmlessly
 * if not manually dropped; both can coexist, the sparse one is just
 * dead weight. Operators can drop the old one out-of-band:
 *   db.users.dropIndex('isSuperadmin_sparse')
 *   db.users.dropIndex('isInternalSupport_sparse')
 */
export async function ensureSuperadminIndexes(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<void> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[superadminBootstrap] mongoose.connection.db is undefined')
  const users = db.collection('users')
  await users.createIndex(
    { isSuperadmin: 1 },
    {
      name: 'isSuperadmin_partial',
      partialFilterExpression: { isSuperadmin: true },
    },
  )
  await users.createIndex(
    { isInternalSupport: 1 },
    {
      name: 'isInternalSupport_partial',
      partialFilterExpression: { isInternalSupport: true },
    },
  )
  log('info', 'Ensured partial indexes on users.isSuperadmin + users.isInternalSupport (only truthy rows)')
}

export interface SuperadminGrantSeedResult {
  /** Whether the seed pass actually wrote any rows. `true` only on a
   * truly first boot (grant collection was empty) when at least one
   * user qualified for a grant — either pre-existing `users.isSuperadmin:
   * true` rows being migrated forward, or env-listed users being
   * promoted+seeded in the same pass. Every subsequent boot reports
   * `false`. */
  seeded: boolean
  /** Number of grants created by this invocation. 0 when `seeded` is
   * false. */
  grantsCreated: number
  /** Number of users flipped from `isSuperadmin: false/missing` to
   * `true` as part of the env-listed seed step. Zero when env is empty
   * or when every env-listed user was already flagged from a previous
   * (pre-grant) deployment. */
  envPromoted: number
  /** Emails from `INITIAL_SUPERADMINS` that did not resolve to any
   * User row. Logged as a warning; the user can sign up later and a
   * fresh deployment can pick them up via the env again. */
  envMissing: string[]
  /** Email (or id) of the earliest account, when this pass made it the
   * first global admin. `null` when the env named someone, when another
   * step already granted, or when another server won the race. */
  firstAccount: string | null
  /** Reason a seed pass was skipped, when applicable. `null` when the
   * pass ran. */
  skippedReason: 'grants_collection_not_empty' | null
}

/** Combined first-boot seed for the `superadminGrants` collection.
 * Replaces the previous two-pass shape (legacy
 * `runSuperadminBootstrap` + separate `runSuperadminGrantSeed`) with
 * one collection-emptiness-gated pass that:
 *
 *   1. SHORT-CIRCUITS if the grants collection has any row in it.
 *      Once at least one grant exists, the env is ignored forever —
 *      this prevents (a) a deliberately revoked grant from being
 *      resurrected by env re-read on the next boot, AND (b) an
 *      operator adding a new email to `INITIAL_SUPERADMINS` from
 *      promoting that user to `users.isSuperadmin: true` without a
 *      grant row + audit trail (the bug a review first found).
 *
 *   2. UPGRADES pre-grant deployments. Walks `users.isSuperadmin:
 *      true` rows the legacy bootstrap previously created and
 *      converts each to a grant attributed to `system:bootstrap`.
 *      This runs even when the env is empty (the operator may have
 *      already cleared it after the old promotion) — without
 *      it, an upgrade with empty env would lock everyone out.
 *
 *   3. PROMOTES + SEEDS env-listed emails. For each entry in
 *      `INITIAL_SUPERADMINS`, resolves the email → User row, flips
 *      `users.isSuperadmin: true` (the projection Better Auth's
 *      admin plugin reads), AND creates a grant row. Missing emails
 *      are reported in `envMissing` but don't fail the pass.
 *
 * Every grant created in steps 2 + 3 is attributed to
 * `SYSTEM_BOOTSTRAP_GRANTOR` (the literal string `'system:bootstrap'`).
 *
 * Failure handling: insert errors other than duplicate-key (code
 * 11000) are RE-THROWN to fail the boot loudly. A swallow-everything
 * approach (the pre-Copilot-review shape) could leave the collection
 * partially seeded — subsequent boots see non-empty and skip the env
 * forever, locking out the unseeded admin. Duplicate-key races
 * (extraordinarily unlikely in this single-process boot context but
 * tolerated for defense-in-depth) ARE swallowed.
 *
 * NOT wrapped in `auditedAction` — there is no acting user (this is
 * the boot process). Future revocations and grants ARE audited
 * normally via the admin route.
 */
export async function runSuperadminGrantSeed(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<SuperadminGrantSeedResult> {
  const existing = await countAllGrants()
  if (existing > 0) {
    log(
      'info',
      `Grants collection already has ${existing} row(s) — env (INITIAL_SUPERADMINS) ignored. Manage grants via the admin UI.`,
    )
    return {
      seeded: false,
      grantsCreated: 0,
      envPromoted: 0,
      envMissing: [],
      firstAccount: null,
      skippedReason: 'grants_collection_not_empty',
    }
  }

  const db = mongoose.connection.db
  if (!db) throw new Error('[superadminBootstrap] mongoose.connection.db is undefined')
  const users = db.collection('users')
  const seedTimestamp = new Date()
  let grantsCreated = 0

  // ── Step 2: upgrade pre-existing users.isSuperadmin: true rows ─────
  //
  // These rows are the legacy bootstrap's output from a pre-grant
  // deployment. The operator may have wiped INITIAL_SUPERADMINS by
  // now (the var was the only way to bootstrap before grants; some
  // operators removed it after the initial promote ran). We convert
  // EVERY flagged User row to a grant so the upgrade path is
  // automatic — without this an upgrade-with-empty-env would lock
  // every existing admin out.
  const preExistingFlagged = await users
    .find({ isSuperadmin: true } as never, { projection: { _id: 1, email: 1 } })
    .toArray()
  for (const row of preExistingFlagged) {
    const userId = String((row as { _id: unknown })._id)
    const email = (row as { email?: string }).email
    await seedOneGrant({ userId, email, seedTimestamp, source: 'pre-existing User flag', log })
    grantsCreated++
  }

  // ── Step 3: promote + seed env-listed emails ─────────────────────
  //
  // We do NOT delegate to `runSuperadminBootstrap` (the legacy
  // helper) because Step 2 has already converted every existing
  // flagged user; running the legacy pass first would (a) flip flags
  // we then need to re-read, and (b) leave a window where step 2's
  // emptiness check could have seen a User row created by a
  // concurrent process. Doing both flag-flip and grant-create inline
  // keeps the work transactional-per-user.
  const emails = parseInitialSuperadminsEnv(process.env.INITIAL_SUPERADMINS)
  let envPromoted = 0
  const envMissing: string[] = []
  for (const email of emails) {
    const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const filter = { email: { $regex: `^${escaped}$`, $options: 'i' } }
    const found = (await users.findOne(filter as never, {
      projection: { _id: 1, email: 1, isSuperadmin: 1 },
    })) as { _id: unknown; email?: string; isSuperadmin?: boolean } | null
    if (!found) {
      envMissing.push(email)
      log('warn', `INITIAL_SUPERADMINS entry '${email}' has no matching user — they become a global admin when they sign up, if nobody is one by then`)
      continue
    }
    const userId = String(found._id)
    if (found.isSuperadmin !== true) {
      // Flip the User flag so Better Auth's admin plugin allowlist +
      // session-flag readers stay in sync. Idempotent — the
      // already-flagged branch (handled in Step 2) skips this.
      await users.updateOne(
        { _id: found._id } as never,
        { $set: { isSuperadmin: true } },
      )
      envPromoted++
      log('info', `Promoted user '${found.email ?? email}' to superadmin (INITIAL_SUPERADMINS)`)
      await seedOneGrant({ userId, email: found.email ?? email, seedTimestamp, source: 'INITIAL_SUPERADMINS env', log })
      grantsCreated++
    }
    // else: already flagged → Step 2 already created the grant; skip.
  }

  // ── Step 4: the earliest account, when nobody is named ───────────
  //
  // An install whose setup named no owner would otherwise have no way
  // into the admin screens. A set env replaces this rule entirely, so
  // an operator who named the owner can't have someone else win it.
  let firstAccount: string | null = null
  if (emails.length === 0 && grantsCreated === 0) {
    firstAccount = await grantEarliestAccount(users, seedTimestamp, log)
    if (firstAccount) grantsCreated++
  }

  return {
    seeded: grantsCreated > 0,
    grantsCreated,
    envPromoted,
    envMissing,
    firstAccount,
    skippedReason: null,
  }
}

/** Make the install's earliest account its first global admin.
 *
 * Order matters for recovery: the grant is written first, because it is
 * what the admin routes check and it records who granted it and when.
 * The account flag (what the app reads to show the Admin menu) follows,
 * and `reconcileSuperadminFlags` repairs it on the next start if this
 * stops in between. The audit row comes last and never fails the pass.
 *
 * The grant's fixed `_id` is the single-winner rule. A second writer,
 * whether a second server or a sign-up a moment later, is refused by the
 * database and returns without touching anything. */
async function grantEarliestAccount(
  users: ReturnType<NonNullable<typeof mongoose.connection.db>['collection']>,
  seedTimestamp: Date,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<string | null> {
  const earliest = (await users.findOne({} as never, {
    sort: { createdAt: 1, _id: 1 },
    projection: { _id: 1, email: 1 },
  })) as { _id: unknown; email?: string } | null
  if (!earliest) return null
  const userId = String(earliest._id)
  const label = earliest.email ?? userId
  try {
    await createGrant({
      _id: FIRST_ACCOUNT_GRANT_ID,
      userId,
      grantedBy: FIRST_ACCOUNT_GRANTOR,
      grantedAt: seedTimestamp,
    })
  } catch (err) {
    if (err instanceof SuperadminGrantAlreadyExistsError || isDuplicateKeyError(err)) {
      log('info', `First global admin already granted elsewhere — '${label}' not granted`)
      return null
    }
    throw err
  }
  await users.updateOne({ _id: earliest._id } as never, { $set: { isSuperadmin: true } })
  log('info', `Made the earliest account '${label}' the first global admin (no INITIAL_SUPERADMINS set)`)
  try {
    // Imported here so a failure to load the audit module is caught with
    // the write, and so the boot-time seed tests need no audit mock.
    const { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } = await import(
      '@server/infrastructure/audit/index.js'
    )
    await auditRepo.record({
      action: AUDIT_ACTIONS.superadmin.grant_created,
      actorUserId: FIRST_ACCOUNT_GRANTOR,
      targetType: AUDIT_TARGET_TYPES.user,
      targetId: userId,
      meta: { granteeEmail: earliest.email ?? null, reason: 'first-account' },
      result: 'success',
    })
  } catch (err) {
    log('warn', `Could not write the audit row for the first global admin '${label}': ${err instanceof Error ? err.message : String(err)}`)
  }
  return label
}

/** Mark every account that holds a grant. The grant is the authority,
 * but the app reads the account flag to show the Admin menu, so a pass
 * that wrote a grant and then stopped would leave an admin who can't
 * see their own screens. Idempotent; returns how many accounts changed.
 *
 * Account ids are stored as an ObjectId when they look like one and as a
 * string otherwise, so each grant's `userId` is matched both ways. */
export async function reconcileSuperadminFlags(): Promise<number> {
  const grants = await listAllGrants()
  if (grants.length === 0) return 0
  const db = mongoose.connection.db
  if (!db) throw new Error('[superadminBootstrap] mongoose.connection.db is undefined')
  const ids: unknown[] = []
  for (const g of grants) {
    ids.push(g.userId)
    if (mongoose.Types.ObjectId.isValid(g.userId) && /^[0-9a-f]{24}$/i.test(g.userId)) {
      ids.push(new mongoose.Types.ObjectId(g.userId))
    }
  }
  const result = await db.collection('users').updateMany(
    { _id: { $in: ids }, isSuperadmin: { $ne: true } } as never,
    { $set: { isSuperadmin: true } },
  )
  return result.modifiedCount
}

/** Insert one bootstrap grant row. Duplicate-key (11000) races are
 * tolerated (defense in depth — the boot pass is single-process so
 * this branch should never fire in practice); every other error is
 * re-thrown to fail the boot loudly. Without that strict rule, a
 * transient Mongo error mid-seed would leave the collection
 * partially populated and the env permanently demoted on the next
 * boot. */
async function seedOneGrant(params: {
  userId: string
  email?: string
  seedTimestamp: Date
  source: string
  log: (level: 'info' | 'warn', msg: string) => void
}): Promise<void> {
  try {
    await createGrant({
      userId: params.userId,
      grantedBy: SYSTEM_BOOTSTRAP_GRANTOR,
      grantedAt: params.seedTimestamp,
    })
    params.log(
      'info',
      `Seeded superadmin grant for user '${params.email ?? params.userId}' (source: ${params.source})`,
    )
  } catch (err) {
    // `createGrant` turns a duplicate key into its own error, so the raw
    // code check alone never matched and a race failed the boot.
    if (err instanceof SuperadminGrantAlreadyExistsError || isDuplicateKeyError(err)) {
      // Idempotent path — a concurrent boot already created this
      // grant. The collection-emptiness gate above means this is
      // extraordinarily unlikely; tolerate it for defense in depth
      // rather than failing the boot over a race we can't reasonably
      // reach.
      params.log(
        'info',
        `Grant for '${params.email ?? params.userId}' already exists (concurrent boot?) — idempotent skip`,
      )
      return
    }
    // Other errors fail the boot — the alternative is a permanently
    // partial seed (the collection is now non-empty so the next
    // boot's emptiness gate locks out the unseeded admins forever).
    throw err
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000
}

/** Read all current superadmin user ids — the input to Better Auth's
 * admin plugin `adminUserIds` allowlist. Called once at boot AFTER
 * `runSuperadminBootstrap` so freshly promoted users land in the same
 * list. Returns string ids (the User `_id` field — may be an ObjectId
 * or a string in storage; both are stringified for the allowlist).
 *
 * Empty list is allowed — the plugin just refuses every impersonation
 * attempt, which is the correct behavior when no superadmins exist.
 */
export async function listSuperadminUserIds(): Promise<string[]> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[superadminBootstrap] mongoose.connection.db is undefined')
  const users = db.collection('users')
  const rows = await users
    .find({ isSuperadmin: true } as never, { projection: { _id: 1 } })
    .toArray()
  return rows.map((r) => String((r as { _id: unknown })._id))
}
