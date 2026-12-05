/**
 * Candidate refiner.
 *
 * A second LLM pass after the proposer whose only job is to remove what a
 * Playwright BROWSER test cannot verify — unzipping/inspecting a download,
 * filesystem, database rows, CLI/git output, etc. (see `refinerPrompt.ts`).
 *
 * NO FABRICATION IS STRUCTURAL. The model's output is a REMOVAL LIST — the
 * indices of steps/expects to drop, or a whole-candidate drop, plus a
 * reason. It has nowhere to put a new step or assertion. `applyRefinerEdits`
 * then only FILTERS, so the refined set is always a subset of the input.
 *
 * The refiner runs inside `proposeCandidates`, so BOTH the reference-doc and
 * imported-issue transports get refined output with no per-transport change,
 * and the removal telemetry (the model's output, on the `callLlm` span, plus
 * a summary log) is emitted once, from the shared path. The caller resolves
 * the refiner's own model + temperature (its own `refiner` cascade, which
 * inherits the proposer's when unset) and passes them in.
 *
 * Best-effort: a refiner failure returns the candidates UNREFINED rather than
 * failing the extraction — losing every candidate over a cleanup pass is the
 * worse outcome.
 */
import { z } from 'zod'
import { callLlm, type CallBilling } from '@server/infrastructure/llm/index.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { ProposedCandidateRaw } from './proposeCandidates.js'
import { buildRefinerSystemPrompt, buildRefinerUserPrompt } from './refinerPrompt.js'

// ── Removal-list output schema ────────────────────────────────

const RefinerEditSchema = z.object({
  /** Index of the candidate this edit applies to, as shown in the prompt. */
  index: z.number().int().min(0),
  /** The whole candidate is fundamentally out-of-browser. */
  dropCandidate: z.boolean().optional(),
  /** Whole-step indices to remove. */
  removeSteps: z.array(z.number().int().min(0)).optional(),
  /** Per-step expect indices to remove (keeps the step + its other expects). */
  removeExpects: z
    .array(z.object({ step: z.number().int().min(0), expects: z.array(z.number().int().min(0)) }))
    .optional(),
  /** One-line why, for telemetry. */
  reason: z.string(),
})

export const RefinerOutputSchema = z.object({
  edits: z.array(RefinerEditSchema),
})

export type RefinerOutput = z.infer<typeof RefinerOutputSchema>
export type RefinerEdit = z.infer<typeof RefinerEditSchema>

/** One thing the refiner removed — enough to explain a shrunken result
 * without opening the trace. */
export interface RemovalLogEntry {
  candidateIndex: number
  candidateName: string
  kind: 'candidate' | 'step' | 'expect'
  reason: string
  detail?: string
}

/**
 * Apply a removal list to the candidates. Pure and deterministic — it only
 * FILTERS, so the output is always a subset of the input (the structural
 * no-fabrication guarantee). Out-of-range indices are ignored.
 *
 * Drop rules: an explicit `dropCandidate`, OR a candidate that HAD steps and
 * has none left after removal (nothing browser-testable remains).
 * A candidate that never had steps is left alone — it is a valid name +
 * description the planner fills in.
 *
 * Exported for unit tests: this is the half that holds, worth pinning
 * directly rather than through a mocked LLM round trip.
 */
