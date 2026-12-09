/**
 * Candidate-grading outbox transport.
 *
 * Bridges the generic outbox dispatcher and the judge call that grades a
 * proposal's candidates. One transport, one registered name
 * (`'candidate-grading'`).
 *
 * This work used to run inside the proposing job, before the candidates
 * were written. It is the slowest and most expensive stage of proposing
 * and it changes nothing: neither pass filters, reorders or edits a
 * candidate, and the scores are read only by the reporting dashboards.
 * So the user watched a spinner for minutes over tests that were already
 * finished, and the proposing queue stayed blocked behind work nobody
 * was waiting on. On one measured document the grade was 19c of 26c and
 * about four minutes of seven.
 *
 * Per-row flow:
 *
 *   1. Read the payload. A malformed one is terminal `dead` — a retry
 *      would re-read the same bad row forever.
 *   2. Resolve the org, gate on AI credits, resolve the org's models.
 *   3. Grade both passes via `scoreCandidatePasses`.
 *   4. Account the auditor's spend under `'auditor'`.
 *   5. Persist the score rows, stamping ids from the payload.
 *   6. Queue the telemetry records for the grades, when the
 *      install has telemetry on. Best-effort: never fails the grade.
 *
 * **It reads nothing but the row.** No document, no candidates, no
 * application. That is what makes the job safe to run minutes later: the
 * upsert dedupes by content fingerprint, so re-reading the written
 * candidates could return a different set and mis-pair every score
 * against its ordinal, and re-reading the source text would grade
 * against whatever a refresh replaced. Deleting the source while a grade
 * is queued is therefore harmless, which is why there is no
 * missing-source `dead` arm here the way the proposing transport has one.
 *
 * Failure mapping:
 *
 *   - Malformed payload  → `dead` (terminal; nothing to retry into)
 *   - Out of AI credits  → `failed` (retry; credits come back monthly)
 *   - Judge / LLM error  → `failed` (retry on the channel's curve)
 *   - Unexpected error   → `failed`
 *
 * Nothing here is surfaced to the user. A grade that never lands leaves
 * a gap in a reporting chart and nothing else, so there is no status to
 * flip and no failure state to render. That is a deliberate step up from
 * the old behavior, where a failed grade was swallowed with no retry.
 */
import type { CandidateGradingOutboxRow } from '@server/db/models/CandidateGradingOutbox.js'
import type { Transport, DispatchOutcome } from '@server/application/outbox/index.js'
import { CANDIDATE_GRADING_TRANSPORT_NAME } from '@server/domain/candidateTests/candidateGradingOutboxRepository.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { canSignNotes } from '@server/infrastructure/auth/deploymentNote.js'
import { billingFor } from '@server/infrastructure/llm/index.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
// PlanError from its own module (not planCapacity.js) so this transport
// doesn't pull the plan-capacity Mongoose model chain into its graph.
import {
  scoreCandidatePasses,
  persistCandidateScores,
  accountGradingTracker,
} from './proposalScoring.js'
import type { CandidateGradingPayload } from './gradingEnqueue.js'
import { REMOVED_BEFORE_SAVE_BY } from '@server/infrastructure/bi/index.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'
import { collectProposalRecords } from '@server/application/telemetry/collect.js'

const log = (level: 'info' | 'warn' | 'error' | 'debug', msg: string): void =>
  console[level === 'info' ? 'log' : level](msg)

/**
 * Is this payload usable? Checked rather than trusted because the row
 * outlives the build that wrote it: a payload from an older deploy, a
 * hand edit, or a partial write must fail as terminal rather than throw
 * somewhere deeper where the dispatcher would read it as retryable.
 *
 * The element types and the two length contracts are checked, not just
 * the container shapes. Both contracts are positional, and both fail
 * silently rather than loudly when they are broken:
 *
 *   - `refined` against `refinedSourceOrdinals` is the alignment
 *     `refineCandidates` produces. `scoreCandidatePasses` catches a
 *     mismatch, but by then it has already spent the proposer pass and
 *     it responds by dropping the refiner pass, so half the grade
 *     vanishes with a warning nobody reads.
 *   - `candidateIds` against `refinedSourceOrdinals` is what
 *     `persistCandidateScores` walks in lockstep to map ordinal to id.
 *     A short list leaves those rows with a null `candidateTestId`, so
 *     they exist but join to nothing, which reads downstream as "this
 *     candidate was never graded".
 *
 * The upsert returns exactly one id per candidate it was given, matched
 * or inserted, so equal lengths is the real invariant and not a
 * convenient assumption.
 *
 * Exported for tests, so the proposal's tests can hand it the payload they
 * queue and catch the two sides drifting apart.
 */
