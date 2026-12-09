/**
 * Candidate-proposer outbox transport.
 *
 * Bridges the generic outbox dispatcher (`application/outbox/`) and
 * the proposer LLM job (`proposeCandidates.ts`). One transport, one
 * registered name (`'candidate-proposer'`); the dispatcher's
 * `getTransport(row.transport)` lookup binds to it.
 *
 * A document is read in ROUNDS, one round per run of the job: each run
 * holds the job's claim for one round only, so a long document never
 * outlives the claim. Per run (called by the dispatcher with one
 * `CandidateProposalOutboxRow`):
 *
 *   1. Look up the ref doc. Missing → terminal `dead` (deleted between
 *      enqueue and dispatch).
 *   2. Mark it `extracting`; run the org and AI-credit gates.
 *   3. Carry on from the document's `readProgress`, or start a read:
 *      fix the parts it will write tests for (saved parts for unchanged
 *      text, else the document's structure, else one titles-only model
 *      call) and save them with the progress. A start that called the
 *      model returns `continue`, giving the first round a run of its own.
 *   4. One round: `proposeCandidates` with the whole document and part
 *      list, writing tests for the next few parts only. Embed, dedupe,
 *      save the tests on their parts, queue that round's grading. A round
 *      of existing tests holds as many as fit in the model with all their
 *      code, and one whose test file can't fit makes no call.
 *   5. Parts remain → save progress and return `continue` (the
 *      dispatcher requeues the row at once, tries reset). Last round →
 *      settle the kept tests' source check and mark the document read
 *      (`done`, progress cleared), and return `sent`.
 *
 * Failure mapping:
 *
 *   - Ref doc missing                       → `dead` (terminal)
 *   - LLM rate limit / 429                  → `failed` (retry; the
 *                                              channel's backoff
 *                                              schedule applies)
 *   - Provider refusal it will repeat       → `dead` (terminal; a
 *     (400 / 401 / 403 / 404)                  retry gets the same
 *                                              answer)
 *   - LLM schema-validation failure         → `failed` (retry;
 *                                              transient LLM
 *                                              behavior; converges
 *                                              to `dead` via
 *                                              MAX_DELIVERY_ATTEMPTS)
 *   - Unexpected error                      → `failed` (retry per
 *                                              channel curve)
 *
 * What the document shows on failure: the dispatcher never calls back
 * when it gives up on a row, so the transport settles the document
 * itself (`failRead`), from the row's try count. A try that will be
 * repeated shows `retrying`, with when; the last try, or a failure a
 * retry can't fix, shows `failed`. Every failure saves a kind the screen
 * words, and the whole read runs inside one failure boundary, so no
 * failure leaves the document at `extracting`. A document read gets
 * `CANDIDATE_PROPOSER_MAX_ATTEMPTS` (2) tries.
 */
import {
  upsertProposedCandidates,
  tryEmbedCandidate,
  markSeenInSource,
  settleSourceCheck,
  listReferencedPartIds,
  type CandidateSourceKey,
  type ProposedCandidateInput,
  type CandidateTestStep,
} from '@server/domain/candidateTests/index.js'
import {
  findReferenceDoc,
  setReferenceDocExtractionStatus,
  markReferenceDocExtracted,
  saveReferenceDocParts,
  checkReferenceDocText,
  saveReferenceDocReadProgress,
  saveExistingTestReadResults,
  addSplitPart,
  type PartToSave,
} from '@server/domain/applications/applicationRepository.js'
import { listReferenceDocFiles } from '@server/domain/applications/referenceDocFiles.js'
import { CODE_TOO_LONG_REASON, existingTestsRoundSource, firstNotSaved, roundConfigText, roundFrameLength, type PartChecks } from './existingTests.js'
import { sourceTextLimit } from './sourceText.js'
// From the model module, not the repository: transport tests mock the
// repository whole, and this is a plain function, not a read or write.
import type {
  ExtractionFailureKind,
  IReferenceDocPart,
  IReferenceDocReadProgress,
} from '@server/db/models/Application.js'
import type { CandidateProposalOutboxRow } from '@server/db/models/CandidateProposalOutbox.js'
import type {
  Transport,
  DispatchOutcome,
} from '@server/application/outbox/index.js'
import { resolveDocumentParts, signedOutPartId } from '@server/domain/applications/documentParts.js'
import { AGENT_CAPABILITY_REQUIREMENTS } from '@server/application/agents/agentCapabilityRequirements.js'
import { inputRoomChars } from '@server/application/agents/getModelCapabilities.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import {
  proposeCandidates,
  proposeDocumentParts,
  PartAssignmentError,
  type FoundPart,
  type ProposedCandidateRaw,
  type RoundSplits,
} from './proposeCandidates.js'
import { existingTestsPromptLength, PROPOSER_VERSION } from './proposerPrompt.js'
import {
  isPermanentModelError,
  classifyModelFailure,
  ModelSpendingRefusedError,
} from '@server/infrastructure/llm/index.js'
import { isSpendingRefusal } from '@server/application/entitlement/refusal.js'
import { canSignNotes } from '@server/infrastructure/auth/deploymentNote.js'
import { billingFor, type CallBilling } from '@server/infrastructure/llm/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { accountProposalTrackers, accountDedupTracker, computePassUsage } from './proposalScoring.js'
import { dedupeProposalBatch } from './proposalDedup.js'
import { buildGradingPayload, enqueueGradingForProposal } from './gradingEnqueue.js'
// PlanError from its own module (not planCapacity.js) so this transport
// doesn't pull the plan-capacity Mongoose model chain into its graph.
import {
  CANDIDATE_PROPOSER_TRANSPORT_NAME,
  CANDIDATE_PROPOSER_MAX_ATTEMPTS,
  CANDIDATE_PROPOSER_RETRY_SECONDS,
} from '@server/domain/candidateTests/candidateProposalOutboxRepository.js'
import type { TestIntent } from '@server/db/models/TestPlan.js'
import { LEASE_DURATION_MS } from '@server/domain/outbox/index.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'

