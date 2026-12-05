/**
 * repository — persistence helpers for ModelVerificationStatus rows.
 *
 * Three operations:
 *   - `listAll()` — every row, sorted by `targetId` for stable
 *     render order on the catalog page.
 *   - `findByTargetId(id)` — single row lookup. Used by the per-row
 *     check route to validate the target before running.
 *   - `upsertStatus(row)` — replace the entire row for a target. The
 *     verifier always knows every field; no partial-merge dance is
 *     needed.
 *
 * **Why the repository lives in `application/modelVerification/` and
 * not `domain/`.** The application module owns the verification
 * lifecycle end-to-end — the targets list comes from
 * `application/agents/`, the verifier calls infrastructure (LLM +
 * embed) and persists the result. The persistence shape is a thin
 * helper, not a separate domain concern with its own cascade rules.
 * Co-locating it here avoids the "module sprawl" smell the orchestrator
 * watches for in review.
 */
import {
  ModelVerificationStatus,
  type IModelVerificationStatus,
  type ModelVerificationErrorClass,
  type ModelVerificationState,
  type ModelVerificationTargetKind,
} from '@server/db/models/ModelVerificationStatus.js'

export interface UpsertModelVerificationStatusInput {
  targetId: string
  targetKind: ModelVerificationTargetKind
  displayName: string
  provider?: string
  modelId: string
  observedDimensions?: number
  expectedDimensions?: number
  state: ModelVerificationState
  errorClass?: ModelVerificationErrorClass
  errorMessage?: string
  fixMessage?: string
  latencyMs?: number
  lastCheckedAt?: Date
  /** When supplied, replaces the row's `lastSuccessAt`. When omitted,
   * the existing value is preserved (so a failure doesn't erase the
   * record of a previous success). Use the `setLastSuccessAt` helper
   * below when you want to clear it. */
  lastSuccessAt?: Date
}

export async function listAll(): Promise<IModelVerificationStatus[]> {
  return ModelVerificationStatus.find().sort({ targetId: 1 }).exec()
}

export async function findByTargetId(
  targetId: string,
): Promise<IModelVerificationStatus | null> {
  return ModelVerificationStatus.findOne({ targetId }).exec()
}

/** Replace the verification status row for one target. Defensive
 * about partial updates: if `lastSuccessAt` is undefined on the
 * input, the existing field is preserved (a failure check doesn't
 * obliterate the record of when the model last worked). All other
 * fields are written whole — the upserted row reflects exactly the
 * verifier's last observation.
 *
 * `unset` semantics: when an input field is undefined, the field is
 * removed from the document via `$unset` so a previous-pass value
 * doesn't linger (e.g. a previous failure's `errorMessage` must not
 * survive a subsequent success). The exceptions are `lastCheckedAt`
 * and `lastSuccessAt`, which are sticky across passes when the input
 * doesn't carry a new value. */
export async function upsertStatus(
  input: UpsertModelVerificationStatusInput,
): Promise<IModelVerificationStatus> {
  // Build $set / $unset based on which fields the verifier supplied.
  const setFields: Record<string, unknown> = {
    targetKind: input.targetKind,
    displayName: input.displayName,
    modelId: input.modelId,
    state: input.state,
  }
  const unsetFields: Record<string, ''> = {}

  // Optional fields — $set when present, $unset when absent.
  const optionalFields: Array<[keyof UpsertModelVerificationStatusInput, string]> = [
    ['provider', 'provider'],
    ['observedDimensions', 'observedDimensions'],
    ['expectedDimensions', 'expectedDimensions'],
    ['errorClass', 'errorClass'],
    ['errorMessage', 'errorMessage'],
    ['fixMessage', 'fixMessage'],
    ['latencyMs', 'latencyMs'],
  ]
  for (const [inputKey, mongoKey] of optionalFields) {
    const v = input[inputKey]
    if (v !== undefined) {
      setFields[mongoKey] = v
    } else {
      unsetFields[mongoKey] = ''
    }
  }

  // Sticky fields — only written when the caller supplied them.
  if (input.lastCheckedAt !== undefined) {
    setFields.lastCheckedAt = input.lastCheckedAt
  }
  if (input.lastSuccessAt !== undefined) {
    setFields.lastSuccessAt = input.lastSuccessAt
  }

  const update: Record<string, unknown> = { $set: setFields }
  if (Object.keys(unsetFields).length > 0) {
    update.$unset = unsetFields
  }

  return ModelVerificationStatus.findOneAndUpdate(
    { targetId: input.targetId },
    update,
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).exec()
}

/** Transition a row to "checking" without overwriting prior state.
 * Used by the per-row Check now route as the optimistic UI update so
 * the catalog reflects "in progress" while the call is in flight. */
export async function markChecking(
  targetId: string,
  displayName: string,
  targetKind: ModelVerificationTargetKind,
  modelId: string,
): Promise<void> {
  await ModelVerificationStatus.findOneAndUpdate(
    { targetId },
    {
      $set: {
        targetKind,
        displayName,
        modelId,
        state: 'checking',
      },
    },
    { upsert: true, setDefaultsOnInsert: true },
  ).exec()
}
