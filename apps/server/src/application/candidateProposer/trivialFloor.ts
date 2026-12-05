/**
 * Drop candidates whose whole scenario is one bare action.
 *
 * The reported problem was suggestions like "Navigate to a direct PDF URL
 * → the browser displays the PDF": one step, one "it appeared", nothing
 * that could fail in a way anyone would care about.
 *
 * **A prompt rule was tried first and did not hold.** A hard "never
 * propose a single-step candidate" shipped as `proposer.system` v7, and a
 * document read under it still produced five, each scored a perfect CQI
 * 100 by the judge. Worse, on a document where it WAS obeyed it cost
 * about half the real coverage: 29 candidates fell to 9, and roughly
 * fourteen legitimate search tests went with the junk. So the prompt was
 * reverted and this took its place — narrow, deterministic, and unable to
 * suppress anything it was not aimed at.
 *
 * **What it catches:** exactly one step, and the source is not a defect.
 *
 * **What it does NOT catch, and this is the honest limit.** A trivial
 * scenario with a navigation step in front of it has two steps and passes
 * straight through. That is not a corner case; it is how a model writes
 * tests by default. Real examples from one document:
 *
 *     User Hides Databases Menu  (2 steps)
 *       1. Navigate to the Advanced Search page → "the page is displayed"
 *       2. Click the 'Databases' arrow button   → "the checkboxes are hidden"
 *
 * The scenario is one action; the array is not. Counting steps cannot see
 * that, and neither can any predicate that does not read the candidate
 * for meaning. Deciding whether a scenario is worth testing is judgment,
 * and judgment belongs to the prompt or to the auditor's rubric, not
 * here. Do not grow this function toward it by string-matching on
 * "navigate" — that is a heuristic wearing a deterministic costume.
 *
 * Two more deliberate exclusions:
 *
 *   - **No `steps` at all → KEPT.** The prompt tells the proposer to omit
 *     steps when a document describes a test only at a high level, and
 *     the planner fills them in later. There is no scenario shape here to
 *     measure, and dropping these would break that path outright.
 *   - **The `navigation` tag → not a signal.** A candidate can navigate on
 *     its way to asserting something real.
 *
 * **Why it does not live in the refiner.** `refineCandidates` returns
 * every candidate unrefined from its catch block, so a floor inside
 * `applyRefinerEdits` would be skipped exactly when the refiner fails —
 * not a hypothetical, it failed with `No object generated: could not
 * parse the response` on the run that measured this. The floor is applied
 * to the refiner's RESULT instead, which covers both its paths.
 */
import type { ProposedCandidateRaw } from './proposeCandidates.js'

/** A candidate whose scenario is exactly one action with its assertion.
 *
 * Exactly one, not "at most one": a candidate with no `steps` is a name
 * and a description the planner expands, which is a different thing and
 * is kept. */
function isSingleStep(candidate: ProposedCandidateRaw): boolean {
  return (candidate.steps?.length ?? 0) === 1
}

export interface TrivialFloorInput {
  candidates: readonly ProposedCandidateRaw[]
  /** Positional partner of `candidates` — the source ordinal of each one.
   * Filtered in the same pass, never separately. */
  sourceOrdinals: readonly number[]
  /** `'defect'` exempts the batch. Absent for reference documents. */
  sourceDimension?: 'requirement' | 'defect'
}

export interface TrivialFloorResult {
  candidates: ProposedCandidateRaw[]
  sourceOrdinals: number[]
  /** How many were dropped, for the caller's log.
   *
   * A COUNT, not the names. A candidate's name is written by the model out
   * of the customer's document or issue text, and both callers pass this
   * log straight to the server console — so names would put customer
   * wording in logs that outlive the run and are read by people who never
   * saw the document. The count answers the question the line exists for,
   * which is why a proposal came back smaller than expected. Nothing here
   * needs to say WHICH, because a dropped candidate is not persisted and
   * there is nothing to act on. */
  droppedCount: number
}

/**
 * Drop single-step candidates, keeping the ordinal alignment intact.
 *
 * **The two arrays are filtered together and that is load-bearing.**
 * `refinedSourceOrdinals` is a positional contract: `persistCandidateScores`
 * walks it in lockstep with the upsert's id list to map an ordinal to a
 * candidate id. Filtering one list and not the other shifts every pair by
 * the number of drops, so scores land on the wrong candidates and nothing
 * anywhere errors. Hence one function returning both, rather than a
 * predicate the caller applies twice and hopes it applied the same way.
 *
 * A mismatched input is returned untouched rather than guessed at: if the
 * two lists have drifted before reaching here, filtering them would only
 * bake the drift in.
 */
export function applyTrivialFloor(input: TrivialFloorInput): TrivialFloorResult {
  const { candidates, sourceOrdinals, sourceDimension } = input

  if (sourceDimension === 'defect') {
    return { candidates: [...candidates], sourceOrdinals: [...sourceOrdinals], droppedCount: 0 }
  }
  if (candidates.length !== sourceOrdinals.length) {
    return { candidates: [...candidates], sourceOrdinals: [...sourceOrdinals], droppedCount: 0 }
  }

  const keptCandidates: ProposedCandidateRaw[] = []
  const keptOrdinals: number[] = []
  let droppedCount = 0

  candidates.forEach((c, i) => {
    if (isSingleStep(c)) {
      droppedCount += 1
      return
    }
    keptCandidates.push(c)
    keptOrdinals.push(sourceOrdinals[i]!)
  })

  return { candidates: keptCandidates, sourceOrdinals: keptOrdinals, droppedCount }
}
