/**
 * relativizeSavedAppAddresses: save the app's address out of every saved test and
 * plan step written before tests named pages by path.
 *
 * Background
 * ──────────
 * A test used to carry the full address it was written on, such as
 * `page.goto('https://site/basic/login')`, and a plan step said "Navigate to
 * https://site/basic/login". New tests say `page.goto(appUrl('/login'))` and
 * "Navigate to /login", and the run supplies the address. This pass gives the
 * saved ones the same form, so they open the run's address too.
 *
 * What it rewrites, per variant, against that variant's saved address:
 *   - `TestScript.scriptCode`, with the same rewrite the generator and the
 *     healer run on what they save (`saveAppAddressesAsPaths`), handed in by
 *     the caller because `db/` does not import `application/`. A sign-in
 *     helper copied from the library is skipped: its source names no page of
 *     the app, and its stored fingerprint is taken from that source.
 *   - `TestCase.mcpSteps` and `cleanupSteps` (`stepsWithAppPaths`).
 * Addresses on other sites stay as written. A script's stored fingerprint
 * otherwise comes from its name, so rewriting its code or its steps does not
 * move it.
 *
 * Safety
 * ──────
 *   - Only rows that hold the variant's address are read: a query on the
 *     address's scheme and host narrows them, and the rewrite decides.
 *   - Before a row changes, its old value is copied to the rollback
 *     collection (`$setOnInsert`, keyed by row), so a crash part way leaves
 *     every changed row restorable. Nothing is copied when nothing changes.
 *   - Running it again changes nothing: a rewritten row no longer holds the
 *     full address.
 *   - Each app it changed has its download re-synced; a failed re-sync is
 *     logged and skipped.
 *
 * An older release cannot run a test that uses `appUrl`, or gives it a
 * regex, so this moves `OLDEST_COMPATIBLE_VERSION` forward.
 *
 *   - A script the rewrite throws on is left as it is, with no rollback copy,
 *     and counted: nothing about a saved script keeps the server from
 *     starting.
 *
 * NEVER logs script bodies, steps or addresses. Only counts.
 */
import mongoose from 'mongoose'

import { Application } from '@server/db/models/Application.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { Variant } from '@server/db/models/Variant.js'
import type { IMcpStep } from '@server/db/models/mcpStep.js'
import { stepsWithAppPaths } from '@server/domain/testCases/appAddress.js'
import { specFileFor } from '@server/domain/testScripts/scriptWriter.js'
import { syncApplicationToMain } from '@server/infrastructure/git/appRepo.js'

export const ROLLBACK_COLLECTION = 'relativizeappaddresses_rollback'
// Customer-visible in the app's download history, so plain and user-oriented.
const COMMIT_MESSAGE = "Open the app's pages from the address each run uses"

/** The rewrite for one saved script: its code, its spec path in a run
 * folder (for the import), and the variant's address. Returns the code to
 * save, the same text when nothing applies. */
export type SavedScriptRewrite = (code: string, file: string, address: string) => string

export interface RelativizeAppAddressesResult {
  variantsScanned: number
  scriptsRewritten: number
  /** Scripts the rewrite threw on, left as they are. */
  scriptsLeft: number
  casesRewritten: number
  appsResynced: number
  appsResyncErrored: number
  /** Set only when a rollback copy was written. */
  rollbackCollection: string | null
}

/** A query matching text that holds `address`'s scheme and host, any case,
 * as plain text or escaped in a regex. Only narrows the rows read; the
 * rewrite decides. */
function holdsOrigin(address: string): { $regex: string; $options: string } | undefined {
  try {
    const origin = new URL(address.trim()).origin
    if (origin === 'null') return undefined
    return { $regex: origin.replace(/[^A-Za-z0-9]/g, ch => `\\\\?\\${ch}`), $options: 'i' }
  } catch {
    return undefined
  }
}