export function applyRefinerEdits(
  candidates: readonly ProposedCandidateRaw[],
  edits: readonly RefinerEdit[],
): { refined: ProposedCandidateRaw[]; refinedSourceOrdinals: number[]; removals: RemovalLogEntry[] } {
  const editByIndex = new Map<number, RefinerEdit>()
  for (const e of edits) editByIndex.set(e.index, e)

  const refined: ProposedCandidateRaw[] = []
  // Source ordinal (index into `candidates`) of each survivor, aligned to
  // `refined`. The caller pairs a survivor's refined score with its raw
  // score and stamps its persisted id by this ordinal.
  const refinedSourceOrdinals: number[] = []
  const removals: RemovalLogEntry[] = []
  const keep = (cand: ProposedCandidateRaw, ordinal: number): void => {
    refined.push(cand)
    refinedSourceOrdinals.push(ordinal)
  }

  candidates.forEach((c, ci) => {
    const edit = editByIndex.get(ci)
    if (!edit) {
      keep(c, ci)
      return
    }
    if (edit.dropCandidate) {
      removals.push({ candidateIndex: ci, candidateName: c.name, kind: 'candidate', reason: edit.reason })
      return
    }
    if (!c.steps || c.steps.length === 0) {
      // Nothing to remove at step level; a step-less candidate stays.
      keep(c, ci)
      return
    }

    const removeSteps = new Set(edit.removeSteps ?? [])
    const removeExpectsByStep = new Map<number, Set<number>>()
    for (const re of edit.removeExpects ?? []) {
      // Union, not overwrite: a noisy model may split one step's expects
      // across multiple entries, and last-wins would silently miss removals.
      const set = removeExpectsByStep.get(re.step) ?? new Set<number>()
      for (const ex of re.expects) set.add(ex)
      removeExpectsByStep.set(re.step, set)
    }

    const newSteps: NonNullable<ProposedCandidateRaw['steps']> = []
    c.steps.forEach((s, si) => {
      if (removeSteps.has(si)) {
        removals.push({
          candidateIndex: ci, candidateName: c.name, kind: 'step', reason: edit.reason,
          detail: s.perform ?? '(verify only)',
        })
        return
      }
      const drop = removeExpectsByStep.get(si)
      const newExpect = drop && drop.size > 0 ? s.expect.filter((_, ei) => !drop.has(ei)) : s.expect
      if (newExpect.length < s.expect.length) {
        removals.push({
          candidateIndex: ci, candidateName: c.name, kind: 'expect', reason: edit.reason,
          detail: `${s.expect.length - newExpect.length} expect(s) from step ${si}`,
        })
      }
      if (newExpect.length === 0) {
        // A step needs at least one expect; with all removed the step goes too.
        removals.push({
          candidateIndex: ci, candidateName: c.name, kind: 'step', reason: edit.reason,
          detail: `${s.perform ?? '(verify only)'} (all expects removed)`,
        })
        return
      }
      newSteps.push(newExpect === s.expect ? s : { ...s, expect: newExpect })
    })

    if (newSteps.length === 0) {
      // Had steps, all removed → nothing browser-testable left (AC4). Drop.
      removals.push({
        candidateIndex: ci, candidateName: c.name, kind: 'candidate', reason: edit.reason,
        detail: 'no browser-testable step left after removal',
      })
      return
    }
    keep({ ...c, steps: newSteps }, ci)
  })

  return { refined, refinedSourceOrdinals, removals }
}

export interface RefineCandidatesInput {
  /** Who pays for this model call. Passed through from the proposer,
   * which got it from the dispatcher. */
  billing: CallBilling
  candidates: readonly ProposedCandidateRaw[]
  /** The refiner's resolved model + temperature (from its own `refiner`
   * cascade, which inherits the proposer's when unset). */
  model: string
  temperature?: number
  traceId?: string
  usageSink?: LlmUsageSink
  /** The text the candidates were proposed from; see
   * `buildRefinerUserPrompt`. */
  documentText?: string
  /** Whether the proposer was also sent images. */
  sourceHadImages?: boolean
  /** Ends the call when a round's time budget runs out. */
  abortSignal?: AbortSignal
}

export interface RefineCandidatesResult {
  refined: ProposedCandidateRaw[]
  /** Source ordinal (index into the input `candidates`) of each survivor,
   * aligned to `refined`. Lets the caller pair a survivor's refined score
   * with its raw score and stamp its persisted id by ordinal. */
  refinedSourceOrdinals: number[]
  removals: RemovalLogEntry[]
  /** Whether the refiner answered. False when its call failed, or there was
   * nothing to refine: no model then has the result to its credit. */
  used: boolean
}

/** Run the refiner over one proposal's candidates. Best-effort: on any LLM
 * or parse failure the candidates come back unrefined. */
export async function refineCandidates(input: RefineCandidatesInput): Promise<RefineCandidatesResult> {
  if (input.candidates.length === 0) return { refined: [], refinedSourceOrdinals: [], removals: [], used: false }
  try {
    const composed = await buildRefinerSystemPrompt()
    const result = await callLlm({
      billing: input.billing,
      model: input.model,
      systemPrompt: composed.body,
      userPrompt: buildRefinerUserPrompt(input.candidates, {
        ...(input.documentText ? { documentText: input.documentText } : {}),
        ...(input.sourceHadImages ? { hadImages: true } : {}),
      }),
      schema: RefinerOutputSchema,
      agent: 'agent:candidate-refiner',
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(input.usageSink ? { usageSink: input.usageSink } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    })
    const { edits } = result.object as RefinerOutput
    const applied = applyRefinerEdits(input.candidates, edits)
    if (applied.removals.length > 0) {
      // Counts by kind only. The reasons are model-written with the
      // customer's document in view, so they can quote it; they stay on
      // the callLlm span, which already carries the document text, and out
      // of a server log read by people who never saw the document.
      const byKind = new Map<string, number>()
      for (const r of applied.removals) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1)
      console.log(
        `[candidate-refiner] removed ${applied.removals.length} (` +
        [...byKind].map(([kind, n]) => `${kind}: ${n}`).join(', ') + ')',
      )
    }
    return { ...applied, used: true }
  } catch (err) {
    console.warn(
      `[candidate-refiner] refine failed, returning unrefined: ${err instanceof Error ? err.message : String(err)}`,
    )
    // Unrefined → every candidate survives at its own index.
    return {
      refined: [...input.candidates],
      refinedSourceOrdinals: input.candidates.map((_, i) => i),
      removals: [],
      used: false,
    }
  }
}
