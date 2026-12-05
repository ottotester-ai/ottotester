/**
 * The one place a converted catalog row becomes a row we save.
 *
 * **Why this file exists.** Both catalog refreshes hand-listed this input,
 * field by field, and the two copies drifted. When a change added three
 * capability fields the converter derived them and the repository saved
 * them, but the hand-listed input in the rate-card path sat between the two
 * and dropped them. Nothing failed. Every unit test passed, because each
 * end was tested against its own fixture, and it surfaced only against real
 * data where every rate-card row came back with the capabilities missing.
 * The aggregator's copy was updated correctly in the same PR, which is what
 * a second hand-maintained copy of one list buys you.
 *
 * So: one function, and a test that walks every field a converted row can
 * carry. A field added to `ConvertedPricingRow` and to the repository now
 * reaches both sources, or fails here loudly.
 *
 * **Spread-when-defined, everywhere.** A capability the upstream did not
 * state must stay absent rather than arrive as `undefined` or, worse, a
 * fabricated `false`. The tri-state matters: the agent capability gate
 * blocks a run on a positively-reported `false`, and "we did not ask" is
 * not that.
 */
import type { ModelPricingUpsert } from '../mongoMetricsRepository.js'
import type { ConvertedPricingRow } from './rateCardConverter.js'
import type { CatalogSourceId } from '@server/db/biModels/ModelPricing.js'

/** What a source declares about how its rows are written. Both flags are
 * per-source facts, not per-row ones, which is why they arrive here from
 * the source entry rather than from the converter. */
export interface PricingRowOptions {
  /** The provenance stamped on the row. The repository's conditional
   * update is gated on it, so a source only ever updates its own rows. */
  source: CatalogSourceId
  /**
   * Whether this source's capability data is the last word.
   *
   * True means the repository UNSETS any capability the upstream dropped,
   * so a value a provider removed cannot linger and keep a model wrongly
   * in Frontier through, say, a stale `maxInputTokens`. Only a live,
   * authoritative sync sets this. The boot seeder writes the capabilities
   * its file carries but must never wipe one the file leaves out, which is
   * why it is a flag and not a constant.
   */
  authoritativeCapabilities: boolean
}

/**
 * Shape one converted row for the repository.
 *
 * Every optional field is spread only when the converter actually produced
 * it. Listing them here rather than looping the object is deliberate: the
 * repository's input is a narrower type than the converted row, and a blind
 * copy would carry fields it has no column for.
 */
export function toPricingRow(
  row: ConvertedPricingRow,
  opts: PricingRowOptions,
): ModelPricingUpsert {
  return {
    namePattern: row.namePattern,
    provider: row.provider ?? null,
    inputCentsPer1M: row.inputCentsPer1M,
    outputCentsPer1M: row.outputCentsPer1M,
    ...(row.cacheWriteCentsPer1M !== undefined
      ? { cacheWriteCentsPer1M: row.cacheWriteCentsPer1M }
      : {}),
    ...(row.cacheReadCentsPer1M !== undefined
      ? { cacheReadCentsPer1M: row.cacheReadCentsPer1M }
      : {}),
    ...(row.imageInput !== undefined ? { imageInput: row.imageInput } : {}),
    ...(row.reasoning !== undefined ? { reasoning: row.reasoning } : {}),
    ...(row.deprecationDate !== undefined ? { deprecationDate: row.deprecationDate } : {}),
    ...(row.maxInputTokens !== undefined ? { maxInputTokens: row.maxInputTokens } : {}),
    ...(row.toolCallingUpstream !== undefined
      ? { toolCallingUpstream: row.toolCallingUpstream }
      : {}),
    ...(row.structuredOutputUpstream !== undefined
      ? { structuredOutputUpstream: row.structuredOutputUpstream }
      : {}),
    ...(row.reasoningEffortReducibleUpstream !== undefined
      ? { reasoningEffortReducibleUpstream: row.reasoningEffortReducibleUpstream }
      : {}),
    // Only one catalog publishes a listing date today, so this is absent on
    // the other's rows rather than branched on by source.
    ...(row.listedAt !== undefined ? { listedAt: row.listedAt } : {}),
    ...(opts.authoritativeCapabilities ? { _authoritativeCapabilities: true } : {}),
    _source: opts.source,
  }
}