function sameSteps(a: IMcpStep[] | undefined, b: IMcpStep[] | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

export async function relativizeSavedAppAddresses(
  rewriteScript: SavedScriptRewrite,
  log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => {},
): Promise<RelativizeAppAddressesResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[relativizeSavedAppAddresses] mongoose.connection.db is undefined')
  const rollback = db.collection(ROLLBACK_COLLECTION)

  const result: RelativizeAppAddressesResult = {
    variantsScanned: 0,
    scriptsRewritten: 0,
    scriptsLeft: 0,
    casesRewritten: 0,
    appsResynced: 0,
    appsResyncErrored: 0,
    rollbackCollection: null,
  }
  const affectedAppIds = new Set<string>()
  let wroteRollback = false

  const variants = await Variant.find({})
    .select('_id baseUrl applicationId')
    .lean<Array<{ _id: string; baseUrl?: string; applicationId: string }>>()

  for (const variant of variants) {
    const address = variant.baseUrl?.trim()
    const origin = address ? holdsOrigin(address) : undefined
    if (!address || !origin) continue
    result.variantsScanned++
    const variantId = String(variant._id)

    // ── Saved scripts ──
    const scripts = await TestScript.find({ variantId, scriptCode: origin })
      .select('_id testCaseId scriptCode name')
      .lean<Array<{ _id: string; testCaseId: string; scriptCode: string; name: string }>>()
    if (scripts.length > 0) {
      const owners = await TestCase.find({ _id: { $in: [...new Set(scripts.map(s => s.testCaseId))] } })
        .select('_id name file sourceLibraryId')
        .lean<Array<{ _id: string; name: string; file?: string; sourceLibraryId?: string }>>()
      const ownerById = new Map(owners.map(o => [String(o._id), o]))
      for (const script of scripts) {
        const owner = ownerById.get(String(script.testCaseId))
        if (owner?.sourceLibraryId) continue
        const file = specFileFor(owner?.name ?? script.name, owner?.file)
        let code: string
        try {
          code = rewriteScript(script.scriptCode, file, address)
        } catch {
          result.scriptsLeft++
          continue
        }
        if (code === script.scriptCode) continue
        await rollback.updateOne(
          { _id: `script:${script._id}` as never },
          { $setOnInsert: { kind: 'script', scriptId: script._id, oldScriptCode: script.scriptCode, snapshotAt: new Date() } },
          { upsert: true },
        )
        wroteRollback = true
        await TestScript.updateOne({ _id: script._id }, { $set: { scriptCode: code } })
        result.scriptsRewritten++
        affectedAppIds.add(variant.applicationId)
      }
    }

    // ── Plan steps ──
    const cases = await TestCase.find({
      variantId,
      $or: [
        { 'mcpSteps.perform': origin },
        { 'mcpSteps.expect.text': origin },
        { 'mcpSteps.expect.pattern': origin },
        { 'cleanupSteps.perform': origin },
        { 'cleanupSteps.expect.text': origin },
        { 'cleanupSteps.expect.pattern': origin },
      ],
    })
      .select('_id applicationId mcpSteps cleanupSteps')
      .lean<Array<{ _id: string; applicationId: string; mcpSteps?: IMcpStep[]; cleanupSteps?: IMcpStep[] }>>()
    for (const tc of cases) {
      const mcpSteps = tc.mcpSteps ? stepsWithAppPaths(tc.mcpSteps, [address]) : tc.mcpSteps
      const cleanupSteps = tc.cleanupSteps ? stepsWithAppPaths(tc.cleanupSteps, [address]) : tc.cleanupSteps
      if (sameSteps(mcpSteps, tc.mcpSteps) && sameSteps(cleanupSteps, tc.cleanupSteps)) continue
      await rollback.updateOne(
        { _id: `case:${tc._id}` as never },
        {
          $setOnInsert: {
            kind: 'case',
            testCaseId: tc._id,
            oldMcpSteps: tc.mcpSteps ?? null,
            oldCleanupSteps: tc.cleanupSteps ?? null,
            snapshotAt: new Date(),
          },
        },
        { upsert: true },
      )
      wroteRollback = true
      await TestCase.updateOne(
        { _id: tc._id },
        { $set: { mcpSteps, ...(cleanupSteps ? { cleanupSteps } : {}) } },
      )
      result.casesRewritten++
      affectedAppIds.add(tc.applicationId)
    }
  }

  if (wroteRollback) {
    result.rollbackCollection = ROLLBACK_COLLECTION
    log('info', `rollback copies written to ${ROLLBACK_COLLECTION}`)
  }

  const apps = affectedAppIds.size === 0
    ? []
    : await Application.find({ _id: { $in: [...affectedAppIds] } })
      .select('_id name workspaceId')
      .lean<Array<{ _id: string; name: string; workspaceId: string }>>()
  for (const app of apps) {
    try {
      const r = await syncApplicationToMain(app, COMMIT_MESSAGE, 'system')
      if (r.committed) result.appsResynced++
    } catch (err) {
      result.appsResyncErrored++
      log('warn', `[${app.name}] download re-sync failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  log(
    'info',
    `scanned ${result.variantsScanned} variant(s): rewrote ${result.scriptsRewritten} script(s) and ` +
      `${result.casesRewritten} test case(s), re-synced ${result.appsResynced} app(s)` +
      (result.scriptsLeft > 0 ? `; left ${result.scriptsLeft} script(s) it couldn't rewrite` : ''),
  )
  return result
}
