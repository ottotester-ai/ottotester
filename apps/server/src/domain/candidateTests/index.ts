/**
 * Public barrel for the candidate-tests domain module.
 *
 * Consumers import the repository functions + the retrieval surface
 * from this one path. The model itself is intentionally NOT
 * re-exported — the project layering rule says domain objects belong
 * to one module, accessed via its repository; routes / orchestrators
 * call `findById(...)` etc. here, never `CandidateTest.findOne(...)`
 * directly.
 *
 * The `ICandidateTest` type IS re-exported because it's the return
 * shape of the repository's read functions; callers need the type to
 * declare their variables. The model class object itself stays
 * hidden.
 */

// Repository functions
export {
  findById,
  listForApplication,
  listForReferenceDoc,
  countForApplication,
  countCandidatesByReferenceDoc,
  listActiveForApp,
  listActiveVectorsForApp,
  upsertProposedCandidates,
  createUserCandidate,
  findOrCreateUserCandidate,
  type FindOrCreateUserCandidateResult,
  updateCandidate,
  recordWriteProblem,
  clearWriteProblem,
  softDelete,
  archiveProposedForParts,
  hardDelete,
  CandidateInUseError,
  CandidateDuplicateError,
  listPendingInSource,
  markSeenInSource,
  settleSourceCheck,
  type CandidateSourceKey,
  cascadeApplicationDelete,
  cascadeReferenceDocDelete,
  clearProposedForReferenceDoc,
  clearProposedForApplication,
  hardDeleteAllForApp,
  hasCandidateForIssueRevision,
  clearProposedForIssue,
  listIssueLinkedCandidates,
  updateLinkedDisplayKey,
  listPartLinkedCandidates,
  type PartLinkedCandidate,
  listReferencedPartIds,
  listIdeasWithoutPart,
  assignSourcePartIds,
  computeCandidateContentHash,
  setCandidateEmbedding,
  markCandidatePendingEmbed,
  type ProposedCandidateInput,
  type UpsertProposedCandidatesInput,
  type UpsertProposedCandidatesResult,
  type IssueLinkFields,
  type NewUserCandidateInput,
  type UpdateCandidateInput,
} from './candidateTestRepository.js'

// Type re-export (return-shape of the repo reads)
export type {
  ICandidateTest,
  CandidateTestIntent,
  CandidateTestTag,
  CandidateTestSource,
  CandidateTestStep,
  CandidateStepExpect,
} from '@server/db/models/CandidateTest.js'
export { CANDIDATE_TEST_TAGS } from '@server/db/models/CandidateTest.js'

// The rule every step follows: it carries at least one check.
export { foldStepsIntoChecks, STEPS_FINISH_CHECK } from './candidateTestSteps.js'

// Retrieval public surface
export {
  HybridCandidateTestRetriever,
  MongoCandidateTestRetriever,
  LexicalCandidateTestRetriever,
  rankByCosine,
  rrfFuse,
  RRF_DAMPENING_K,
  buildCandidateEmbedText,
  embedCandidate,
  tryEmbedCandidate,
  embedCandidatesMany,
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  type CandidateTestRetriever,
  type CandidateTestQueryOpts,
  type ScoredCandidateTest,
  type CandidateEmbedInput,
  type CandidateEmbeddingResult,
} from './retrieval/index.js'

// Analytics log. Write-only at call sites; the
// log row records every retrieval decision (threshold cut, K,
// injection counts) for tuning + audit.
export {
  recordCandidateRetrieval,
  type RecordCandidateRetrievalInput,
} from './candidateRetrievalLogRepository.js'

// Priority backfill — stamps `priority` on legacy candidate rows at
// boot. Idempotent; a re-run updates zero rows.
export {
  runCandidatePriorityBackfill,
  startCandidatePriorityBackfillOnBoot,
  type CandidatePriorityBackfillReport,
} from './priorityBackfill.js'
