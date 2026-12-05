import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

/**
 * PrintSnapshot — the view-model payload + metadata that a print
 * route's React page fetches to render itself.
 *
 * The PDF endpoint computes the view model server-side (via an
 * `application/pdfReports/` orchestrator), stores it here, and returns
 * the snapshot id; the print URL embeds the id; the print route
 * fetches `/api/print/snapshot/:id` and renders from that JSON. The
 * snapshot id IS the auth cap on the print route — opaque, ephemeral,
 * no general session needed.
 *
 * `expiresAt` is optional + powers a TTL index. Today it is set
 * to ~60s for an in-flight render. Omitting it later (when audit /
 * scheduled-digest use cases land) flips a snapshot to "persisted"
 * with zero migration: Mongo's TTL index skips docs without the field.
 *
 * Versioning: `definitionId` + `definitionVersion` together identify a
 * stable contract for `viewModel`. The print-route dispatcher renders
 * the matching layout for that pair — so re-rendering an archived
 * snapshot reproduces its original output even after the live UI
 * evolves.
 */
export interface IPrintSnapshot extends Document<string> {
  _id: string
  workspaceId: string
  /** The user whose authenticated request generated this snapshot.
   * Captured for audit; not used for access control on the print
   * route (which uses the opaque snapshot id as its cap). */
  generatedByUserId: string
  /** Report definition id — `'variant-quality'`, `'run-detail'`, … */
  definitionId: string
  /** Report definition version. Re-render dispatches on this. */
  definitionVersion: number
  /** The assembled view model (free-form JSON; the renderer registered
   * for `definitionId@definitionVersion` is the schema authority). */
  viewModel: Record<string, unknown>
  createdAt: Date
  /** TTL-indexed expiration. Omitted → snapshot is persisted (no
   * automatic cleanup — the "durable artifact" mode for future audit
   * / scheduled-digest use). */
  expiresAt?: Date
}

const PrintSnapshotSchema = new Schema<IPrintSnapshot>({
  _id: { type: String, required: true },
  workspaceId: WORKSPACE_ID_FIELD,
  generatedByUserId: { type: String, required: true },
  definitionId: { type: String, required: true },
  definitionVersion: { type: Number, required: true },
  viewModel: { type: Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now, required: true },
  // Optional TTL bound. With `expireAfterSeconds: 0`, Mongo expires
  // docs whose `expiresAt` is in the past. Docs without `expiresAt`
  // are skipped by the TTL — that's the "persisted snapshot" mode.
  expiresAt: { type: Date, required: false },
})

// TTL index — Mongo's background reaper runs ~every 60s. Docs without
// `expiresAt` are not expired (TTL semantics treat missing field as
// "no expiry"). See the interface doc for the durable-snapshot mode.
PrintSnapshotSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const PrintSnapshot = mongoose.model<IPrintSnapshot>(
  'PrintSnapshot',
  PrintSnapshotSchema,
)