/** The kinds a document suggests when it has no per-document override:
 * all three. This is the one home for the default; the resolution
 * `doc.proposerIntents ?? DEFAULT_PROPOSER_INTENTS` lives at the proposer
 * call below, and the frontend mirrors it as `DEFAULT_KINDS`.
 *
 * It used to be Positive only. A document that states its own error cases
 * and limits then lost them: the read asked for positive tests only and
 * threw the rest away, so a document made only of such cases said "No tests
 * found". With every kind allowed, `buildIntentRestriction` sends no line
 * and `applyIntentFilter` keeps everything. What stops made-up negatives is
 * the prompt's own rules against inventing scenarios, not this filter. */
export const DEFAULT_PROPOSER_INTENTS: readonly TestIntent[] = ['happy-path', 'negative', 'edge-case']

/** Concrete transport instance registered under the dispatcher.
 * Exported so the dispatcher boot wiring can grab it; not intended
 * to be called from anywhere else (use the outbox repo's
 * `enqueueCandidateProposal` to start a job, not `dispatch`
 * directly). */
export const candidateProposerTransport: Transport<CandidateProposalOutboxRow> = {
  name: CANDIDATE_PROPOSER_TRANSPORT_NAME,
  /** Every failure ends here or in a `failRead` inside `readDocument`, so
   * the document never stays at "extracting" after its job gave up. An
   * error thrown anywhere in the read (the model lookup, an unexpected
   * write) used to reach the dispatcher, which settles the job without
   * touching the document. */
  async dispatch(row: CandidateProposalOutboxRow): Promise<DispatchOutcome> {
    try {
      return await readDocument(row)
    } catch (err) {
      // Through the same settling as a round's model call, so a refusal
      // reaching here ends the read the same way and names the same kind.
      return failModelCall(row, err)
    }
  },
}

/** Read one document: the per-row flow in the module header. */
async function readDocument(row: CandidateProposalOutboxRow): Promise<DispatchOutcome> {
  const { applicationId, referenceDocId, workspaceId, triggeredByUserId } = row

  // 1. Look up the ref doc. Terminal dead if the doc was deleted
  //    between enqueue and dispatch.
  const found = await findReferenceDoc(applicationId, referenceDocId)
  if (!found) {
    return {
      kind: 'dead',
      reason: `reference doc ${referenceDocId} not found on application ${applicationId}`,
    }
  }
  // Defense-in-depth: outbox-row workspaceId should always match
  // the app's. A mismatch would mean the outbox row was enqueued
  // in error or the app got moved across workspaces (not a
  // supported operation today). Treat as dead — re-enqueuing
  // wouldn't help.
  if (found.workspaceId !== workspaceId) {
    return {
      kind: 'dead',
      reason: `workspaceId mismatch between outbox row (${workspaceId}) and application (${found.workspaceId})`,
    }
  }

  const { doc } = found

  // 2. Mark `extracting` so the UI shows in-flight status. Fire-
  //    and-forget on the status write itself — if it fails we
  //    still want to attempt the extraction (the worst case is
  //    the UI shows stale 'pending' while the job runs, which is
  //    a cosmetic issue rather than a correctness one).
  try {
    await setReferenceDocExtractionStatus(applicationId, referenceDocId, 'extracting')
  } catch (statusErr) {
    // Don't fail the whole job on a status-write hiccup. Log via
    // console.warn — the dispatcher doesn't take a logger.
    console.warn(
      `[candidateProposer] failed to set extractionStatus='extracting' for ` +
        `app=${applicationId} doc=${referenceDocId}:`,
      statusErr,
    )
  }

  // 2b. AI-credit gate. The proposer accrues LLM spend with
  //     no admission check today — refuse it up front when the org is
  //     out of AI credits. Resolve the org once here and reuse it for
  //     the post-call accounting below. The org lookup is best-effort
  //     (a lookup hiccup must not fail a proposal → fail OPEN on the
  //     gate, like the scanner); a workspace with no org (dev /
  //     self-host) skips the gate. The credit refusal itself is NOT
  //     best-effort: a PlanError returns `failed` (not `dead`) so the
  //     dispatcher retries on its backoff curve — when credits return
  //     (monthly reset / top-up) a later retry proposes normally,
  //     rather than dropping the doc permanently.
  let orgId: string | null = null
  try {
    orgId = await getOrgIdForWorkspace(workspaceId)
  } catch (orgErr) {
    console.warn(
      `[candidateProposer] failed to resolve org for workspace=${workspaceId} ` +
        `(skipping AI-credit gate):`,
      orgErr instanceof Error ? orgErr.message : orgErr,
    )
  }

  // The fail-open above is about ADMISSION, and that is all it was ever
  // about: a lookup hiccup should not refuse a proposal. The same value
  // now also decides WHO PAYS, and on a deployment that signs, no
  // organization means the note names nobody and the call falls back to this
  // install's own credential. A transient lookup failure would then charge
  // us for a customer's proposal, silently and with nothing failing.
  //
  // So on a signing deployment an unresolved organization is a retryable
  // failure rather than a fallback. `failed` rather than `dead` on purpose:
  // the dispatcher retries on its backoff curve, and a lookup that hiccups
  // usually succeeds on the next pass.
  //
  // Nothing changes on an install that does not sign, which is every install
  // we do not run: there is no note, no organization is carried, and the
  // gate fails open exactly as it always has.
  if (!orgId && (await canSignNotes('call'))) {
    const reason =
      'Could not work out which organization this document belongs to, so its AI usage '
      + 'could not be attributed. This will be retried.'
    return failRead(row, { kind: 'failed', reason }, 'other')
  }
  if (orgId) {
    try {
      await entitlement().requireCredits(orgId)
    } catch (creditErr) {
      // A refusal is worded by its reason: an unconfirmed email or an
      // unfinished payment is not "out of credits". Still `failed`, so a
      // reset or a top-up recovers on the backoff without a person.
      if (isSpendingRefusal(creditErr)) {
        const why = creditErr.detail?.reason
        return failRead(
          row,
          { kind: 'failed', reason: creditErr.message },
          refusalFailureKind(typeof why === 'string' ? why : undefined),
        )
      }
      if (creditErr instanceof PlanError) {
        return failRead(row, { kind: 'failed', reason: creditErr.message }, 'out-of-credits')
      }
      throw creditErr
    }
  }

  // 3. Resolve the org's model tier from the row's workspaceId so
  //    the proposer honors per-org/plan model selection, same as in-run
  //    agents — the shared boundary seam.
  const orgAgentModels = await entitlement().allowedModelsForWorkspace(workspaceId)
  const log = (level: 'info' | 'warn' | 'error' | 'debug', msg: string) =>
    console[level === 'info' ? 'log' : level](msg)
  // Safe to decide here: on a signing server, a missing organization has
  // already returned a retryable failure above, so `billingFor` only bills
  // the install where no note is ever sent.
  const ctx: ReadContext = { row, orgId, billing: billingFor(orgId), orgAgentModels, log }

  // 4. Carry on from where an earlier run of this read stopped, or start.
  //    Progress belongs to the text it began on; a changed document
  //    starts again from its first part.
  const saved = doc.readProgress
  const titlesById = new Map((doc.parts ?? []).map(p => [p.id, p.title]))
  const resumable = saved
    && saved.contentHash === doc.contentHash
    && saved.partIds.every(id => titlesById.has(id))
    && (saved.partIds.length > 0 || saved.partsDone === 0)
  let progress: IReferenceDocReadProgress
  let titles: string[]
  if (resumable && saved.partIds.length > 0) {
    progress = saved
    titles = saved.partIds.map(id => titlesById.get(id)!)
  } else {
    const started = await startRead(ctx, doc)
    if (started.kind === 'stop') return started.outcome
    // Nothing to write tests for: the read is done. Continuing would only
    // start the search for parts again, and pay for it, every run.
    if (started.progress.partIds.length === 0) return finishRead(ctx, started.progress)
    // The parts took a model call of their own; the first round gets a
    // run (and a claim) of its own too.
    if (started.calledModel) return { kind: 'continue' }
    progress = started.progress
    titles = started.titles
  }

  // 5. One round: tests for the next few parts.
  return readRound(ctx, doc, found, progress, titles)
}