export function readPayload(raw: unknown): CandidateGradingPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Partial<CandidateGradingPayload>
  if (typeof p.filename !== 'string' || typeof p.extractedText !== 'string') return null
  if (typeof p.proposerModel !== 'string' || typeof p.refinerModel !== 'string') return null
  // Optional: older rows lack it.
  if (p.refinerUsed !== undefined && typeof p.refinerUsed !== 'boolean') return null
  if (!Array.isArray(p.kept) || p.kept.length === 0) return null
  if (!Array.isArray(p.refined)) return null
  if (!Array.isArray(p.refinedSourceOrdinals) || !Array.isArray(p.candidateIds)) return null
  // An ordinal indexes `kept`, so anything that is not a whole number in
  // range would build a lookup that silently matches nothing.
  const ordinalsOk = p.refinedSourceOrdinals.every(
    o => Number.isInteger(o) && o >= 0 && o < p.kept!.length,
  )
  if (!ordinalsOk) return null
  // Optional (older rows lack it), but when present it is ordinals into
  // `kept` like the list above.
  if (
    p.refinerKeptOrdinals !== undefined &&
    !(Array.isArray(p.refinerKeptOrdinals) &&
      p.refinerKeptOrdinals.every(o => Number.isInteger(o) && o >= 0 && o < p.kept!.length))
  ) return null
  // Optional too. Each entry names an ordinal into `kept` and one of
  // the listed steps: the duplicate check is never listed.
  if (
    p.removedBeforeSave !== undefined &&
    !(Array.isArray(p.removedBeforeSave) &&
      p.removedBeforeSave.every(r =>
        !!r && typeof r === 'object' &&
        Number.isInteger(r.ordinal) && r.ordinal >= 0 && r.ordinal < p.kept!.length &&
        (REMOVED_BEFORE_SAVE_BY as readonly string[]).includes(r.by) &&
        (r.reason === undefined || typeof r.reason === 'string')))
  ) return null
  if (!p.candidateIds.every(id => typeof id === 'string' && id.length > 0)) return null
  if (p.refined.length !== p.refinedSourceOrdinals.length) return null
  if (p.candidateIds.length !== p.refinedSourceOrdinals.length) return null
  return p as CandidateGradingPayload
}

