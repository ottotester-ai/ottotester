/**
 * Per-run TestCase → CandidateTest attribution.
 *
 * The planner persists each TestCase via `testCaseRepo.upsertByName`
 * after the LLM emits its plan. To stamp `candidateTestId` on those
 * rows we need a back-pointer from "test case name the LLM produced"
 * to "candidate id the retrieval surfaced." Two viable shapes:
 *
 *   A. LLM cooperation — instruct the planner prompt to emit the
 *      candidate id alongside each test it adopts. More accurate when
 *      the LLM cooperates, fragile when it doesn't (paraphrases,
 *      renames, hallucinations).
 *
 *   B. Post-hoc heuristic — at persist time, look up the candidates
 *      that were RETRIEVED for this run (the `candidateRetrievals`
 *      log captures them) and match by name. Conservative — exact
 *      name match (case-insensitive, trimmed) only.
 *
 * This module is (B). One Mongo round-trip per planner phase loads
 * the retrieval log for the run; the resulting name → id map is
 * consulted once per `upsertByName` call. Misses (no name match) leave
 * `candidateTestId` undefined — which the Candidates tab honestly
 * folds into "Not scripted" for the affected candidate.
 *
 * The one-shot historical backfill for older TestCases
 * (`backfillCandidateTestId`) applies the same matching rules, which
 * keeps "stamped at create" and "stamped by backfill" semantically
 * identical.
 */
import { CandidateRetrieval } from '@server/db/models/CandidateRetrieval.js'

/** Build a lookup map of `(name → candidateId)` for every candidate
 * retrieved during the given planner run. Names are normalized to
 * `trim().toLowerCase()` so prompt-side rewrites that only adjust
 * spacing or casing still match.
 *
 * When multiple retrieval log rows surface the same candidate name
 * (e.g. two passes of retrieval within the same run), the first
 * winning insertion holds — duplicates don't overwrite, so the
 * association stays stable across log re-reads.
 *
 * Failure-tolerant: any DB error returns an empty map rather than
 * throwing. The planner's persist pass continues; the affected
 * TestCases stamp `undefined` which is the same shape as "no
 * retrieval matched" — honest from the operator's perspective. */
export async function loadRetrievalNameMapForRun(
  runId: string | undefined,
): Promise<Map<string, string>> {
  if (!runId) return new Map()
  try {
    const logs = await CandidateRetrieval.find({ runId })
      .select('results')
      .lean<Array<{ results: Array<{ candidateId: string; candidateName: string; injected: boolean }> }>>()
      .exec()
    const map = new Map<string, string>()
    for (const log of logs) {
      for (const r of log.results) {
        // Only candidates that were ACTUALLY rendered into the
        // planner's prompt are valid attribution targets. The
        // retrieval log records every candidate considered (including
        // below-threshold ones with `injected: false`) for tuning
        // analytics — but those were never visible to the planner,
        // so a same-name test case can't have been adopted from
        // them. Including them would create exactly the false-
        // positive attribution this heuristic is trying to prevent.
        if (!r.injected) continue
        const key = normalizeName(r.candidateName)
        if (key && !map.has(key)) map.set(key, r.candidateId)
      }
    }
    return map
  } catch {
    // Best-effort — the planner phase must proceed. Returning an
    // empty map causes every infer call to miss, which leaves
    // candidateTestId undefined — same as "no retrieval matched".
    return new Map()
  }
}

/** Look up the candidate id for a test case name. Conservative —
 * exact (case-insensitive, trimmed) match only. Returns `undefined`
 * when no candidate of that name was retrieved this run; callers
 * pass the result straight through to `upsertByName`'s
 * `candidateTestId` field, which honors `undefined` as "leave
 * unstamped." */
export function inferCandidateId(
  testCaseName: string | undefined,
  nameMap: ReadonlyMap<string, string>,
): string | undefined {
  if (!testCaseName) return undefined
  const key = normalizeName(testCaseName)
  if (!key) return undefined
  return nameMap.get(key)
}

/** Resolve the `candidateTestId` link for a planner-produced test.
 *
 * Two sources, in priority order:
 *
 *   1. The operator's EXPLICIT pick (`pickIdByName`). When this produced
 *      test's name matches a SELECTED candidate (normalized: trim +
 *      lower-case), the link is the pick's own UUID, and the pick WINS
 *      over the retrieval heuristic below. This carries the
 *      per-candidate "tests created" count through the planner: a pick is
 *      authoritative intent the operator chose, so its match outranks any
 *      same-name retrieval.
 *
 *      Scope of the guarantee: deterministic for the matched-name case,
 *      which is stronger than the retrieval heuristic (an explicit
 *      operator pick, not a same-name coincidence). It is NOT rename-
 *      proof — if the planner rewords a selected test's name beyond
 *      casing/whitespace, the match misses and the link falls through to
 *      (2) or to undefined. The prompt's `## SELECTED TESTS` block tells
 *      the planner to keep each selected test's NAME identical for exactly
 *      this reason (it may rewrite steps/assertions freely). A fully
 *      rename-proof link would require the plan schema to echo a per-test
 *      pick id, which this design deliberately did not take on — name-match with
 *      a name-stability instruction is the chosen trade-off.
 *
 *   2. The retrieval name-inference (`retrievalNameMap`). For a test
 *      the planner INVENTED whose name happens to match a candidate that
 *      was merely RETRIEVED (not picked), fall back to the conservative
 *      exact-name heuristic.
 *
 * Both maps key on the same normalized name (trim + lower-case), so a
 * planner paraphrase that only changes spacing/casing still links.
 * `undefined` on a double-miss — passed straight to `upsertByName`, which
 * reads it as "leave unstamped" (and preserves any prior stamp on a
 * re-run). Pure; the maps are built by the planner phase. */
export function resolveCandidateLink(
  testCaseName: string | undefined,
  pickIdByName: ReadonlyMap<string, string>,
  retrievalNameMap: ReadonlyMap<string, string>,
): string | undefined {
  if (!testCaseName) return undefined
  const key = normalizeName(testCaseName)
  if (!key) return undefined
  // Explicit pick wins over retrieval inference — the operator chose it.
  // The retrieval-fallback leg reuses `inferCandidateId` (same normalized
  // lookup) rather than re-implementing it, so both legs share one
  // matcher and the retrieval heuristic stays single-sourced.
  return pickIdByName.get(key) ?? inferCandidateId(testCaseName, retrievalNameMap)
}

/** Shared normalization so both writers and readers agree on the
 * comparison form. Lower-case + trim handles the common LLM
 * paraphrase shapes (`'Login as Admin'` vs `'login as admin'` vs
 * `'  Login as Admin  '`). Anything more aggressive (stop-word
 * stripping, embedding similarity) trades precision for recall; the
 * conservative path keeps false-positive attribution at zero in
 * exchange for some false-negative attribution that the operator
 * sees as "Not scripted" — which is honest. */
export function normalizeName(name: string): string {
  return name.trim().toLowerCase()
}