/** What every step of one read needs. */
interface ReadContext {
  row: CandidateProposalOutboxRow
  orgId: string | null
  /** Who pays for this read's model calls, decided once from `orgId`. */
  billing: CallBilling
  orgAgentModels: Awaited<ReturnType<ReturnType<typeof entitlement>['allowedModelsForWorkspace']>>
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
}

/** How many parts one round writes tests for. A round's answer must fit
 * the space a model call can count on for its answer, and on the USPTO
 * "Search overview" PDF one round of 11 parts needed 10,000 to 20,000
 * tokens. `PROPOSER_PARTS_PER_ROUND` sets it; see `.env.example`. */
export function resolvePartsPerRound(): number {
  const raw = Number.parseInt(process.env.PROPOSER_PARTS_PER_ROUND ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PARTS_PER_ROUND
}
const DEFAULT_PARTS_PER_ROUND = 6

/** The most parts per round for a document of existing tests. Each part
 * carries a test file and the helpers it reaches, and its answer keeps every
 * check, so a round covers fewer of them than a document's requirements.
 * `existingTestsRoundSource` takes fewer when their code doesn't fit. */
const EXISTING_TESTS_PER_ROUND = 3

/** How long one run's model calls may take in all: the job's claim less
 * two minutes, kept for embedding, the duplicate check and saving. A
 * round makes up to three calls (the proposal, its one retry, the
 * refiner), each with its own time limit, so without a shared budget a
 * slow round could outlive the claim and a second worker would start
 * the same round. Running out counts as an empty reply: the round's
 * retry covers half as many parts. */
export const ROUND_MODEL_BUDGET_MS = LEASE_DURATION_MS - 2 * 60 * 1000

/** Start a read: fix the parts it will write tests for, in order, and
 * save that as the read's progress.
 *
 *   - Parts saved from this same text are reused as they are.
 *   - A document with structure (IDs, headings, scenarios) gets them
 *     from the structure, saved and matched to the saved copies by key.
 *   - A document with none gets them from one titles-only model call.
 *
 * The last two save the parts tied to the text, and stop the read if the
 * text changed since it began. */
async function startRead(
  ctx: ReadContext,
  doc: FoundDoc,
): Promise<
  | { kind: 'started'; progress: IReferenceDocReadProgress; titles: string[]; calledModel: boolean }
  | { kind: 'stop'; outcome: DispatchOutcome }
> {
  const { row } = ctx
  const { applicationId, referenceDocId } = row
  const partSource = resolveDocumentParts(doc)
  let ordered: IReferenceDocPart[]
  let calledModel = false
  if (partSource.kind === 'saved' || partSource.kind === 'tests') {
    ordered = partSource.parts
  } else {
    // Shown as "Finding requirements…" while the call runs.
    await saveReferenceDocReadProgress(applicationId, referenceDocId, {
      contentHash: doc.contentHash, partIds: [], partsDone: 0, roundSize: resolvePartsPerRound(),
    })
    const tracker = new TokenTracker()
    let found: FoundPart[]
    try {
      found = await proposeDocumentParts({
        abortSignal: AbortSignal.timeout(ROUND_MODEL_BUDGET_MS),
        billing: ctx.billing,
        filename: doc.filename,
        extractedText: doc.text,
        traceId: row._id,
        orgAgentModels: ctx.orgAgentModels,
        usageSink: tracker.asUsageSink(),
        log: ctx.log,
      })
    } catch (err) {
      return { kind: 'stop', outcome: await failModelCall(row, err) }
    }
    await accountSafely(ctx, { proposer: tracker })
    calledModel = true
    const toSave: PartToSave[] = found.map(p => ({ title: p.title, quote: p.quote, origin: 'model' as const }))
    const keepPartIds = await listReferencedPartIds(applicationId, referenceDocId)
    const result = await saveReferenceDocParts(applicationId, referenceDocId, toSave, { keepPartIds }, { textHash: doc.contentHash })
    if (result.kind !== 'saved') return { kind: 'stop', outcome: await stopForSave(row, result.kind) }
    // Parts this read found, in its order. A kept part no longer in the
    // document is left out: it gets no new tests.
    ordered = result.parts.filter(p => !p.missingFromSourceAt)
  }
  // A part a person unticked is not a requirement: it gets no tests.
  ordered = ordered.filter(p => !p.excluded)
  const progress: IReferenceDocReadProgress = {
    contentHash: doc.contentHash,
    partIds: ordered.map(p => p.id),
    partsDone: 0,
    // Each existing test brings its code and helpers, so fewer per round.
    roundSize: partSource.kind === 'tests' ? EXISTING_TESTS_PER_ROUND : resolvePartsPerRound(),
  }
  await saveReferenceDocReadProgress(applicationId, referenceDocId, progress)
  return { kind: 'started', progress, titles: ordered.map(p => p.title), calledModel }
}

/** Write tests for the next round of parts and save them. Returns
 * `continue` while parts remain, and finishes the read after the last.
 *
 * The model sees the whole document and the whole part list, and writes
 * tests only for this round's parts, so it keeps the full context while
 * each answer stays small. */
async function readRound(
  ctx: ReadContext,
  doc: FoundDoc,
  found: NonNullable<Awaited<ReturnType<typeof findReferenceDoc>>>,
  progress: IReferenceDocReadProgress,
  titles: string[],
): Promise<DispatchOutcome> {
  const { row, orgId, billing, orgAgentModels, log } = ctx
  const { applicationId, referenceDocId, workspaceId, triggeredByUserId } = row
  const total = progress.partIds.length
  if (total === 0 || progress.partsDone >= total) {
    return finishRead(ctx, progress)
  }
  const round = { start: progress.partsDone, end: Math.min(total, progress.partsDone + progress.roundSize) }

  // A document of existing tests gives the model this round's tests and
  // the code they reach, from its saved files, in place of its text (the
  // list of tests). The round ends where that code does.
  const existingTests = doc.contents === 'existing-tests'
  const partsById = new Map((doc.parts ?? []).map(p => [p.id, p]))
  const savedFiles = existingTests ? await listReferenceDocFiles(referenceDocId) : []
  let roundText: string = doc.text
  let codeLeftOut = new Set<string>()
  let roundChecks: ReadonlyMap<number, PartChecks> | undefined
  let configRead = false
  let splits: RoundSplits | undefined
  if (existingTests) {
    // A signed-out test a stop left without its part gets the part first,
    // with no model call: its proposed test is saved, so the split was
    // decided, and the part it came from is then its signed-in half.
    // The parts some proposed test points at, an archived one included.
    const hasTest = await listReferencedPartIds(applicationId, referenceDocId)
    for (const id of progress.partIds.slice(round.start, round.end)) {
      const part = partsById.get(id)
      if (!part?.sourceKey || !part.sourceTest || part.sourceTest.signedIn === false) continue
      const halfId = signedOutPartId(referenceDocId, part.sourceKey)
      if (!hasTest.has(halfId) || partsById.has(halfId)) continue
      await addSplitPart(applicationId, referenceDocId, id, doc.contentHash)
      partsById.set(id, { ...part, sourceTest: { ...part.sourceTest, signedIn: true } })
    }
    const asked = progress.partIds.slice(round.start, round.end).flatMap((id, k) => {
      const part = partsById.get(id)
      return part ? [{ index: round.start + k, part }] : []
    })
    // A part may be split while it has no proposed test, the first time it
    // is read. A half of one is asked for the test as it runs in its state.
    splits = {
      mayBeTwo: new Set(asked.filter(a => a.part.sourceTest && a.part.sourceTest.signedIn === undefined && !hasTest.has(a.part.id)).map(a => a.index)),
      halves: new Map(asked.flatMap(a => (a.part.sourceTest?.signedIn !== undefined ? [[a.index, a.part.sourceTest.signedIn] as const] : []))),
    }
    const model = resolveAgentConfig('proposer', { agentConfig: undefined }, orgAgentModels).model
    const room = await inputRoomChars(model, AGENT_CAPABILITY_REQUIREMENTS.proposer.bar.minContextTokens)
    const prompt = await existingTestsPromptLength({ filename: doc.filename, fixedParts: titles, partRound: round })
    const configText = roundConfigText(savedFiles)
    const source = existingTestsRoundSource(savedFiles, asked, {
      maxChars: sourceTextLimit(room, prompt) - roundFrameLength(asked, configText, savedFiles.length, splits.mayBeTwo),
      configText,
      mayBeTwo: splits.mayBeTwo,
      ...(doc.topFolder !== undefined ? { topFolder: doc.topFolder } : {}),
    })
    configRead = configText !== ''
    roundChecks = source.checks
    round.end = asked[source.count]?.index ?? round.end
    codeLeftOut = new Set(source.codeLeftOut.map(index => progress.partIds[index]!))
    if (source.text === null) {
      return skipRound(ctx, doc, { ...progress, partsDone: round.end }, codeLeftOut)
    }
    roundText = source.text
  }

  // This round's LLM spend, one tracker per pass so each accounts
  // under its own source: proposer and refiner.
  const proposerTracker = new TokenTracker()
  const refinerTracker = new TokenTracker()
  const dedupTracker = new TokenTracker()
  // One accounting point, after every step that records into these
  // trackers has settled, whether the round succeeds, fails or throws.
  // Accounting earlier dropped what a later step spent, and accounting in
  // two places counts some paths twice.
  try {
    const budget = AbortSignal.timeout(ROUND_MODEL_BUDGET_MS)
    let proposeResult: Awaited<ReturnType<typeof proposeCandidates>>
    try {
      proposeResult = await proposeCandidates({
        abortSignal: budget,
        billing,
        filename: doc.filename,
        extractedText: roundText,
        ...(existingTests ? { existingTests: true as const, ...(roundChecks ? { roundChecks, configRead } : {}), ...(splits ? { splits } : {}) } : {}),
        traceId: row._id,
        orgAgentModels,
        usageSink: proposerTracker.asUsageSink(),
        refinerUsageSink: refinerTracker.asUsageSink(),
        scope: { workspaceId, applicationId },
        log,
        // The DOCUMENT's allowed kinds, or the product
        // default (every kind). Length, not nullish: a stored `[]` must not
        // read downstream as "no restriction".
        allowedIntents: found.proposerIntents?.length
          ? found.proposerIntents
          : DEFAULT_PROPOSER_INTENTS,
        fixedParts: titles,
        partRound: round,
      })
    } catch (llmErr) {
      // Already retried once inside the proposer; another try would spend
      // more for the same answer. Both model calls completed, so their spend
      // is recorded first.
      if (llmErr instanceof PartAssignmentError) {
        const reason = llmErr.message
        return failRead(row, { kind: 'dead', reason }, 'parts-not-matched')
      }
      // An empty or cut-off answer, or a round that ran out of time, is
      // usually one that asked for too much: the next try of this round
      // covers half as many parts.
      const outOfTime = budget.aborted
      // Half of the round that failed, not of the usual size: a last round
      // of 2 parts must retry with 1, not with the 2 that half of 6 allows.
      const failedSize = round.end - round.start
      if ((outOfTime || classifyModelFailure(llmErr) === 'no-response') && failedSize > 1) {
        await saveReferenceDocReadProgress(applicationId, referenceDocId, {
          ...progress,
          roundSize: Math.max(1, Math.floor(failedSize / 2)),
        })
      }
      if (outOfTime) {
        return failRead(row, { kind: 'failed', reason: 'The round ran out of time.' }, 'no-response')
      }
      return failModelCall(row, llmErr)
    }
    // What the writing models spent, for the model comparison report. Taken
    // before the embeds below record into the proposer tracker, so another
    // model's tokens are never credited to the one that wrote the tests.
    // Only a graded proposal needs it.
    const passUsage = proposeResult.grading ? await computePassUsage(proposerTracker, refinerTracker, log) : undefined

    // Best-effort embed each proposed candidate: `pendingEmbed: true` on
    // failure, and the backfill picks up the stragglers. Metered to the
    // proposer, whose spend is accounted once below.
    const proposedInputs: ProposedCandidateInput[] = await Promise.all(
      proposeResult.output.candidates.map(async (raw): Promise<ProposedCandidateInput> => {
        const stepsText = flattenStepsForEmbedding(raw.steps)
        const embedding = await tryEmbedCandidate({ name: raw.name, description: raw.description, stepsText }, undefined, { usageSink: proposerTracker.asUsageSink() })
        return mapProposedRawToInput(raw, embedding)
      }),
    )

    // Semantic dedup of this round against the app's existing
    // candidates (earlier rounds included, since they are saved) and within
    // the round. The kept suggestions of a re-read are checked first,
    // against this document only.
    const docSource: CandidateSourceKey = { applicationId, referenceDocId }
    // Not for a document of existing tests: two tests that read the same
    // stay two proposed tests, and its parts never change, so nothing it
    // proposed is ever "no longer in the document".
    const { survivors, survivingIndices, sourceCheck } = existingTests
      ? {
        survivors: proposedInputs,
        survivingIndices: proposedInputs.map((_, i) => i),
        sourceCheck: { seenIds: [] as string[], missingIds: [] as string[] },
      }
      : await dedupeProposalBatch({
        candidates: proposedInputs,
        workspaceId,
        applicationId,
        orgAgentModels,
        usageSink: dedupTracker.asUsageSink(),
        billing,
        traceId: row._id,
        source: docSource,
        log,
      })

    // Save this round's tests, then its progress.
    try {
      // Saved before the upsert, so a crash later still leaves the matches
      // for the last round to settle.
      await markSeenInSource(sourceCheck.seenIds)
      // The parts were saved tied to this text when the read began; the
      // text must still be that text, or these tests would point at parts
      // of a document that has since changed.
      const text = await checkReferenceDocText(applicationId, referenceDocId, doc.contentHash)
      if (text !== 'current') return stopForSave(row, text)
      // A part a person unticked after this read began gets no tests. The
      // read's part list was fixed when it began, so a read carried on after
      // a stop still writes tests for it, and they are left out here.
      const excludedNow = new Set((doc.parts ?? []).filter(p => p.excluded).map(p => p.id))
      const placed = survivors.map((s, k) => {
        const outputIndex = survivingIndices[k]!
        const partIndex = proposeResult.output.candidates[outputIndex]!.partIndex
        const roundPartId = partIndex !== undefined ? progress.partIds[partIndex] : undefined
        const part = roundPartId !== undefined ? partsById.get(roundPartId) : undefined
        // An existing test's proposed test names the test it came from.
        const sourceTest = existingTests ? part?.sourceTest : undefined
        const readTest = proposeResult.readExistingTests?.[outputIndex]
        // The signed-out one of a part split this round names the part that
        // will be added for it, by its made id, so a stop before that part is
        // added leaves a test that says which part it was.
        const signedOutHalf = readTest?.split === false && part?.sourceKey !== undefined
        const sourcePartId = signedOutHalf ? signedOutPartId(referenceDocId, part!.sourceKey!) : roundPartId
        return {
          candidate: sourcePartId
            ? {
                ...s,
                sourcePartId,
                ...(sourceTest
                  ? {
                      sourceTest: {
                        file: sourceTest.file,
                        ...(sourceTest.title ? { title: sourceTest.title } : {}),
                        ...(codeLeftOut.has(roundPartId!) ? { codeLeftOut: true } : {}),
                        ...(readTest ? { checks: readTest.checks } : {}),
                        ...(readTest?.checksIncomplete ? { checksIncomplete: true } : {}),
                        ...(readTest?.signsIn !== undefined ? { signsIn: readTest.signsIn } : {}),
                      },
                    }
                  : {}),
              }
            : s,
          outputIndex,
          roundPartId,
          signedOutHalf,
          partExcluded: roundPartId !== undefined && excludedNow.has(roundPartId),
        }
      })
      // Saved in the order given: a signed-out test before the signed-in one,
      // and its part after both, so a stop leaves no part without a test.
      const saving = [...placed.filter(p => p.signedOutHalf), ...placed.filter(p => !p.signedOutHalf)].filter(p => !p.partExcluded)
      const upsertResult = await upsertProposedCandidates({
        workspaceId,
        applicationId,
        referenceDocId,
        proposerVersion: proposeResult.proposerVersion,
        // The repository writes the part on new tests only; a test this
        // round matched by its exact text keeps the part it already has.
        candidates: saving.map(p => p.candidate),
      })
      // A document of existing tests: record the parts the model couldn't
      // read, with its reasons, and clear an earlier such reason from the
      // parts that got a proposed test this time. One whose code was cut has
      // our own reason, since what it lacked is what we left out. Otherwise a
      // file the model lacked that the zip doesn't hold is named in our own
      // words. A part whose proposed test this round wrote also records whether
      // its code all fit; one that was refused, or that a person edited, keeps
      // the steps it had, so it keeps what was recorded for them.
      if (existingTests) {
        // The part for each signed-out test this round split off, now that both
        // of its tests are saved; before the reasons below, which go to it too.
        for (const p of saving.filter(s => s.signedOutHalf)) {
          await addSplitPart(applicationId, referenceDocId, p.roundPartId!, doc.contentHash)
        }
        const savedPaths = savedFiles.map(f => f.path)
        const unread = (proposeResult.unreadableParts ?? []).flatMap(u => {
          const partId = progress.partIds[u.partIndex]
          if (!partId) return []
          if (codeLeftOut.has(partId)) return [{ partId, reason: CODE_TOO_LONG_REASON }]
          const lacked = firstNotSaved(u.needs ?? [], savedPaths)
          return [lacked === null
            ? { partId, reason: u.reason }
            : { partId, reason: `It uses ${lacked}, which couldn't be found in the zip.`, missingImport: lacked }]
        })
        const read = [...new Set(saving.map(p => p.candidate.sourcePartId).filter((id): id is string => !!id))]
        const edited = new Set(upsertResult.keptAsEdited ?? [])
        // Each with whether its round's part had code left out: a signed-out
        // half was read with its signed-in one.
        const written = saving.flatMap((p, i) => {
          const partId = p.candidate.sourcePartId
          return partId && !edited.has(upsertResult.candidateIds[i]!) ? [{ partId, cut: codeLeftOut.has(p.roundPartId!) }] : []
        })
        await saveExistingTestReadResults(applicationId, referenceDocId, {
          unread,
          read,
          codeLeftOut: [...new Set(written.filter(w => w.cut).map(w => w.partId))],
          codeComplete: [...new Set(written.filter(w => !w.cut).map(w => w.partId))],
        })
      }
      // Queue the grade instead of running it. One grading job per
      // round, so a later round is not skipped as a repeat of the first;
      // the same round tried again keeps its id and is not graded twice.
      if (proposeResult.grading) {
        await enqueueGradingForProposal({
          workspaceId,
          applicationId,
          proposalId: `${row._id}:${round.start}`,
          referenceDocId,
          ...(triggeredByUserId !== undefined ? { triggeredByUserId } : {}),
          payload: buildGradingPayload({
            filename: doc.filename,
            extractedText: roundText,
            grading: proposeResult.grading,
            refinedAll: proposeResult.output.candidates,
            // Exactly what the save was given, in order, so the grade pairs
            // each score with the right saved id.
            savedIndices: saving.map(p => p.outputIndex),
            partExcludedIndices: placed.filter(p => p.partExcluded).map(p => p.outputIndex),
            candidateIds: upsertResult.candidateIds,
            proposerModel: proposeResult.modelId,
            refinerModel: proposeResult.refinerModelId,
            passUsage: passUsage!,
          }),
        })
      }
    } catch (writeErr) {
      const reason = writeErr instanceof Error ? writeErr.message : String(writeErr)
      return failRead(row, { kind: 'failed', reason }, 'other')
    }

    // A kept test is proved absent only if every round found no match for
    // it, so the proof is the overlap of each round's list.
    const missingIds = progress.missingIds === undefined
      ? [...sourceCheck.missingIds]
      : progress.missingIds.filter(id => sourceCheck.missingIds.includes(id))
    const next: IReferenceDocReadProgress = {
      ...progress,
      partsDone: round.end,
      missingIds,
      ...(round.start === 0 ? firstRoundSummary(proposeResult) : {}),
      ...(proposeResult.skippedByKindCount !== undefined
        ? { skippedByKindCount: (progress.skippedByKindCount ?? 0) + proposeResult.skippedByKindCount }
        : {}),
    }
    return endRound(ctx, next, proposeResult.proposerVersion)
  } finally {
    await accountSafely(ctx, { proposer: proposerTracker, refiner: refinerTracker })
    await accountDedupSafely(ctx, dedupTracker)
  }
}

/** A round with nothing to send: record why its tests aren't proposed, and
 * go on, with no model call. */
async function skipRound(
  ctx: ReadContext,
  doc: FoundDoc,
  next: IReferenceDocReadProgress,
  tooLong: ReadonlySet<string>,
): Promise<DispatchOutcome> {
  const { applicationId, referenceDocId } = ctx.row
  const text = await checkReferenceDocText(applicationId, referenceDocId, doc.contentHash)
  if (text !== 'current') return stopForSave(ctx.row, text)
  await saveExistingTestReadResults(applicationId, referenceDocId, {
    unread: [...tooLong].map(partId => ({ partId, reason: CODE_TOO_LONG_REASON })),
    read: [],
  })
  return endRound(ctx, next)
}

/** Save the progress a round made, and finish the read after the last. */
async function endRound(
  ctx: ReadContext,
  next: IReferenceDocReadProgress,
  proposerVersion?: string,
): Promise<DispatchOutcome> {
  const { applicationId, referenceDocId } = ctx.row
  // Saved before finishing too: if finishing fails, the retry finds every
  // round done and only finishes, rather than paying for the last round
  // again.
  await saveReferenceDocReadProgress(applicationId, referenceDocId, next)
  if (next.partsDone < next.partIds.length) return { kind: 'continue' }
  return finishRead(ctx, next, proposerVersion)
}

/** What the read keeps from its first round: the document summary and
 * what the proposer thinks the document counts as. */
function firstRoundSummary(
  result: Awaited<ReturnType<typeof proposeCandidates>>,
): Partial<IReferenceDocReadProgress> {
  const out = result.output
  return {
    ...(out.backgroundContext ? { backgroundContext: out.backgroundContext } : {}),
    ...(out.documentKind
      ? { suggestedKind: out.documentKind, ...(out.documentKindReason ? { suggestedKindReason: out.documentKindReason } : {}) }
      : {}),
  }
}

/** After the last round: settle the kept tests (found again, proved
 * missing by every round, or left as they were) and mark the document
 * read, which also clears the progress. */
async function finishRead(
  ctx: ReadContext,
  progress: IReferenceDocReadProgress,
  proposerVersion: string = PROPOSER_VERSION,
): Promise<DispatchOutcome> {
  const { applicationId, referenceDocId } = ctx.row
  try {
    await settleSourceCheck({ applicationId, referenceDocId }, progress.missingIds ?? [])
    await markReferenceDocExtracted(applicationId, referenceDocId, {
      backgroundContext: progress.backgroundContext || undefined,
      proposerVersion,
      // Undefined when no filter was in force, so the row can
      // tell "not filtered" from "filtered, nothing dropped".
      ...(progress.skippedByKindCount !== undefined ? { skippedByKindCount: progress.skippedByKindCount } : {}),
      ...(progress.suggestedKind
        ? {
            suggestedKind: progress.suggestedKind,
            ...(progress.suggestedKindReason ? { suggestedKindReason: progress.suggestedKindReason } : {}),
          }
        : {}),
    })
  } catch (statusErr) {
    // The tests are saved. Settled through `failRead` like any failure,
    // so a last try that fails here does not leave the document at
    // 'extracting'; the retry finds every round done and only finishes.
    const reason = statusErr instanceof Error ? statusErr.message : String(statusErr)
    return failRead(ctx.row, { kind: 'failed', reason }, 'other')
  }
  return { kind: 'sent' }
}

/** Settle a failed model call: a refusal the provider will repeat (a 400,
 * a bad key, an unknown model, our account refusing to spend) ends the
 * read at once; anything else may be tried again. */
function failModelCall(row: CandidateProposalOutboxRow, err: unknown): Promise<DispatchOutcome> {
  const reason = err instanceof Error ? err.message : String(err)
  const kind = err instanceof ModelSpendingRefusedError
    ? refusalFailureKind(err.reason)
    : classifyModelFailure(err)
  return failRead(row, { kind: isPermanentModelError(err) ? 'dead' : 'failed', reason }, kind)
}

/** The failure kind for an account that refused to spend, by the account
 * service's reason code, so the row says what the person must do: confirm
 * an email, finish paying, wait out a limit or add credit. The list of
 * codes is open (see `SPENDING_REFUSALS`), so a code this install has
 * never seen gets the general kind rather than a guess. */
function refusalFailureKind(reason: string | undefined): ExtractionFailureKind {
  switch (reason) {
    case 'unverified': return 'unverified'
    case 'unpaid': return 'unpaid'
    case 'no_balance': return 'out-of-credits'
    case 'daily_limit':
    case 'monthly_limit': return 'spending-limit'
    default: return 'account-refused'
  }
}

/** Settle a save that found the document changed or gone. */
function stopForSave(
  row: CandidateProposalOutboxRow,
  kind: 'text-changed' | 'not-found',
): Promise<DispatchOutcome> {
  if (kind === 'text-changed') {
    // The next try reads the new text from its first part.
    const reason = 'The document changed while it was being read. It will be read again.'
    return failRead(row, { kind: 'failed', reason }, 'text-changed')
  }
  // Deleted while the read ran: saving tests now would point them at a
  // document that no longer exists.
  return Promise.resolve({ kind: 'dead', reason: `reference doc ${row.referenceDocId} was deleted during extraction` })
}

/** Record LLM spend into `OrgUsage`, best-effort: an accounting
 * hiccup never fails a read whose tests are about to be saved. */
async function accountSafely(
  ctx: ReadContext,
  trackers: { proposer?: TokenTracker; refiner?: TokenTracker },
): Promise<void> {
  const { row, orgId, log } = ctx
  try {
    await accountProposalTrackers({
      orgId,
      // Attribute the spend to the user who triggered it.
      ...(row.triggeredByUserId !== undefined ? { userId: row.triggeredByUserId } : {}),
      proposer: trackers.proposer ?? new TokenTracker(),
      refiner: trackers.refiner ?? new TokenTracker(),
      log,
    })
  } catch (acctErr) {
    console.warn(
      `[candidateProposer] failed to account proposal usage for ` +
        `workspace=${row.workspaceId} doc=${row.referenceDocId}:`,
      acctErr instanceof Error ? acctErr.message : acctErr,
    )
  }
}

/** Record the duplicate check's spend, best-effort, whenever it recorded
 * any: a caught failure returns zero counters with spend already made, so
 * the counters don't decide. A tracker with no calls is not accounted. */
async function accountDedupSafely(ctx: ReadContext, dedupTracker: TokenTracker): Promise<void> {
  if (dedupTracker.getCalls().length === 0) return
  const { row, orgId, log } = ctx
  try {
    await accountDedupTracker({
      orgId,
      ...(row.triggeredByUserId !== undefined ? { userId: row.triggeredByUserId } : {}),
      dedupJudge: dedupTracker,
      log,
    })
  } catch (acctErr) {
    console.warn(
      `[candidateProposer] dedup usage accounting failed for ` +
        `workspace=${row.workspaceId} doc=${row.referenceDocId}:`,
      acctErr instanceof Error ? acctErr.message : acctErr,
    )
  }
}

type FoundDoc = NonNullable<Awaited<ReturnType<typeof findReferenceDoc>>>['doc']

// ── Helpers ──────────────────────────────────────────────────

/** Map the raw LLM-emitted candidate (post Zod validation) into the
 * `ProposedCandidateInput` shape the repository accepts. The two
 * shapes are nearly identical — the only translation is the
 * embedding tri-state, which the caller already computed. */
function mapProposedRawToInput(
  raw: ProposedCandidateRaw,
  embedding: Awaited<ReturnType<typeof tryEmbedCandidate>>,
): ProposedCandidateInput {
  return {
    name: raw.name,
    description: raw.description,
    intent: raw.intent,
    preconditions: raw.preconditions,
    steps: raw.steps as CandidateTestStep[] | undefined,
    tags: raw.tags,
    sourceSectionTitle: raw.sourceSectionTitle,
    embedding,
  }
}

/** Flatten a candidate's steps into a single block of text for the
 * embedding input. Format mirrors `buildCandidateEmbedText`'s
 * expectation: each step contributes its `perform` + every
 * `expect.description`, joined with newlines so semantically-distinct
 * steps don't run together. Empty / missing steps yield an empty
 * string so the embed-text builder skips the section cleanly. */
function flattenStepsForEmbedding(steps: ProposedCandidateRaw['steps']): string | undefined {
  if (!steps || steps.length === 0) return undefined
  return steps
    .map(s => {
      const lines: string[] = []
      if (s.perform) lines.push(s.perform)
      for (const e of s.expect) lines.push(e.description)
      return lines.join('\n')
    })
    .join('\n')
}

/** Settle a failed read on the document and hand back the outcome.
 *
 * Shows `retrying` when the dispatcher will try again: the outcome is
 * `failed` and this was not the last try. Otherwise shows `failed`, with
 * how many tries were made. Both carry the failure's kind, which the
 * screen words; the raw reason is saved for the server side only.
 *
 * Decided here from `row.attempts` (tries already failed before this
 * one) against the same limit the outbox uses to go dead, so the screen
 * and the queue agree on whether a try is coming. Swallows its own
 * errors: a status-write failure would only mask the failure being
 * reported. */
async function failRead(
  row: CandidateProposalOutboxRow,
  outcome: Extract<DispatchOutcome, { kind: 'failed' | 'dead' }>,
  kind: ExtractionFailureKind,
): Promise<DispatchOutcome> {
  const { applicationId, referenceDocId } = row
  const tries = row.attempts + 1
  const retrying = outcome.kind === 'failed' && tries < CANDIDATE_PROPOSER_MAX_ATTEMPTS
  try {
    if (retrying) {
      const waitSeconds = outcome.retryAfterSeconds
        ?? CANDIDATE_PROPOSER_RETRY_SECONDS[Math.min(row.attempts, CANDIDATE_PROPOSER_RETRY_SECONDS.length - 1)]!
      await setReferenceDocExtractionStatus(applicationId, referenceDocId, 'retrying', {
        failureReason: outcome.reason,
        failureKind: kind,
        retryAt: new Date(Date.now() + waitSeconds * 1000),
      })
    } else {
      await setReferenceDocExtractionStatus(applicationId, referenceDocId, 'failed', {
        failureReason: outcome.reason,
        failureKind: kind,
        tries,
      })
    }
  } catch (e) {
    console.warn(
      `[candidateProposer] failed to record the failed read for ` +
        `app=${applicationId} doc=${referenceDocId}:`,
      e,
    )
  }
  return outcome
}
