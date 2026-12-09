/**
 * Everything about grading a proposal.
 *
 * Both proposing paths (reference-doc and imported-issue) grade the same
 * way, so the work lives here rather than being copied into each
 * transport:
 *
 *   1. `scoreCandidatePasses` — the judge call itself. Grades both passes
 *      and builds the score records. Moved here from `proposeCandidates`
 *      because grading no longer happens inside the proposal:
 *      it runs afterwards, on its own queue, once the candidates are
 *      already saved and the user can already see them.
 *   2. `persistCandidateScores` — write those rows, stamping each
 *      survivor's `candidateTestId` from the upsert's authoritative id
 *      list. The candidate ordinal is the pairing key; a candidate that
 *      was not saved keeps `candidateTestId: null`, and `notSavedBy` says
 *      which step stopped it: the refiner, the one-step rule, the
 *      duplicate check, or a part a person unticked.
 *   3. `accountProposalTrackers` — roll the PROPOSAL's two token trackers
 *      into `OrgUsage` under their own sources, the proposer's generation
 *      under `'proposer'` and the refiner's under `'refiner'`. An earlier
 *      version used one shared tracker that lumped everything under
 *      `'proposer'` in the Cost tab's by-run view.
 *
 *      The auditor's spend is NOT accounted here any more. It is spent by
 *      the grading job, in a different process tick, from a tracker this
 *      module never sees, so the grading transport accounts it through
 *      the same `recordOutOfRunSpend` helper. Leaving it here would have
 *      billed a tracker that never saw a call.
 */
