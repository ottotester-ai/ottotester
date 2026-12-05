/**
 * ModelVerificationStatus — admin-tier health state per verifiable model
 * target.
 *
 * **Layering.** Domain model. Read + written exclusively through the
 * model-verification application module's repository. Other code paths
 * (admin routes, the scheduled job body, the per-row Check now route)
 * go through the application module's public API.
 *
 * **Not workspace-scoped.** Like ScheduledJob, this catalog mirrors a
 * code-level set of targets (the agent LLMs + the embedding model) that
 * is shared across every workspace — operators see the same health
 * picture regardless of which workspace they're in. Deliberately
 * outside the workspace-scoping primitive.
 *
 * **One row per target.** The `targetId` field is the stable key
 * (`agent:<name>` for the seven agent LLMs, `embedding` for the embed
 * model). The verifier upserts on this field every time it runs — both
 * the 20-minute scheduled sweep and the per-row "Check now" affordance
 * write here.
 *
 * **Why a dedicated collection instead of decorating an existing one.**
 * The verification state is genuinely orthogonal to AppSettings (which
 * holds operator config), to pricing (which holds the cost catalog), and
 * to the ScheduledJobRun audit (which is per-run, not per-target). A
 * separate collection lets the catalog page render with one query and
 * keeps the upsert path simple — one document per target, replaced
 * wholesale on each check.
 */
import mongoose, { Schema, Document } from 'mongoose'

/** The kind of thing being verified. Today: agent LLMs (one row each)
 * or the single embedding model. Future expansion (other embeddings,
 * tool-call mock providers, image generation models) would add more
 * kinds — the field is read by the UI to pick a label and to render
 * embedding-specific fields like `dimensions`. */
export type ModelVerificationTargetKind = 'agent' | 'embedding'

/** The current health state for one target. Distinct values for
 * "never checked" vs "checked and failed" so the operator-visible UI
 * doesn't read a brand-new install as alarming. */
export type ModelVerificationState =
  | 'working'
  | 'notWorking'
  | 'checking'
  | 'notChecked'

/** The classification the error mapper produces. Six classes, each
 * mapped to a plain-language fix message by `errorToFixMessage`. */
export type ModelVerificationErrorClass =
  | 'auth'
  | 'network'
  | 'modelNotFound'
  | 'quota'
  | 'dimMismatch'
  | 'unknown'

export interface IModelVerificationStatus extends Document<string> {
  _id: string

  /** Stable key. `agent:<agentName>` for the seven agent LLMs (e.g.
   * `agent:planner`), `embedding` for the single embedding model. The
   * targets module is the source of truth for the set; this field is
   * upserted-by. */
  targetId: string

  targetKind: ModelVerificationTargetKind

  /** Plain-language label shown in the catalog (e.g. "Planner",
   * "Embedding model"). Set by the verifier at write time so the UI
   * doesn't need to look it up. */
  displayName: string

  /** The provider + model spec resolved at check time. Captured so a
   * later operator looking at a failure row can see WHICH model failed,
   * not just that one did. `provider` may be undefined when the chain
   * cascades to a default. The field is named `modelId` (not `model`)
   * because Mongoose `Document` has a built-in `.model()` method on
   * the interface and a `model` property would mask it. */
  provider?: string
  modelId: string

  /** Embedding-specific. The vector length returned by the most recent
   * check. Compared against `EMBEDDING_DIMENSIONS` to detect the
   * dim-mismatch error class. Only meaningful when `targetKind ===
   * 'embedding'`. */
  observedDimensions?: number
  expectedDimensions?: number

  state: ModelVerificationState

  errorClass?: ModelVerificationErrorClass

  /** Raw error message from the provider — captured for diagnostic
   * surfaces. Operators see the plain-language `fixMessage` in the UI;
   * the raw message is available on hover / in the audit row for
   * deeper inspection. */
  errorMessage?: string

  /** Plain-language fix message produced by `errorToFixMessage`. The
   * catalog page renders this verbatim under a failing row. */
  fixMessage?: string

  /** Round-trip latency in milliseconds for the most recent check.
   * Useful for spotting a slow provider before it tips into a hard
   * failure. */
  latencyMs?: number

  /** Most recent check (regardless of outcome). The catalog renders
   * "N min ago" against this. */
  lastCheckedAt?: Date

  /** Most recent SUCCESSFUL check. Cached separately so the UI can
   * answer "when did this model last work?" even while it's currently
   * failing. */
  lastSuccessAt?: Date

  createdAt: Date
  updatedAt: Date
}

const ModelVerificationStatusSchema = new Schema<IModelVerificationStatus>(
  {
    _id: { type: String, default: () => new mongoose.Types.ObjectId().toString() },
    targetId: { type: String, required: true, unique: true, index: true },
    targetKind: {
      type: String,
      enum: ['agent', 'embedding'],
      required: true,
    },
    displayName: { type: String, required: true },
    provider: { type: String },
    modelId: { type: String, required: true },
    observedDimensions: { type: Number },
    expectedDimensions: { type: Number },
    state: {
      type: String,
      enum: ['working', 'notWorking', 'checking', 'notChecked'],
      required: true,
      default: 'notChecked',
    },
    errorClass: {
      type: String,
      enum: ['auth', 'network', 'modelNotFound', 'quota', 'dimMismatch', 'unknown'],
    },
    errorMessage: { type: String },
    fixMessage: { type: String },
    latencyMs: { type: Number },
    lastCheckedAt: { type: Date },
    lastSuccessAt: { type: Date },
  },
  {
    timestamps: true,
    collection: 'modelVerificationStatuses',
  },
)

/** Document.model() name uniqueness — `ModelVerificationStatus` is a
 * fresh model name across the codebase. Returning the existing model
 * if already registered keeps hot-reload + tests from double-defining. */
export const ModelVerificationStatus =
  (mongoose.models.ModelVerificationStatus as mongoose.Model<IModelVerificationStatus>) ||
  mongoose.model<IModelVerificationStatus>(
    'ModelVerificationStatus',
    ModelVerificationStatusSchema,
  )
