/**
 * Single source of truth for what each audit dimension *means* on
 * screen. The Analytics quality radars, the per-run drill-down
 * cards, and the drill-down quality report tables all plot the same
 * dimensions as bare labels — "Covers test objective", "Fixed
 * the real cause", etc. — with no on-screen explanation of what they
 * measure, whether they are a validation or a verification check, or
 * how much they weigh in the composite. That knowledge lived only in
 * ADR 0014 and the agent prompts; this map puts it on the screen.
 *
 * Keyed by dimension id (the camelCase field the auditor emits and the
 * BI payloads carry), so every consumer reads one place and adding or
 * removing a dimension is a one-line edit here. The `weight` values
 * MUST match the server-side composite weight constants
 * (`PQI_WEIGHTS` / `TQI_WEIGHTS` / `HQI_WEIGHTS`) — they are surfaced to
 * the user as "X% of the score", so a drift here is a lie on the
 * screen. Current dimension set: planner 3, generator 5, healer 4.
 *
 * Copy is plain language (the readability bar in `CLAUDE.md`): a
 * non-engineer reads it without stumbling. The labels are the only names
 * a dimension has on screen. Report tables and radars take them from
 * here rather than passing a shorter name of their own, so there is one
 * name per dimension to keep plain. The auditor's prompts and ADR 0014
 * keep the rubric's own terms ("oracle quality" and so on): the auditor
 * reports scores under the ids, never under these labels, and its
 * prompts are read by a model, not a user.
 */

/** Whether a dimension asks the validation question ("is it testing the
 * right thing?") or a verification question ("given the right target, is
 * it built well?"). The V&V framing from ADR 0014. */
export type DimensionKind = 'validation' | 'verification'

export interface DimensionDefinition {
  /** User-facing label shown on the radar axis, legend, and report
   * column — Sentence case, no camelCase jargon. */
  label: string
  /** One-line, plain-language explanation of what the dimension
   * measures. Written for a reader with no programming background. */
  plainDescription: string
  /** Validation vs verification — surfaced as a small tag. */
  kind: DimensionKind
  /** The dimension's weight in its stage's composite, as a percentage.
   * Mirrors the server `*_WEIGHTS` constant; shown as "X% of the score". */
  weight: number
}

/** Planner (PQI) dimension ids, in display order. Mirrors `PQI_WEIGHTS`. */
export const PLANNER_DIMENSION_IDS = [
  'objectiveCompletion',
  'oracleQuality',
  'stepExecutability',
] as const

/** Generator (TQI) dimension ids, in display order. Mirrors `TQI_WEIGHTS`. */
export const GENERATOR_DIMENSION_IDS = [
  'behaviorCorrectness',
  'assertionQuality',
  'flakeResistance',
  'locatorStrategy',
  'maintainability',
] as const

/** Healer (HQI) dimension ids, in display order. Mirrors `HQI_WEIGHTS`. */
export const HEALER_DIMENSION_IDS = [
  'intentPreservation',
  'repairCorrectness',
  'oraclePreservation',
  'patchMinimality',
] as const

/** Candidate (CQI) dimension ids, in display order. Mirrors the server
 * `CQI_WEIGHTS`. Two dimensions — rendered as bars, not a
 * radar. */
export const CANDIDATE_DIMENSION_IDS = [
  'requirementsFidelity',
  'testability',
] as const

export type DimensionId =
  | (typeof PLANNER_DIMENSION_IDS)[number]
  | (typeof GENERATOR_DIMENSION_IDS)[number]
  | (typeof HEALER_DIMENSION_IDS)[number]
  | (typeof CANDIDATE_DIMENSION_IDS)[number]

export const DIMENSION_DEFINITIONS: Record<DimensionId, DimensionDefinition> = {
  // ── Planner (PQI) ───────────────────────────────────────────────
  objectiveCompletion: {
    label: 'Covers test objective',
    plainDescription:
      'Is this test aimed at part of what you asked for, using what the app actually does, without inventing behavior it does not have?',
    kind: 'validation',
    weight: 40,
  },
  oracleQuality: {
    label: 'Strong checks',
    plainDescription:
      'Are the planned checks strong and on-target, so a test would fail if the thing it checks broke? (A "check" is what the test confirms actually happened.)',
    kind: 'verification',
    weight: 35,
  },
  stepExecutability: {
    label: 'Steps can run',
    plainDescription:
      'Are the steps spelled out concretely enough to turn straight into a working test?',
    kind: 'verification',
    weight: 25,
  },

  // ── Generator (TQI) ─────────────────────────────────────────────
  behaviorCorrectness: {
    label: 'Covers test objective',
    plainDescription:
      'Does the test actually check the behavior its name promises?',
    kind: 'validation',
    weight: 30,
  },
  assertionQuality: {
    label: 'Strong checks',
    plainDescription:
      'Are the test’s checks deep and meaningful, rather than shallow or always-true?',
    kind: 'verification',
    weight: 30,
  },
  flakeResistance: {
    label: 'Reliable on re-runs',
    plainDescription:
      'Will the test pass or fail reliably, instead of flickering because of timing or load?',
    kind: 'verification',
    weight: 20,
  },
  locatorStrategy: {
    label: 'Finds elements reliably',
    plainDescription:
      'Does the test find elements on the page in a stable way that survives small UI changes?',
    kind: 'verification',
    weight: 10,
  },
  maintainability: {
    label: 'Easy to maintain',
    plainDescription:
      'Is the test easy for the next person to read and fix when it breaks?',
    kind: 'verification',
    weight: 10,
  },

  // ── Healer (HQI) ────────────────────────────────────────────────
  intentPreservation: {
    label: 'Covers test objective',
    plainDescription:
      'Does the healed test still check the same behavior the original test was about?',
    kind: 'validation',
    weight: 25,
  },
  repairCorrectness: {
    label: 'Fixes the real cause',
    plainDescription:
      'Did the heal actually fix the cause of the failure, instead of masking it with a wait, a retry, or a brittle shortcut?',
    kind: 'verification',
    weight: 35,
  },
  oraclePreservation: {
    label: 'Checks not weakened',
    plainDescription:
      'Did the heal keep the test’s checks as strong as before, instead of weakening or dropping them?',
    kind: 'verification',
    weight: 30,
  },
  patchMinimality: {
    label: 'Makes the smallest needed change',
    plainDescription:
      'Was the change small and focused on the failure, instead of a sprawling rewrite?',
    kind: 'verification',
    weight: 10,
  },

  // ── Candidate (CQI) ─────────────────────────────────────────────
  requirementsFidelity: {
    label: 'Requirement fidelity',
    plainDescription:
      'Does the proposed test faithfully cover something the source document actually asks for, at the right kind (a normal path, a rejection, or an unusual edge case)?',
    kind: 'validation',
    weight: 60,
  },
  testability: {
    label: 'Testability',
    plainDescription:
      'Can this become a browser test that runs — checking things you can actually see on the page?',
    kind: 'verification',
    weight: 40,
  },
}

/** Look up a dimension's definition by id. Returns `undefined` for an
 * unknown id so a caller can render a fallback rather than throw. */
export function getDimensionDefinition(id: string): DimensionDefinition | undefined {
  return DIMENSION_DEFINITIONS[id as DimensionId]
}

/** Build a radar axis `{ id, name, value }` for one dimension, taking
 * the display `name` from this map so the radar label and the legend
 * never drift. Used by the per-tab section configs. */
export function dimensionAxis(
  id: DimensionId,
  value: number,
): { id: string; name: string; value: number } {
  return { id, name: DIMENSION_DEFINITIONS[id].label, value }
}
