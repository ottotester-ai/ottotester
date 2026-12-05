/**
 * Drop `scan.discoveredPages` from every variant.
 *
 * ## Why the field is gone
 *
 * It fed one thing: the "Areas to test" chips under the Agent Prompt box in
 * the test-authoring dialog. The data behind those chips came from a regex
 * over every `<a>` on the landing page, taking the anchor text as a page
 * name. On a content-heavy site that yields link prose — "Use the new
 * simpler search", "the vision", "Subscribe to our newsletter" — rather than
 * areas of the app, so the row was noise the operator had to read past.
 *
 * The chips are removed and the extraction with them. Making the row good
 * needs real navigation detection (scope to `<nav>`/`role="navigation"`,
 * reject sentence-shaped text, cap the count), which is its own piece of
 * work; re-wiring this field would not have been enough.
 *
 * The scanner deliberately never fed this to the planner (injecting a
 * pre-scanned page list risks the "test every page listed" over-anchoring
 * failure mode), so nothing else ever read it.
 *
 * ## Why clear the stored copy rather than leave it
 *
 * Mongoose ignores unknown fields on read, so leaving it would be harmless
 * at runtime. It would also leave every variant carrying an array no code
 * mentions — and the next person to grep `discoveredPages`, find rows full
 * of data and no reader, has to work out whether they broke something. The
 * cheapest way to keep the database honest is to remove what we stopped
 * meaning.
 *
 * ## Safety
 *
 * Idempotent: `$exists` excludes rows already cleared, so a second boot
 * matches nothing. Best-effort, matching the adjacent boot migrations — a
 * failure logs and does not prevent startup, since the leftover field is
 * inert. Logs a count only, never per-row values (the names are page text
 * from a customer's site).
 *
 * No rollback collection: this is reconciliation, not a destructive edit,
 * and the values are re-derivable by a rescan if the row ever returns. The
 * "snapshot every boot regardless" pattern is the testDataUnify
 * anti-pattern and is deliberately not repeated here.
 */
import { Variant } from '@server/db/models/Variant.js'

export async function dropScanDiscoveredPages(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ cleared: number }> {
  try {
    // `strict: false` is REQUIRED, not defensive. This migration exists
    // because the field was removed from the schema in the same change — and
    // Mongoose's strict mode silently drops update paths it does not
    // recognize, so a plain `$unset` here is stripped to an empty update and
    // the call reports zero modified while every row keeps its data. Verified
    // against the dev database: without this the pass cleared 0 of 9.
    const res = await Variant.updateMany(
      { 'scan.discoveredPages': { $exists: true } },
      { $unset: { 'scan.discoveredPages': '' } },
      { strict: false },
    )
    const cleared = res.modifiedCount ?? 0
    if (cleared > 0) {
      log('info', `cleared scan.discoveredPages on ${cleared} variant(s)`)
    }
    return { cleared }
  } catch (err) {
    log('warn', `skipped: ${(err as Error)?.message ?? String(err)}`)
    return { cleared: 0 }
  }
}
