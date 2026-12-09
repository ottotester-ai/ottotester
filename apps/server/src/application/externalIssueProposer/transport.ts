/**
 * External-issue ingest outbox transport.
 *
 * Bridges the generic outbox dispatcher and the shared `proposeCandidates`
 * LLM job — a Jira (or, later, ADO/GitHub) issue becomes audited candidate
 * tests linked back to the issue. One transport, one registered name
 * (`'external-issue-proposer'`).
 *
 * Per-row flow (the dispatcher calls `dispatch` with one outbox row):
 *   1. Load the app + its `issueSource` binding. No binding → terminal
 *      `dead` (the app was unbound between enqueue and dispatch).
 *   2. **Re-fetch the CURRENT issue** via the Slice 1 client (never replays
 *      the stored row — the row carries identity, not content). The
 *      tracker's adapter says whether a failure is permanent (`dead`, e.g.
 *      the issue is gone or the sign-in was refused) or worth a retry
 *      (`failed`).
 *   3. Sort the issue AS READ with the shared rule (`classifyIssue`). A
 *      type tracker's unmapped type → `dead`, as before. A label tracker's
 *      issue with both labels, or neither, finishes as a skip: a successful
 *      job whose row says `skipped` and why, so the import screen can show
 *      it and coverage leaves the issue out.
 *   4. **Idempotency**: an active candidate already exists for this issue at
 *      the current `revisionToken` → no-op (`sent`). A newer revision falls
 *      through and re-proposes.
 *   5. AI-credit gate (PlanError → `failed`, retried when credits return).
 *   6. Assemble the binding's content fields for the dimension into text,
 *      run `proposeCandidates`, embed, then **clear the issue's old
 *      proposed candidates (supersede-stale) and upsert the new ones with
 *      the link fields stamped at creation** (never patched later).
 *
 * Retryable (`failed`, retried per the channel backoff, never blocking the
 * import action): Jira unavailable, LLM unavailable, transient DB.
 * Terminal (`dead`, not retried forever): issue-not-found, bad-credentials,
 * unmapped type.
 */
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { getIssue } from '@server/application/issueTracking/index.js'
import {
  classifyExternalIssue,
  BOTH_LABELS_REASON,
  NO_LABEL_REASON,
} from '@server/application/issueTracking/binding.js'
import { getInboundProvider, getProviderDescriptor } from '@server/infrastructure/issueTracking/index.js'
import type { ExternalIssue } from '@server/infrastructure/issueTracking/index.js'
import {
  upsertProposedCandidates,
  tryEmbedCandidate,
  hasCandidateForIssueRevision,
  clearProposedForIssue,
  markSeenInSource,
  settleSourceCheck,
  updateLinkedDisplayKey,
  type CandidateSourceKey,
  type ProposedCandidateInput,
  type CandidateTestStep,
} from '@server/domain/candidateTests/index.js'
import {
  proposeCandidates,
  type ProposedCandidateRaw,
} from '@server/application/candidateProposer/proposeCandidates.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { getModelCapabilities } from '@server/application/agents/getModelCapabilities.js'
import {
  routeAttachments,
  assembleAttachmentPrompt,
  resolveAttachmentCaps,
  summarizeSkips,
} from './attachmentRouter.js'
import { canSignNotes } from '@server/infrastructure/auth/deploymentNote.js'
import { billingFor } from '@server/infrastructure/llm/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import {
  accountProposalTrackers,
  accountDedupTracker,
  computePassUsage,
} from '@server/application/candidateProposer/proposalScoring.js'
import { dedupeProposalBatch } from '@server/application/candidateProposer/proposalDedup.js'
import { isPermanentModelError } from '@server/infrastructure/llm/index.js'
import { buildGradingPayload, enqueueGradingForProposal } from '@server/application/candidateProposer/gradingEnqueue.js'
import type { ExternalIssueProposalOutboxRow } from '@server/db/models/ExternalIssueProposalOutbox.js'
import type { Transport, DispatchOutcome } from '@server/application/outbox/index.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'
import {
  EXTERNAL_ISSUE_PROPOSER_TRANSPORT_NAME,
  hasCompletedRevision,
  latestFinishedImportAt,
  updateImportedIssueDisplayKey,
  recordProcessedIssue,
  setIssueAttachmentSkips,
} from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'

