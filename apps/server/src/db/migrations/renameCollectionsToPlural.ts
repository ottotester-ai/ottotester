/**
 * Standardize on plural collection names — boot migration.
 *
 * Better Auth's defaults are singular (`user`, `session`, `account`,
 * `verification`, `organization`, `member`, `invitation`); the rest of
 * this app's collections are plural (Mongoose's auto-pluralization).
 * After this migration runs once, every collection in the DB follows
 * the same plural-Mongo-idiom convention. Better Auth's config now
 * writes new docs to the plural names directly (see `betterAuth.ts`
 * `user/session/account/verification.modelName` + the org plugin's
 * `schema` block); this script is what gets the existing data over.
 *
 * Also fixes the `testdatas` → `testdata` typo (Mongoose appended `s`
 * to a mass noun). The TestData model now sets `collection: 'testdata'`
 * explicitly.
 *
 * Idempotent semantics for each rename pair (oldName → newName):
 *   - neither exists                          → no-op
 *   - only old exists                         → rename old → new
 *   - only new exists                         → no-op (already migrated)
 *   - both exist, old empty                   → drop old (already migrated)
 *   - both exist, new empty                   → drop new (Mongoose lazy
 *                                                created an empty placeholder
 *                                                on a prior boot — common
 *                                                when this migration was
 *                                                added after a model rename),
 *                                                then rename old → new
 *   - both exist with data on both sides      → log a warning and skip;
 *                                                manual intervention
 *                                                required — the system
 *                                                shouldn't silently merge
 *                                                two populated collections
 *
 * Runs before any route serves traffic so reads/writes always hit the
 * canonical names.
 */
import mongoose from 'mongoose'

interface RenameResult {
  pair: string
  action: 'renamed' | 'already-migrated' | 'dropped-empty-source' | 'noop' | 'skipped-conflict'
}

const RENAME_PAIRS: Array<[string, string]> = [
  // Better Auth core
  ['user', 'users'],
  ['session', 'sessions'],
  ['account', 'accounts'],
  ['verification', 'verifications'],
  // Better Auth organization plugin
  ['organization', 'organizations'],
  ['member', 'members'],
  ['invitation', 'invitations'],
  // Mongoose pluralization typo fix
  ['testdatas', 'testdata'],
]

async function renameOne(
  oldName: string,
  newName: string,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<RenameResult['action']> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[renameCollections] mongoose.connection.db is undefined')

  const oldExists = (await db.listCollections({ name: oldName }).toArray()).length > 0
  const newExists = (await db.listCollections({ name: newName }).toArray()).length > 0

  if (!oldExists && !newExists) return 'noop'
  if (!oldExists && newExists) return 'already-migrated'

  if (oldExists && newExists) {
    const oldCount = await db.collection(oldName).countDocuments()
    const newCount = await db.collection(newName).countDocuments()
    if (oldCount === 0) {
      await db.collection(oldName).drop()
      log('info', `Dropped empty legacy collection '${oldName}' (target '${newName}' already exists).`)
      return 'dropped-empty-source'
    }
    if (newCount === 0) {
      // Mongoose's auto-collection-create produced an empty target
      // on a prior boot (e.g. the model's `collection: 'newName'`
      // was set but the rename migration hadn't shipped yet). The
      // legacy collection still owns the data — drop the empty
      // placeholder and proceed with the rename.
      await db.collection(newName).drop()
      await db.collection(oldName).rename(newName)
      log('info', `Dropped empty placeholder '${newName}', then renamed '${oldName}' → '${newName}'.`)
      return 'renamed'
    }
    log(
      'warn',
      `Skipping '${oldName}' → '${newName}': both exist with data (${oldCount} + ${newCount} doc(s)). ` +
        `Manual intervention required — neither collection is the trustworthy source of truth.`,
    )
    return 'skipped-conflict'
  }

  // oldExists && !newExists — straight rename.
  await db.collection(oldName).rename(newName)
  log('info', `Renamed '${oldName}' → '${newName}'.`)
  return 'renamed'
}

export async function renameCollectionsToPlural(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<RenameResult[]> {
  const results: RenameResult[] = []
  for (const [oldName, newName] of RENAME_PAIRS) {
    const action = await renameOne(oldName, newName, log)
    results.push({ pair: `${oldName} → ${newName}`, action })
  }
  return results
}
