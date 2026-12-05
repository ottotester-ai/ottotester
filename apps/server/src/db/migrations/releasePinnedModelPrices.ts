/**
 * Release every hand-pinned price and retire the flag that pinned them.
 *
 * Nobody sets a model's price by hand any more. The route that allowed it is
 * gone and so is the refresh filter that honored the pin. This migration
 * cleans up the data the removed code left behind, in two parts, because
 * clearing the flag alone would make things worse rather than better.
 *
 * Part 1: hand the four pinned rows back to a real source
 * ──────────────────────────────────────────────────────
 * Four rows were typed in by hand in May, for models newer than the rate card
 * at the time. They sit at `_source: 'override'`, and every refresh matches
 * rows by source. So a row at `'override'` matches no refresh at all: clear
 * its pin and it is still frozen at a hand-typed number forever, just without
 * the flag that used to explain why. That is the exact failure this issue
 * exists to remove, wearing a different hat.
 *
 * The real source is derivable from the name and needs no lookup table,
 * because the two sources already split by namespace: a name starting
 * `openrouter:` belongs to the aggregator's catalog, everything else to
 * LiteLLM's.
 *
 * Mapped rather than deleted. Deleting and letting the next refresh reinsert
 * would leave those models unpriced until the daily pass, and one of the four
 * is reached directly rather than through the aggregator, so its spend would
 * record no cost at all in the meantime.
 *
 * Part 2: unset the flag everywhere, not just on the four
 * ──────────────────────────────────────────────────────
 * 751 rows carry it and only 4 are `true`; both insert paths wrote `false` on
 * every row they created. A field that no code reads, sitting on 747 rows as
 * `false`, is a trap for the next person who greps for it and concludes it
 * still means something.
 *
 * Part 3: fold two freshness dates into one
 * ─────────────────────────────────────────
 * `capabilitiesObservedAt` and `_lastSeenUpstream` both recorded when a
 * refresh last saw a row, written by different paths with different coverage.
 * They are now one field, `lastCheckedAt`. The newer of whatever a row
 * carries is copied across, then both old fields are unset. Copying rather
 * than starting from empty, because the screen shows this date and a catalog
 * that reads "never checked" the morning after a deploy is a worse lie than a
 * date that is a few hours stale.
 *
 * Idempotency
 * ───────────
 * Every part filters on what it is about to change, so a second run matches
 * nothing and writes nothing. Safe to re-run on a fresh database, a
 * half-migrated one, and an already-migrated one.
 *
 * Raw-collection access on the BI connection, consistent with the other boot
 * migrations. No Mongoose model, because the fields being removed no longer
 * exist on the schema and a model would refuse to see them.
 */
import { getBiConnection } from '@server/db/biConnection.js'

export interface ReleasePinnedModelPricesResult {
  /** Rows moved off `_source: 'override'` onto a source a refresh looks for. */
  released: number
  /** Rows the pin flag was removed from, at any value. */
  unpinned: number
  /** Rows whose freshness date was carried over to `lastCheckedAt`. */
  datesFolded: number
}

/** Which refresh owns a row, from its name. The two sources split by
 * namespace, so the name is the whole answer. */
function sourceForName(namePattern: string): 'openrouter' | 'litellm' {
  return namePattern.startsWith('openrouter:') ? 'openrouter' : 'litellm'
}

export async function releasePinnedModelPrices(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<ReleasePinnedModelPricesResult> {
  const biDb = getBiConnection().db
  if (!biDb) throw new Error('[releasePinnedModelPrices] BI connection has no db handle')
  const modelPricing = biDb.collection('modelPricing')

  // ── Part 1 ── one update per row, because the new source depends on the
  // row's own name. There are four of them; a bulk write would be more code
  // for no measurable difference.
  let released = 0
  const orphaned = modelPricing.find(
    { _source: 'override' },
    { projection: { _id: 1, namePattern: 1 } },
  )
  for await (const doc of orphaned) {
    const source = sourceForName(String(doc.namePattern))
    await modelPricing.updateOne({ _id: doc._id }, { $set: { _source: source } })
    released++
    log('info', `released '${String(doc.namePattern)}' to the ${source} refresh`)
  }

  // ── Part 2 ──
  const unpin = await modelPricing.updateMany(
    { _override: { $exists: true } },
    { $unset: { _override: '' } },
  )
  const unpinned = unpin.modifiedCount

  // ── Part 3 ── One write, not one per row. `$max` over the two old fields
  // picks the later of them inside Mongo, so nothing is read out and written
  // back, and there is no window where a concurrent refresh could land
  // between the read and the write.
  //
  // `$max` ignores a field that is absent, so a row carrying only one of the
  // two gets that one. A row carrying NEITHER is excluded by the filter
  // rather than left to `$max`: it would yield null, and writing null would
  // claim a check that never happened. The filter also skips a row that
  // already has `lastCheckedAt`, which is what makes a second run a no-op.
  const folded = await modelPricing.updateMany(
    {
      lastCheckedAt: { $exists: false },
      $or: [
        { capabilitiesObservedAt: { $exists: true } },
        { _lastSeenUpstream: { $exists: true } },
      ],
    },
    [{ $set: { lastCheckedAt: { $max: ['$capabilitiesObservedAt', '$_lastSeenUpstream'] } } }],
  )
  const datesFolded = folded.modifiedCount

  // Separate from the copy above, and unconditional: a row that already had
  // `lastCheckedAt` still needs the two old fields removed.
  await modelPricing.updateMany(
    { $or: [{ capabilitiesObservedAt: { $exists: true } }, { _lastSeenUpstream: { $exists: true } }] },
    { $unset: { capabilitiesObservedAt: '', _lastSeenUpstream: '' } },
  )

  if (released > 0 || unpinned > 0 || datesFolded > 0) {
    log(
      'info',
      `${released} row(s) released to a refresh, ${unpinned} unpinned, ` +
      `${datesFolded} freshness date(s) carried over`,
    )
  }
  return { released, unpinned, datesFolded }
}
