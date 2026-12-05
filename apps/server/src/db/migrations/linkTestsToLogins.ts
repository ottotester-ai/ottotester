/**
 * Give every saved login its fixed key, and link every test and setup step
 * to its saved login by id.
 *
 * Context
 * ───────
 * Tests and sign-in steps used to find their saved login by its role name,
 * so renaming a role cut them loose. A login now carries a fixed `key`, its
 * role name as first saved, and the saved-session file and `AUTH_` setting
 * names come from it. Tests, sign-in steps and state setup steps carry the
 * login's `id` as `loginId`. ADR 0040 records the decision.
 *
 * Strategy
 * ────────
 * 1. A login with a role and no key takes its current role name as its key.
 *    That is the name every existing script was generated from, so each
 *    one keeps working with no rewrite. Two existing logins whose names give
 *    the same setting names ("Admin!" and "Admin?") already shared those
 *    settings, and a number added to one would change which account its
 *    old scripts get. So both keep their names, as today, and a warning
 *    names them so an admin can separate them. Only a new login, on a save,
 *    gets a number.
 * 2. A test case with a role and no `loginId` gets the id of the login its
 *    role matches by key, ignoring case. Its role is left exactly as it is:
 *    scripts were generated from it. A row matching only a login's current
 *    name, after a rename, is left for the next save of the logins, which
 *    links it and changes its role to the key.
 *
 * Idempotency
 * ───────────
 * Both steps only fill a missing value, so a second pass finds nothing to
 * do and writes nothing, and a pass stopped partway finishes the rest next
 * start. No rollback copy is written: nothing is removed or rewritten, and
 * the previous version ignores both new fields.
 */
import mongoose from 'mongoose'
import { loginKeyFor, loginSettingStem as settingStem, normalizeRole } from '@server/db/normalizeRole.js'

interface LinkResult {
  /** Logins given a key. */
  loginsKeyed: number
  /** Test cases given a `loginId`. */
  testCasesLinked: number
}

interface StoredLogin {
  id?: string
  role?: string
  key?: string
}

export async function linkTestsToLogins(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<LinkResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[linkTestsToLogins] mongoose.connection.db is undefined')
  const testData = db.collection('testdata')
  const testCases = db.collection('testcases')
  let loginsKeyed = 0
  let testCasesLinked = 0

  for await (const doc of testData.find({}, { projection: { credentials: 1 } })) {
    const logins = (doc.credentials ?? []) as StoredLogin[]

    // Step 1: keys for logins that have none, by today's names.
    let changed = false
    for (const login of logins) {
      if (login.key?.trim() || !login.role?.trim()) continue
      login.key = login.role.trim()
      changed = true
      loginsKeyed++
    }
    const byStem = new Map<string, string[]>()
    for (const login of logins) {
      if (!login.key?.trim()) continue
      const stem = settingStem(login.key.trim())
      byStem.set(stem, [...(byStem.get(stem) ?? []), login.key.trim()])
    }
    for (const names of byStem.values()) {
      if (names.length > 1) {
        log('warn', `variant ${String(doc._id)}: saved logins ${names.map(n => `"${n}"`).join(' and ')} share their sign-in settings, so their tests may sign in with either account. To fix it, delete one, add it again under a role name with different letters, and change its tests to that role.`)
      }
    }
    if (changed) await testData.updateOne({ _id: doc._id }, { $set: { credentials: logins } })

    // Step 2: link this variant's role-tagged test cases that have no login.
    const unlinked = testCases.find(
      { variantId: doc._id, role: { $nin: [null, ''] }, loginId: { $exists: false } },
      { projection: { role: 1 } },
    )
    // By key only: this update rewrites no role, and a row matched only by
    // a login's current name would need its role changed to the key to
    // find its settings. Saving the logins links those, by the same rule as
    // creating a test.
    for await (const tc of unlinked) {
      const wanted = normalizeRole(tc.role as string)
      const login = logins.find(c => normalizeRole(loginKeyFor(c)) === wanted)
      if (!login?.id) continue
      await testCases.updateOne({ _id: tc._id, loginId: { $exists: false } }, { $set: { loginId: login.id } })
      testCasesLinked++
    }
  }

  if (loginsKeyed > 0) log('info', `gave ${loginsKeyed} saved login(s) a fixed key from their current role name`)
  if (testCasesLinked > 0) log('info', `linked ${testCasesLinked} test(s) and setup step(s) to their saved login`)
  return { loginsKeyed, testCasesLinked }
}
