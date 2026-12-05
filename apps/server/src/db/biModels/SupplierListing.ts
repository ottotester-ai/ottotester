/**
 * The last time each model supplier was asked which models this install can
 * use, and what it said. One document per supplier, keyed by supplier id.
 *
 * Kept beside `modelPricing` in the analytics database because it is the
 * other half of the same answer: the price rows say which models a supplier
 * listed (`listedBySupplierAt`), and this says whether the supplier's latest
 * listing worked at all. The two differ exactly when a listing fails. A
 * rejected key leaves the model dates as they were, and this record is what
 * tells the Models screen and the run check that the supplier is not usable.
 *
 * Not on the scheduled job's run row: a run that fails records only its error
 * text, and "the key was rejected" must not be read back out of a sentence.
 * Install-wide, like `modelPricing`, so not workspace-scoped.
 */
import { Schema, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

/** What a supplier's latest listing came to. */
export type SupplierListingOutcome = 'listed' | 'keyRejected' | 'failed'

export interface ISupplierListing {
  /** The supplier id, e.g. `openai`. */
  _id: string
  outcome: SupplierListingOutcome
  /** When the latest listing ran. */
  at: Date
  /** How many models the supplier listed. Kept from the last successful
   * listing when a later one fails. */
  listedCount: number
  /** When the last successful listing ran. Absent until one has. */
  listedAt?: Date
  /** Every model name the last successful listing returned, prefix
   * included (`openai:gpt-5.4`). Kept here, not only as dates on price rows,
   * because a supplier can list a model the price list has no row for yet,
   * and that model is still one the install can call. */
  ids: string[]
}

const SupplierListingSchema = new Schema<ISupplierListing>(
  {
    _id: { type: String, required: true },
    outcome: { type: String, enum: ['listed', 'keyRejected', 'failed'], required: true },
    at: { type: Date, required: true },
    listedCount: { type: Number, required: true, default: 0 },
    listedAt: { type: Date, default: undefined },
    ids: { type: [String], default: [] },
  },
  { collection: 'supplierListings' },
)

let _model: Model<ISupplierListing> | null = null

export function getSupplierListingModel(): Model<ISupplierListing> {
  if (!_model) {
    _model = getBiConnection().model<ISupplierListing>('SupplierListing', SupplierListingSchema)
  }
  return _model
}