export const externalIssueProposerTransport: Transport<ExternalIssueProposalOutboxRow> = {
  name: EXTERNAL_ISSUE_PROPOSER_TRANSPORT_NAME,
  async dispatch(row: ExternalIssueProposalOutboxRow): Promise<DispatchOutcome> {
    const { applicationId, workspaceId, provider, connectionId, externalId, displayKey, triggeredByUserId } = row

    // 1. App + binding.
    const app = await applicationRepo.findOneByIdInWorkspace(applicationId, workspaceId)
    if (!app) return { kind: 'dead', reason: `application ${applicationId} not found` }
    const binding = app.issueSource
    if (!binding) {
      return { kind: 'dead', reason: 'the app is no longer connected to an issue tracker' }
    }
    if (binding.connectionId !== connectionId) {
      return { kind: 'dead', reason: 'the app binding changed connection since this import was queued' }
    }

    // 2. Re-fetch the CURRENT issue (identity from the row, content from Jira).
    let issue: ExternalIssue | null
    try {
      // By the read handle when the row has one: it still finds the issue
      // after its repository was renamed.
      issue = await getIssue(connectionId, workspaceId, { displayKey, ...(row.readHandle ? { readHandle: row.readHandle } : {}) })
    } catch (err) {
      const c = classifyFetchError(provider, err)
      // Asked to wait (a rate limit): put the job off until the tracker's
      // reset time, without spending one of its attempts.
      if (c.retryAt) return { kind: 'deferred', reason: c.reason, retryAt: c.retryAt }
      return c.terminal ? { kind: 'dead', reason: c.reason } : { kind: 'failed', reason: c.reason }
    }
    if (issue === null) {
      return { kind: 'dead', reason: 'the issue-tracker connection no longer exists' }
    }

    // 2b. Authz: the RESOLVED issue must be in one of the app's bound
    //     projects. The import route validates the client-supplied
    //     projectKey, but the fetch is by displayKey — so a caller can't
    //     smuggle an unbound issue in by pairing a bound projectKey with a
    //     foreign displayKey. Terminal: re-fetching won't change the
    //     project.
    if (!(binding.projectKeys ?? []).includes(issue.projectKey)) {
      return { kind: 'dead', reason: `issue ${issue.displayKey} is not in one of this app's bound projects` }
    }

    // 3. Sort the issue as it is now, not as it was queued: a label changed
    //    since then decides the heading. The revision, type and labels saved
    //    at the end all come from this same read.
    // The issue moved to another bound repository, or its repository was
    // renamed, after this job was queued: save where it is now, on every
    // import row and suggestion, so the next sync's rename check starts
    // from the new place and doesn't put the old key back.
    if (issue.displayKey !== displayKey || (issue.readHandle && issue.readHandle !== row.readHandle)) {
      try {
        await updateImportedIssueDisplayKey(applicationId, connectionId, externalId, issue.displayKey, issue.readHandle)
        await updateLinkedDisplayKey(applicationId, connectionId, externalId, issue.displayKey)
      } catch (moveErr) {
        return { kind: 'failed', reason: moveErr instanceof Error ? moveErr.message : String(moveErr) }
      }
    }

    const sorting = classifyExternalIssue(issue, binding)
    const scopeVersion = app.issueSourceScopeVersion ?? 0
    const read = {
      revisionToken: issue.revisionToken,
      issueType: issue.type.id,
      issueLabelIds: (issue.labels ?? []).map((l) => l.id),
      notPlanned: issue.notPlanned === true,
    }
    if (sorting === 'conflict' || (sorting === 'none' && binding.classificationScheme === 'label')) {
      // Not imported, and the row says why. Suggested tests already made
      // from an earlier revision are kept; coverage leaves the issue out
      // because its latest finished job is this skip.
      try {
        await recordProcessedIssue(row._id, {
          result: 'skipped',
          ...read,
          reason: sorting === 'conflict' ? BOTH_LABELS_REASON : NO_LABEL_REASON,
          scopeVersion,
        })
      } catch (skipErr) {
        return { kind: 'failed', reason: skipErr instanceof Error ? skipErr.message : String(skipErr) }
      }
      return { kind: 'sent' }
    }
    if (sorting === 'none') {
      return { kind: 'dead', reason: `issue type "${issue.type.name}" isn't mapped to a requirement or defect` }
    }
    const dimension: 'requirement' | 'defect' = sorting

    const issueSource: CandidateSourceKey = {
      applicationId, linkedProvider: provider, linkedConnectionId: connectionId, linkedExternalId: externalId,
    }
    // 4. Assemble the dimension's content fields → normalized text. Done
    //    before the revision check, so a repeat import of an issue with none
    //    of its mapped sections still records that, and before the AI-credit
    //    check: that issue makes no AI call, so it completes with no credits.
    const contentFieldIds = dimension === 'requirement'
      ? (binding.requirementContentFields ?? [])
      : (binding.defectContentFields ?? [])
    const content = assembleIssueContent(issue, contentFieldIds, getProviderDescriptor(provider)?.strictFieldPrefix)
    if (content.emptyStrictFieldIds) {
      // Every mapped field is a strict one (a body section) and the issue
      // has none of them. It is imported with no suggestions, and counts as
      // uncovered, rather than read whole: the mapping exists to leave the
      // rest of the body out. Earlier suggestions nobody kept are cleared.
      // Ones a test uses are kept, and marked no longer in the issue: with
      // the mapped content gone, none of them can still be in it.
      try {
        const cleared = await clearProposedForIssue(applicationId, provider, connectionId, externalId)
        await settleSourceCheck(issueSource, cleared.keptIds)
        await recordProcessedIssue(row._id, { result: 'imported', ...read, emptySectionFieldIds: content.emptyStrictFieldIds })
      } catch (writeErr) {
        return { kind: 'failed', reason: writeErr instanceof Error ? writeErr.message : String(writeErr) }
      }
      return { kind: 'sent' }
    }
    // 4b. Idempotency on the CURRENT revision — unchanged → no-op. Either a
    //    suggestion carries the revision, or an import of it finished; the
    //    second covers a revision whose proposals all matched suggestions
    //    kept from before, so nothing new carries the token.
    //    Both count only the issue's latest import (a suggestion only when
    //    saved after it): a revision that comes back (text A, then B, then
    //    A again, or a removed section restored word for word) needs its
    //    suggestions made again, because the import in between replaced them.
    const lastFinishedAt = await latestFinishedImportAt(applicationId, provider, connectionId, externalId)
    const alreadyProposed =
      (await hasCompletedRevision(applicationId, provider, connectionId, externalId, issue.revisionToken, scopeVersion))
      || (await hasCandidateForIssueRevision(applicationId, provider, connectionId, externalId, issue.revisionToken, lastFinishedAt ?? undefined))
    if (alreadyProposed) {
      // A retry of a run that crashed after saving its matches but before
      // settling them. Settle with what was saved: matched suggestions lose
      // any "no longer in the issue" mark; nothing is newly marked missing,
      // because this attempt did not compare anything itself.
      try {
        await settleSourceCheck(issueSource)
        await recordProcessedIssue(row._id, { result: 'imported', ...read })
      } catch (settleErr) {
        return { kind: 'failed', reason: settleErr instanceof Error ? settleErr.message : String(settleErr) }
      }
      return { kind: 'sent' }
    }

    // 5. AI-credit gate (best-effort org resolve; PlanError → retry).
    let orgId: string | null = null
    try {
      orgId = await getOrgIdForWorkspace(workspaceId)
    } catch (orgErr) {
      console.warn(`[externalIssueProposer] org resolve failed for workspace=${workspaceId}:`, orgErr instanceof Error ? orgErr.message : orgErr)
    }
    if (orgId) {
      try {
        await entitlement().requireCredits(orgId)
      } catch (creditErr) {
        if (creditErr instanceof PlanError) return { kind: 'failed', reason: creditErr.message }
        throw creditErr
      }
    }

    // The best-effort resolve above is about ADMISSION, and was right while
    // that was all it decided. Now the same value also says who pays,
    // so on a deployment that signs an unresolved organization would run this
    // customer's proposal against the install's own credential. Retryable
    // rather than dead: a lookup that hiccups usually succeeds next pass.
    // Unchanged on every install that does not sign.
    if (!orgId && (await canSignNotes('call'))) {
      return {
        kind: 'failed',
        reason:
          'Could not work out which organization this issue belongs to, so its AI usage '
          + 'could not be attributed. This will be retried.',
      }
    }
    // Who pays for every model call below. On a signing server a missing
    // organization has already returned above, so this bills the install
    // only where no note is ever sent.
    const billing = billingFor(orgId)

    let extractedText = content.text

    // 7. Propose.
    const orgAgentModels = await entitlement().allowedModelsForWorkspace(workspaceId)

    // 7a. Route the issue's attachments into the proposer
    //     input: text docs (PDF/Word/text) append as labeled sections;
    //     screenshots become image parts, but only when the resolved
    //     proposer model reads images. Skips are logged server-side
    //     and recorded on the ingest row below. Bounded by count + byte caps.
    let userImageAttachments:
      | Array<{ image: Buffer | Uint8Array; mediaType?: string }>
      | undefined
    if (issue.attachments && issue.attachments.length > 0) {
      const proposerModel = resolveAgentConfig('proposer', { agentConfig: undefined }, orgAgentModels).model
      const imageInputSupported = (await getModelCapabilities(proposerModel)).imageInput
      const routed = await routeAttachments(issue.attachments, {
        imageInputSupported,
        ...resolveAttachmentCaps(),
      })
      const assembled = assembleAttachmentPrompt(routed)
      extractedText += assembled.appendedText
      if (assembled.userImageAttachments.length > 0) userImageAttachments = assembled.userImageAttachments
      if (routed.skips.length > 0) {
        console.warn(
          `[externalIssueProposer] ${issue.displayKey}: skipped ${routed.skips.length} attachment(s) — ${summarizeSkips(routed.skips)}`,
        )
        // Record the skips on the ingest row so the
        // import-status poll can show the operator WHY a file didn't
        // contribute. Best-effort: a stats write must never fail the import.
        try {
          await setIssueAttachmentSkips(
            row._id,
            routed.skips.map((s) => ({ filename: s.filename, reason: s.reason })),
          )
        } catch (skipErr) {
          console.warn(
            `[externalIssueProposer] ${issue.displayKey}: failed to record attachment skips:`,
            skipErr instanceof Error ? skipErr.message : skipErr,
          )
        }
      }
    }

    // A tracker per pass so each accounts under its own
    // source instead of all under 'proposer'. No scorer tracker
    // here: grading is its own job and bills its own spend.
    const proposerTracker = new TokenTracker()
    const refinerTracker = new TokenTracker()
    const dedupTracker = new TokenTracker()
    const accountLog = (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => console[level === 'info' ? 'log' : level](msg)
    // One accounting point, after every step that records into these
    // trackers has settled, whether the import succeeds, fails or throws.
    // Accounting earlier dropped what a later step spent, and accounting in
    // two places counts some paths twice.
    try {
      let proposeResult: Awaited<ReturnType<typeof proposeCandidates>>
      try {
        proposeResult = await proposeCandidates({
          // Resolved above for the credit gate, and now also what the note on
          // each model call names. A review once found it missing here.
          billing,
          filename: `${issue.displayKey} (${dimension})`,
          extractedText,
          // The dimension frames the proposal (defect →
          // regression-guard lens). Metadata, not a fork — same engine.
          sourceDimension: dimension,
          ...(userImageAttachments ? { userImageAttachments } : {}),
          traceId: row._id,
          orgAgentModels,
          usageSink: proposerTracker.asUsageSink(),
          refinerUsageSink: refinerTracker.asUsageSink(),
          scope: { workspaceId, applicationId },
          log: (level, msg) => console[level === 'info' ? 'log' : level](msg),
        })
      } catch (llmErr) {
        const reason = llmErr instanceof Error ? llmErr.message : String(llmErr)
        // Same rule as the reference-document transport: a refusal the
        // provider will repeat is terminal, everything else retries.
        return isPermanentModelError(llmErr) ? { kind: 'dead', reason } : { kind: 'failed', reason }
      }

      // 8. What the writing models spent, for the model comparison report.
      //    Taken before the embeds below record into the proposer tracker,
      //    so another model's tokens are never credited to the writer.
      // Only a graded proposal needs it.
      const passUsage = proposeResult.grading ? await computePassUsage(proposerTracker, refinerTracker, accountLog) : undefined

      // 9. Embed (best-effort; failures persist pendingEmbed for backfill),
      //    metered to the proposer, whose spend is accounted once below.
      const proposedInputs: ProposedCandidateInput[] = await Promise.all(
        proposeResult.output.candidates.map(async (raw): Promise<ProposedCandidateInput> => {
          const embedding = await tryEmbedCandidate({
            name: raw.name, description: raw.description, stepsText: flattenStepsForEmbedding(raw.steps),
          }, undefined, { usageSink: proposerTracker.asUsageSink() })
          return mapProposedRawToInput(raw, embedding)
        }),
      )

      // 10. Supersede-stale then upsert with the link fields stamped at
      //     creation. We only reach here when the revision
      //     changed (step 4 no-ops unchanged), so clearing the old proposed
      //     candidates removes the previous revision's output. User edits
      //     survive, and so do suggestions a test was built from: those are
      //     kept pending, and this run checks whether the issue still has them.
      try {
        await clearProposedForIssue(applicationId, provider, connectionId, externalId)
        // Semantic dedup of the freshly-embedded batch, via the SAME
        // engine the planner + reference-doc transport use. Runs AFTER the
        // supersede-clear above, so the corpus excludes this issue's own prior
        // (just-cleared) candidates — otherwise an updated re-import would be
        // falsely suppressed against the revision it replaces. The kept
        // in-use ones are checked first, against this issue only. Survivors
        // are upserted; the grading arrays are filtered to match (the CQI
        // ordinal contract).
        const { survivors, survivingIndices, sourceCheck } = await dedupeProposalBatch({
          candidates: proposedInputs,
          workspaceId,
          applicationId,
          orgAgentModels,
          usageSink: dedupTracker.asUsageSink(),
          billing,
          traceId: row._id,
          source: issueSource,
          log: (level, msg) => console[level === 'info' ? 'log' : level](msg),
        })
        // Saved before anything else can fail, so a retry can still settle.
        await markSeenInSource(sourceCheck.seenIds)
        const upsertResult = await upsertProposedCandidates({
          workspaceId,
          applicationId,
          proposerVersion: proposeResult.proposerVersion,
          issueLink: {
            linkedProvider: provider,
            linkedConnectionId: connectionId,
            linkedExternalId: externalId,
            linkedDisplayKey: issue.displayKey,
            linkedIssueType: issue.type.id,
            linkedRevisionToken: issue.revisionToken,
            linkedIssueSummary: issue.summary,
            linkedProjectId: issue.projectId,
            linkedProjectKey: issue.projectKey,
          },
          candidates: survivors,
        })
        await settleSourceCheck(issueSource, sourceCheck.missingIds)
        // What this job actually imported, so a later sync of the same
        // revision is skipped even when nothing new carries its token.
        await recordProcessedIssue(row._id, { result: 'imported', ...read })
        // Queue the grade rather than running it inline, the same
        // way the reference-doc transport does. Grading changes nothing
        // about the candidates just written, so it belongs after the save
        // and off this job's critical path.
        //
        // The row carries its inputs. The upsert dedupes by content
        // fingerprint, so re-reading the written candidates can return a
        // different set and mis-pair every score against its ordinal, and
        // `candidateIds` is authoritative only here. `computePassUsage`
        // reads the proposer and refiner trackers, which exist only in
        // this job. No `referenceDocId`: an imported issue is not a
        // document, and the grade never needed one.
        if (proposeResult.grading) {
          await enqueueGradingForProposal({
            workspaceId,
            applicationId,
            proposalId: row._id,
            ...(triggeredByUserId !== undefined ? { triggeredByUserId } : {}),
            payload: buildGradingPayload({
              filename: `${issue.displayKey} (${dimension})`,
              extractedText,
              grading: proposeResult.grading,
              refinedAll: proposeResult.output.candidates,
              // The survivors of the duplicate check, the tests the upsert
              // was given, so they line up with its `candidateIds`.
              savedIndices: survivingIndices,
              candidateIds: upsertResult.candidateIds,
              proposerModel: proposeResult.modelId,
              refinerModel: proposeResult.refinerModelId,
              passUsage: passUsage!,
            }),
          })
        }
      } catch (writeErr) {
        return { kind: 'failed', reason: writeErr instanceof Error ? writeErr.message : String(writeErr) }
      }

      return { kind: 'sent' }
    } finally {
      try {
        await accountProposalTrackers({
          orgId,
          ...(triggeredByUserId !== undefined ? { userId: triggeredByUserId } : {}),
          proposer: proposerTracker,
          refiner: refinerTracker,
          log: accountLog,
        })
      } catch (acctErr) {
        console.warn(`[externalIssueProposer] usage accounting failed for issue=${displayKey}:`, acctErr instanceof Error ? acctErr.message : acctErr)
      }
      // The duplicate check's spend, whenever it made calls: a caught
      // failure returns zero counters with spend already made.
      if (dedupTracker.getCalls().length > 0) {
        try {
          await accountDedupTracker({
            orgId,
            ...(triggeredByUserId !== undefined ? { userId: triggeredByUserId } : {}),
            dedupJudge: dedupTracker,
            log: accountLog,
          })
        } catch (acctErr) {
          console.warn(`[externalIssueProposer] dedup usage accounting failed for issue=${displayKey}:`, acctErr instanceof Error ? acctErr.message : acctErr)
        }
      }
    }
  },
}

// ── Helpers ──────────────────────────────────────────────────

/** Classify a `getIssue` failure into terminal (dead) vs retryable. Only
 * the tracker's adapter knows the shape of its own errors, so it decides and
 * writes the reason. An adapter with no rule gets every failure retried,
 * because a wrong "permanent" would drop an import for good. */
export function classifyFetchError(provider: string, err: unknown): { terminal: boolean; reason: string; retryAt?: Date } {
  const classify = getInboundProvider(provider)?.classifyError
  if (classify) {
    const c = classify(err)
    return { terminal: c.permanent, reason: c.reason, ...(c.kind === 'rate_limited' && c.retryAt ? { retryAt: c.retryAt } : {}) }
  }
  return { terminal: false, reason: err instanceof Error ? err.message : String(err) }
}

/** Assemble the binding's selected content fields (for this issue's
 * dimension) into the normalized text the Proposer reads. Falls back to
 * summary + description when nothing mapped has text, so an import never
 * runs on empty input. */
export function assembleIssueText(issue: ExternalIssue, fieldIds: string[]): string {
  return assembleIssueContent(issue, fieldIds).text
}

/**
 * `assembleIssueText`, aware of strict fields. When every mapped field id
 * starts with the tracker's `strictPrefix` and none has text, there is no
 * fallback to summary + description: `emptyStrictFieldIds` lists them and
 * `text` is empty. Otherwise the same as `assembleIssueText`, fallback
 * included, so a tracker without strict fields (Jira) is unchanged.
 */
export function assembleIssueContent(
  issue: ExternalIssue,
  fieldIds: string[],
  strictPrefix?: string,
): { text: string; emptyStrictFieldIds?: string[] } {
  const effective = fieldIds.length > 0 ? fieldIds : ['summary', 'description']
  const lines: string[] = []
  for (const fid of effective) {
    const val = issue.fields[fid]
    if (val && val.trim().length > 0) lines.push(val.trim())
  }
  if (lines.length === 0) {
    if (strictPrefix && effective.every((f) => f.startsWith(strictPrefix))) {
      return { text: '', emptyStrictFieldIds: effective }
    }
    if (issue.summary) lines.push(issue.summary)
    if (issue.description) lines.push(issue.description)
  }
  return { text: lines.join('\n\n') }
}

// The two mappers below mirror candidateProposer/transport.ts (the raw-LLM
// → repository-input translation is source-agnostic). Kept local to avoid
// reshaping the proposer module's surface; TODO: extract to a shared
// helper if a third caller appears (rule of three).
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

function flattenStepsForEmbedding(steps: ProposedCandidateRaw['steps']): string | undefined {
  if (!steps || steps.length === 0) return undefined
  return steps
    .map((s) => {
      const lines: string[] = []
      if (s.perform) lines.push(s.perform)
      for (const e of s.expect) lines.push(e.description)
      return lines.join('\n')
    })
    .join('\n')
}