import type { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { getMetricsRepository, type CandidateScoreInput } from '@server/infrastructure/bi/index.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { CallBilling } from '@server/infrastructure/llm/index.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { AGENT_CAPABILITY_REQUIREMENTS } from '@server/application/agents/agentCapabilityRequirements.js'
import { inputRoomChars } from '@server/application/agents/getModelCapabilities.js'
import {
  auditCandidates,
  candidateJudgePromptLength,
  CANDIDATE_AUDIT_SCHEMA_VERSION,
} from '@server/application/agents/auditor/stages/proposer.js'
import { judgeSource, renderCandidate, type CandidateJudgeItem } from '@server/application/agents/auditor/stages/proposer.prompt.js'
import type { CandidateNotSavedBy } from '@server/db/biModels/CandidateScore.js'
import type { ProposedCandidateRaw, RemovedBeforeSave } from './proposeCandidates.js'
import { sourceTextLimit } from './sourceText.js'
import { entitlement } from '@server/application/entitlement/index.js'

/** What one graded proposal yields: the score rows, plus the ordinal
 * alignment `persistCandidateScores` needs to stamp ids onto them.
 *
 * Its own type rather than a slice of `ProposeCandidatesResult`, because
 * a proposal no longer produces scores. Grading is a separate
 * job that happens to be about the same proposal. */
export interface CandidateGradeResult {
  records: CandidateScoreInput[]
  refinedSourceOrdinals: number[]
  /** What graded the proposal: the auditor model it resolved, and the
   * judge prompt version per pass (absent for a pass with nothing
   * graded). The score rows do not record either, and the telemetry
   * record must say which judge and rubric gave its numbers. */
  judge: { model: string; promptVersion: { proposer?: number; refiner?: number } }
}

type Logger = (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void

/** Route a proposal's per-pass token trackers into `OrgUsage`, each under
 * its own source. Best-effort and org-gated: a null org (dev / self-host)
 * skips accounting entirely, and `recordOutOfRunSpend` swallows its own
 * errors so an accounting hiccup never fails a proposal. */
export async function accountProposalTrackers(input: {
  orgId: string | null | undefined
  userId?: string
  proposer: TokenTracker
  refiner: TokenTracker
  log?: Logger
}): Promise<void> {
  if (!input.orgId) return
  await accountTracker(input.orgId, 'proposer', input.proposer, input.userId, input.log)
  await accountTracker(input.orgId, 'refiner', input.refiner, input.userId, input.log)
}

/** Route the proposal-time semantic dedup judge's spend into `OrgUsage`
 * under its own `'dedupJudge'` source.
 *
 * Its own entry point (like `accountGradingTracker`) because the dedup runs
 * AFTER the proposer/refiner passes are already accounted — it fills its
 * tracker in a later step of the transport, so there is no single moment all
 * of them could be accounted together. Best-effort, org-gated. */
export async function accountDedupTracker(input: {
  orgId: string | null | undefined
  userId?: string
  dedupJudge: TokenTracker
  log?: Logger
}): Promise<void> {
  if (!input.orgId) return
  await accountTracker(input.orgId, 'dedupJudge', input.dedupJudge, input.userId, input.log)
}

/** Route the grading job's auditor spend into `OrgUsage`.
 *
 * Its own entry point because grading is its own job now: the tracker is
 * filled in a different process tick from the proposal's, so there is no
 * moment when all three could be accounted together. Same helper and same
 * source name as before, so the Cost tab sees no change.
 *
 * Per-EXECUTION, not per-proposal. The out-of-run path deliberately has no
 * idempotency key, on the reasoning that it accounts a transient tracker
 * exactly once at the end of the work: a retried grade makes new model
 * calls, so billing it again is correct rather than double-counting. */
export async function accountGradingTracker(input: {
  orgId: string | null | undefined
  userId?: string
  scorer: TokenTracker
  log?: Logger
}): Promise<void> {
  if (!input.orgId) return
  await accountTracker(input.orgId, 'auditor', input.scorer, input.userId, input.log)
}

/** One tracker into `OrgUsage` under one source. Shared so the source
 * names stay in a single place now that two jobs account spend. */
async function accountTracker(
  orgId: string,
  source: 'proposer' | 'refiner' | 'auditor' | 'dedupJudge',
  tokenTracker: TokenTracker,
  userId?: string,
  log?: Logger,
): Promise<void> {
  await entitlement().recordOutOfRunSpend({
    orgId,
    source,
    tokenTracker,
    ...(userId !== undefined ? { userId } : {}),
    log: (level, msg) => (log ? log(level, msg) : console[level === 'info' ? 'log' : level](msg)),
  })
}

/** The generation tokens + cost of one proposal pass (proposer or refiner),
 * for the whole proposal. `tokens` is absent when the pass
 * recorded no usage; `costCents` is null when the pass's model is unpriced —
 * an unpriced pass must NOT read as free (`TokenTracker.summarize` returns 0
 * cost for a model with no rate card). */
export interface PassUsage {
  tokens?: ArtifactTokenUsage
  costCents: number | null
}

/** Summarize one pass's token tracker into its whole-proposal tokens + cost.
 * Tokens are pricing-independent (always present if the pass ran); cost is
 * null when any of the pass's models has no rate card. */
export function summarizePassUsage(
  tracker: TokenTracker,
  pricingRows: readonly IModelPricing[],
): PassUsage {
  const summary = tracker.summarize(pricingRows)
  if (summary.perModel.length === 0) return { costCents: null }
  const tokens = summary.perModel.reduce<ArtifactTokenUsage>(
    (a, m) => ({
      promptTokens: a.promptTokens + m.promptTokens,
      completionTokens: a.completionTokens + m.completionTokens,
      totalTokens: a.totalTokens + m.totalTokens,
    }),
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  )
  const anyUnpriced = summary.perModel.some(m => m.price === null)
  return { tokens, costCents: anyUnpriced ? null : summary.totalCostCents }
}

/** Compute the proposer + refiner pass usage for a proposal. Reads the price
 * catalog once (best-effort — a read failure leaves cost null but keeps
 * tokens). Called by the transports at persist time; the result is stamped
 * onto the CandidateScore rows by `persistCandidateScores`. */
export async function computePassUsage(
  proposer: TokenTracker,
  refiner: TokenTracker,
  log?: Logger,
): Promise<{ proposer: PassUsage; refiner: PassUsage }> {
  let pricingRows: readonly IModelPricing[] = []
  try {
    pricingRows = await getMetricsRepository().listModelPricing()
  } catch (err) {
    log?.(
      'warn',
      `[candidate-cqi] price read failed; pass costs left unstamped: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return {
    proposer: summarizePassUsage(proposer, pricingRows),
    refiner: summarizePassUsage(refiner, pricingRows),
  }
}

/** Persist the CQI score records for a proposal, stamping each survivor's
 * `candidateTestId` from the upsert's id list. `refinedSourceOrdinals[k]` is
 * the source ordinal of the k-th upserted (refined) candidate, and
 * `candidateIds[k]` is that candidate's persisted id — so the map is
 * ordinal → id. A record whose ordinal is not in the map is a candidate that
 * was not saved: it keeps `candidateTestId: null`, and, when `notSaved` is
 * given, records which step removed it. Best-effort — a write
 * failure logs and never fails the proposal (the candidates are already
 * persisted by this point). */
export async function persistCandidateScores(input: {
  records: CandidateScoreInput[]
  refinedSourceOrdinals: readonly number[]
  candidateIds: readonly string[]
  /** Per-pass whole-proposal tokens + cost, stamped on each
   * candidate row of the pass. Omitted → the rows carry no tokens/cost. */
  passUsage?: { proposer: PassUsage; refiner: PassUsage }
  /** What the proposal removed before the save, and what the refiner and
   * the one-step rule let through. Omitted for a grade queued
   * before these were carried: its rows then record no reason. */
  notSaved?: {
    removedBeforeSave: readonly RemovedBeforeSave[]
    refinerKeptOrdinals: readonly number[]
  }
  log?: Logger
}): Promise<void> {
  if (input.records.length === 0) return
  const idByOrdinal = new Map<number, string>()
  input.refinedSourceOrdinals.forEach((ordinal, k) => {
    const id = input.candidateIds[k]
    if (id !== undefined) idByOrdinal.set(ordinal, id)
  })
  const notSavedByOrdinal = input.notSaved
    ? notSavedSteps({ ...input.notSaved, savedOrdinals: [...idByOrdinal.keys()] })
    : new Map<number, NotSavedStep>()
  const stamped: CandidateScoreInput[] = input.records.map(r => {
    const usage = input.passUsage?.[r.pass]
    const notSaved = notSavedByOrdinal.get(r.candidateOrdinal)
    return {
      ...r,
      candidateTestId: idByOrdinal.get(r.candidateOrdinal) ?? null,
      ...(notSaved ? { notSavedBy: notSaved.by } : {}),
      ...(notSaved?.reason ? { notSavedReason: notSaved.reason } : {}),
      // Stamp the pass's whole-proposal tokens + cost
      // (repeated on every candidate row of the pass; divided at read time).
      // costCents may be null (unpriced); tokens absent when no usage recorded.
      ...(usage?.tokens !== undefined ? { proposalPassTokens: usage.tokens } : {}),
      ...(usage !== undefined ? { proposalPassCostCents: usage.costCents } : {}),
    }
  })
  try {
    await getMetricsRepository().writeCandidateScores(stamped)
  } catch (err) {
    input.log?.(
      'error',
      `[candidate-cqi] score write failed (${stamped.length} row(s)): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Why one test was not saved: the step, and the refiner's reason when it
 * gave one. */
export interface NotSavedStep {
  by: CandidateNotSavedBy
  reason?: string
}

/**
 * Which step stopped each unsaved test from being saved. Pure,
 * exported for its own test.
 *
 * A saved test gets nothing, whatever the lists say: having an id is the
 * last word. Otherwise a listed removal names its own step: the refiner
 * and the one-step rule, or a part unticked after the read began. A test
 * the refiner kept that is in no list and has no id went to the duplicate
 * check, the only step that is never listed. A test in none of the lists
 * gets nothing rather than a guess.
 */
export function notSavedSteps(input: {
  removedBeforeSave: readonly RemovedBeforeSave[]
  refinerKeptOrdinals: readonly number[]
  savedOrdinals: readonly number[]
}): Map<number, NotSavedStep> {
  const saved = new Set(input.savedOrdinals)
  const steps = new Map<number, NotSavedStep>()
  for (const r of input.removedBeforeSave) {
    if (saved.has(r.ordinal) || steps.has(r.ordinal)) continue
    steps.set(r.ordinal, { by: r.by, ...(r.reason ? { reason: r.reason } : {}) })
  }
  for (const ordinal of input.refinerKeptOrdinals) {
    if (saved.has(ordinal) || steps.has(ordinal)) continue
    steps.set(ordinal, { by: 'duplicate' })
  }
  return steps
}

/** Char cap for a candidate's rendered description in the judge prompt —
 * keeps a verbose description from crowding out the doc context. */
const CANDIDATE_DESCRIPTION_MAX = 500

/** Map a proposed candidate + its ordinal into the judge's item shape.
 * Ordinal is the index into the pre-refine (`kept`) set — the stable key
 * the judge echoes back and the pairing key across passes. */
function toJudgeItem(c: ProposedCandidateRaw, ordinal: number): CandidateJudgeItem {
  return {
    ordinal,
    name: c.name,
    intent: c.intent,
    description:
      c.description.length > CANDIDATE_DESCRIPTION_MAX
        ? c.description.slice(0, CANDIDATE_DESCRIPTION_MAX)
        : c.description,
    ...(c.preconditions ? { preconditions: c.preconditions } : {}),
    ...(c.steps
      ? { steps: c.steps.map(s => ({ ...(s.perform !== undefined ? { perform: s.perform } : {}), expect: s.expect })) }
      : {}),
    ...(c.sourceSectionTitle ? { sourceSectionTitle: c.sourceSectionTitle } : {}),
  }
}

/** The second pass when the first one's grades cover all of it. */
const NOTHING_GRADED: Awaited<ReturnType<typeof auditCandidates>> = { scores: [] }

/** Grade both proposal passes and build the CQI score records. The
 * proposer pass grades the raw `kept` set (ordinal = index); the refiner
 * pass covers the `refined` set (ordinal = its source index in `kept`, so a
 * survivor's two rows pair up and a dropped candidate still has a raw row).
 *
 * A test the judge would read the same after the refiner as before is graded
 * once: the refiner pass gets a row of its own with that grade, marked
 * `sameGrade`. Graded twice, the two grades differ only by how steady the
 * judge is, which would read as the refiner's doing. Decided by what the
 * judge is shown, for every source: whether no refiner ran, its call failed,
 * or it left the test alone.
 *
 * The CQI scorer IS the auditor, so it resolves the `'auditor'` model and
 * its spend flows through `scorerUsageSink` (accounted under `'auditor'`).
 * Records carry no `candidateTestId` — the transport stamps it. */
export async function scoreCandidatePasses(input: {
  proposalId: string
  /** Who pays for the scorer's calls: the proposal's organization. */
  billing: CallBilling
  scope: { workspaceId: string; applicationId?: string; variantId?: string }
  filename: string
  extractedText: string
  kept: readonly ProposedCandidateRaw[]
  refined: readonly ProposedCandidateRaw[]
  refinedSourceOrdinals: readonly number[]
  orgAgentModels?: IAgentModelDefaults
  proposerModel: string
  /** Absent when no refiner read the tests. */
  refinerModel?: string
  scorerUsageSink?: LlmUsageSink
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
}): Promise<CandidateGradeResult | undefined> {
  const auditorConfig = resolveAgentConfig('auditor', { agentConfig: undefined }, input.orgAgentModels)
  const model = auditorConfig.model
  const temperature = auditorConfig.temperature ?? 0.0

  const rawItems = input.kept.map((c, i) => toJudgeItem(c, i))
  // `refinedSourceOrdinals` is a hard alignment contract from
  // `refineCandidates` (one ordinal per survivor, in order). If it is ever
  // misaligned, silently falling back to the refined index would key a
  // refined score to the WRONG raw candidate and corrupt the pairing +
  // `candidateTestId` stamping — so skip the refiner pass entirely instead.
  const refinedAligned = input.refined.length === input.refinedSourceOrdinals.length
  if (!refinedAligned) {
    console.warn(
      `[candidate-cqi] refinedSourceOrdinals misaligned ` +
        `(${input.refinedSourceOrdinals.length} vs ${input.refined.length}) — skipping refiner-pass scoring`,
    )
  }
  const refinedItems = refinedAligned
    ? input.refined.map((c, k) => toJudgeItem(c, input.refinedSourceOrdinals[k]!))
    : []
  const unchanged = new Set(
    refinedItems
      .filter(item => rawItems[item.ordinal] && renderCandidate(item) === renderCandidate(rawItems[item.ordinal]!))
      .map(item => item.ordinal),
  )

  const changedItems = refinedItems.filter(item => !unchanged.has(item.ordinal))

  // What the proposal was given, as much of it as the judge's model has room
  // for and the most any call is given. Sized once, beside the longer of the
  // two lists of tests, so one excerpt fits both.
  const room = await inputRoomChars(model, AGENT_CAPABILITY_REQUIREMENTS.auditor.bar.minContextTokens)
  const beside = Math.max(...await Promise.all([rawItems, changedItems].map(candidates =>
    candidateJudgePromptLength({ filename: input.filename, candidates, ...(input.log ? { log: input.log } : {}) }))))
  const sourceMaxChars = Math.max(0, sourceTextLimit(room, beside))
  const sourceTooLong = judgeSource(input.extractedText, sourceMaxChars).cut

  // Both passes settle before this returns or throws: they record into one
  // sink, and the caller accounts it once afterwards. With `Promise.all`, a
  // pass that rejected would hand control back while the other was still
  // spending, and that spend would land after the accounting.
  const settled = await Promise.allSettled([
    auditCandidates({
      candidates: rawItems,
      pass: 'proposer',
      filename: input.filename,
      extractedText: input.extractedText,
      sourceMaxChars,
      traceId: input.proposalId,
      billing: input.billing,
      model,
      temperature,
      ...(input.scorerUsageSink ? { usageSink: input.scorerUsageSink } : {}),
      ...(input.log ? { log: input.log } : {}),
    }),
    changedItems.length === 0 ? NOTHING_GRADED : auditCandidates({
      candidates: changedItems,
      pass: 'refiner',
      filename: input.filename,
      extractedText: input.extractedText,
      sourceMaxChars,
      traceId: input.proposalId,
      billing: input.billing,
      model,
      temperature,
      ...(input.scorerUsageSink ? { usageSink: input.scorerUsageSink } : {}),
      ...(input.log ? { log: input.log } : {}),
    }),
  ])
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
  const [rawAudit, refinedAudit] = settled.map(r => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof auditCandidates>>>).value) as [
    Awaited<ReturnType<typeof auditCandidates>>,
    Awaited<ReturnType<typeof auditCandidates>>,
  ]

  const records: CandidateScoreInput[] = []
  const push = (
    scores: Awaited<ReturnType<typeof auditCandidates>>['scores'],
    pass: 'proposer' | 'refiner',
    producedByModel: string | undefined,
    sameGrade = false,
  ): void => {
    for (const s of scores) {
      const cand = input.kept[s.ordinal]
      if (!cand) continue
      records.push({
        proposalId: input.proposalId,
        candidateOrdinal: s.ordinal,
        pass,
        workspaceId: input.scope.workspaceId,
        ...(input.scope.applicationId !== undefined ? { applicationId: input.scope.applicationId } : {}),
        ...(input.scope.variantId !== undefined ? { variantId: input.scope.variantId } : {}),
        candidateName: cand.name,
        intent: cand.intent,
        ...(producedByModel !== undefined ? { producedByModel } : {}),
        ...(sameGrade ? { sameGrade: true as const } : {}),
        ...(sourceTooLong ? { sourceTooLong: true as const } : {}),
        evidence: s.evidence,
        // A not-graded pass is saved with its evidence and no scores, so
        // nothing downstream can read it as a real 0.
        ...(s.notGraded
          ? { notGraded: true as const }
          : { requirementsFidelity: s.requirementsFidelity, testability: s.testability, cqi: s.cqi }),
        schemaVersion: CANDIDATE_AUDIT_SCHEMA_VERSION,
      })
    }
  }
  push(rawAudit.scores, 'proposer', input.proposerModel)
  push(refinedAudit.scores, 'refiner', input.refinerModel)
  const shared = rawAudit.scores.filter(s => unchanged.has(s.ordinal))
  push(shared, 'refiner', input.refinerModel, true)
  // The prompt the second pass's grades came from: its own call's, the first
  // call's for a shared one. Each call reads the published prompt itself, so
  // one published in between leaves the pass with no single version to name.
  const refinerVersions = new Set([
    ...(refinedAudit.scores.length > 0 ? [refinedAudit.promptVersion] : []),
    ...(shared.length > 0 ? [rawAudit.promptVersion] : []),
  ])
  const refinerPromptVersion = refinerVersions.size === 1 ? [...refinerVersions][0] : undefined

  if (records.length === 0) return undefined
  return {
    records,
    refinedSourceOrdinals: [...input.refinedSourceOrdinals],
    judge: {
      model,
      promptVersion: {
        ...(rawAudit.promptVersion !== undefined ? { proposer: rawAudit.promptVersion } : {}),
        ...(refinerPromptVersion !== undefined ? { refiner: refinerPromptVersion } : {}),
      },
    },
  }
}