export const candidateGradingTransport: Transport<CandidateGradingOutboxRow> = {
  name: CANDIDATE_GRADING_TRANSPORT_NAME,
  async dispatch(row: CandidateGradingOutboxRow): Promise<DispatchOutcome> {
    const { workspaceId, applicationId, proposalId, triggeredByUserId } = row

    const payload = readPayload(row.payload)
    if (!payload) {
      return { kind: 'dead', reason: `grading payload unusable for proposal ${proposalId}` }
    }

    // Org resolution is best-effort, exactly as it is on the proposing
    // side: a lookup hiccup must not strand the grade, and a workspace
    // with no org (dev / self-host) simply skips both the gate and the
    // accounting.
    let orgId: string | null = null
    try {
      orgId = await getOrgIdForWorkspace(workspaceId)
    } catch (orgErr) {
      log('warn',
        `[candidateGrading] failed to resolve org for workspace=${workspaceId} ` +
          `(skipping AI-credit gate): ${orgErr instanceof Error ? orgErr.message : String(orgErr)}`,
      )
    }
    // Who pays is not best-effort. On a server that signs notes, a grade
    // with no organization would be charged to the server's own account, so
    // it is a retryable failure instead, exactly as on the proposing side.
    // Unchanged on a server that signs no notes: it pays every call with its
    // own key, so `billingFor` bills the install there.
    if (!orgId && (await canSignNotes('call'))) {
      return {
        kind: 'failed',
        reason:
          'Could not work out which organization this proposal belongs to, so grading it '
          + 'could not be charged to anyone. This will be retried.',
      }
    }
    const billing = billingFor(orgId)
    if (orgId) {
      try {
        await entitlement().requireCredits(orgId)
      } catch (creditErr) {
        // `failed`, not `dead`: credits return on the monthly reset or a
        // top-up, and a later retry grades normally. Same call the
        // proposing transport makes for the same reason.
        if (creditErr instanceof PlanError) {
          return { kind: 'failed', reason: creditErr.message }
        }
        throw creditErr
      }
    }

    const orgAgentModels = await entitlement().allowedModelsForWorkspace(workspaceId)
    const scorerTracker = new TokenTracker()
    // No model made the second pass when no refiner read the tests, so none
    // is credited with it, on the rows or in telemetry.
    const refinerModel = payload.refinerUsed === false ? undefined : payload.refinerModel

    let graded: Awaited<ReturnType<typeof scoreCandidatePasses>> | undefined
    let gradeError: unknown
    try {
      graded = await scoreCandidatePasses({
        proposalId,
        billing,
        scope: { workspaceId, applicationId },
        filename: payload.filename,
        extractedText: payload.extractedText,
        kept: payload.kept,
        refined: payload.refined,
        refinedSourceOrdinals: payload.refinedSourceOrdinals,
        orgAgentModels,
        proposerModel: payload.proposerModel,
        ...(refinerModel !== undefined ? { refinerModel } : {}),
        scorerUsageSink: scorerTracker.asUsageSink(),
        log,
      })
    } catch (gradeErr) {
      gradeError = gradeErr
    }

    // Account whatever the judge actually spent, even when it produced no
    // usable scores or threw: the model calls happened and cost real
    // money, and both passes have settled by now. Once
    // per EXECUTION, which is what the out-of-run path's deliberate lack
    // of an idempotency key means: a retry makes new calls, so it bills
    // again rather than being deduplicated away.
    try {
      await accountGradingTracker({
        orgId,
        ...(triggeredByUserId !== undefined ? { userId: triggeredByUserId } : {}),
        scorer: scorerTracker,
        log,
      })
    } catch (acctErr) {
      log('warn',
        `[candidateGrading] usage accounting failed for proposal=${proposalId}: ` +
          `${acctErr instanceof Error ? acctErr.message : String(acctErr)}`,
      )
    }

    if (gradeError !== undefined) {
      return {
        kind: 'failed',
        reason: gradeError instanceof Error ? gradeError.message : String(gradeError),
      }
    }

    // No scores is a settled outcome, not a failure. The judge is allowed
    // to return nothing (it is disabled, or it missed its tool call on
    // every attempt), and retrying a grade that produced nothing would
    // spend again for the same likely result.
    if (!graded) return { kind: 'sent' }

    // `persistCandidateScores` swallows its own write errors by design, so
    // this cannot turn a spent grade into a retry that spends again.
    await persistCandidateScores({
      records: graded.records,
      refinedSourceOrdinals: graded.refinedSourceOrdinals,
      candidateIds: payload.candidateIds,
      passUsage: payload.passUsage,
      ...(payload.removedBeforeSave !== undefined
        ? { notSaved: { removedBeforeSave: payload.removedBeforeSave, refinerKeptOrdinals: payload.refinerKeptOrdinals ?? [] } }
        : {}),
      log,
    })

    // Here, after the scores are saved, because this is the one place that
    // holds both the grades and each pass's spend. The grading row was
    // queued the moment the proposal finished, so its creation time is
    // when the proposal was made.
    try {
      await collectProposalRecords({
        proposalId,
        proposedAt: row.createdAt ?? new Date(),
        grades: graded.records,
        // What the refiner kept, not what survived the later duplicate
        // drop. A grade queued before the field existed falls back to the
        // filtered list, which can only under-count survivors.
        refinerKeptOrdinals: payload.refinerKeptOrdinals ?? graded.refinedSourceOrdinals,
        judge: graded.judge,
        proposerModel: payload.proposerModel,
        ...(refinerModel !== undefined ? { refinerModel } : {}),
        passUsage: payload.passUsage,
      })
    } catch (telemetryErr) {
      log('warn',
        `[candidateGrading] telemetry queue failed for proposal=${proposalId}: ` +
          `${telemetryErr instanceof Error ? telemetryErr.message : String(telemetryErr)}`,
      )
    }

    return { kind: 'sent' }
  },
}
