/**
 * PromptVersion — one row per version of a Prompt. Append-only
 * by convention: rows are inserted on every "save version" operation
 * and NEVER updated except for the two denormalized activation
 * timestamps (`activatedAt` / `expiredAt`) the publish endpoint
 * flips.
 *
 * The append-only-ness is what makes rollback non-destructive:
 * flipping `Prompt.activeVersionId` back to an older row is a
 * one-field write and the older body is still here. The audit log
 * (via `auditRepo` on every publish) carries the full chronology
 * of which version was active when, for the rare reactivation
 * case where the denormalized columns reflect only the most
 * recent window.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

export interface IPromptVersion extends Document<string> {
  _id: string
  /** Foreign key to the parent Prompt. Indexed for the per-prompt
   * version history listing query. */
  promptId: string
  /** Monotonic version number, unique per promptId. Assigned via
   * the parent Prompt's `nextVersion` counter under
   * `findOneAndUpdate({_id}, {$inc: {nextVersion: 1}})` so two
   * concurrent saves can't collide. */
  version: number
  /** The actual prompt text. Plain string — interpolation of
   * `{placeholder}` variables is done by the caller at fetch time;
   * no DSL or templating engine to maintain. */
  body: string
  /** Better Auth user `_id` of the operator who saved this version.
   * Required — every change is attributable. Empty string is NOT
   * an acceptable sentinel; the route layer enforces a session. */
  authorUserId: string
  /** Free-form note from the operator explaining the change.
   * Surfaced in the admin UI's version history and in the audit
   * row when this version is activated. Required because every
   * substantive prompt change deserves a why. */
  commitMessage: string
  /** When this version most recently became active. `null` for
   * versions that exist but have never been activated (e.g. saved
   * as a draft and superseded before publish). */
  activatedAt?: Date | null
  /** When this version was superseded by another. `null` for the
   * currently-active version OR for versions that have never been
   * activated. On rollback (reactivating an older version), the
   * column reflects the LATEST window only; the audit log has the
   * full chronology of all prior activations. */
  expiredAt?: Date | null
  createdAt: Date
  updatedAt: Date
}

const PromptVersionSchema = new Schema<IPromptVersion>({
  // UUID string `_id` — same rationale as Prompt._id. Activates as
  // string round-trips through the `.lean()` reads + the
  // `Prompt.activeVersionId` pointer (which stores this value).
  _id: { type: String, default: () => randomUUID() },
  promptId: { type: String, required: true, index: true },
  version: { type: Number, required: true },
  body: { type: String, required: true },
  authorUserId: { type: String, required: true },
  commitMessage: { type: String, required: true },
  activatedAt: { type: Date, default: null },
  expiredAt: { type: Date, default: null },
}, { timestamps: true })

// Composite unique index — there's only ever one row per (promptId,
// version) pair. Belt-and-suspenders against a race in the version-
// increment path; the atomic $inc on Prompt.nextVersion is the
// primary guard.
PromptVersionSchema.index({ promptId: 1, version: 1 }, { unique: true })

export const PromptVersion = mongoose.model<IPromptVersion>('PromptVersion', PromptVersionSchema)
