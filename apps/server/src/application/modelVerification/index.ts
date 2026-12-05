/**
 * modelVerification — admin-tier health checks for the configured
 * model targets.
 *
 * Public surface. Importers go through this barrel; no deep imports
 * into sub-files from outside the module.
 *
 * The scheduled-job sweep, the per-row "Check now" admin route, and
 * the catalog read route all consume the same primitives — `listVerificationTargets`
 * for the canonical target set, `verifyModel` for the smallest-valid-call
 * runner, `verifyAllModels` for the sweep orchestrator, and the
 * repository helpers for the persisted-status rows.
 */
export {
  listVerificationTargets,
  findVerificationTarget,
  candidateAgentTarget,
  type VerificationTarget,
  type AgentTarget,
  type EmbeddingTarget,
} from './targets.js'
export {
  classifyError,
  isOutputLimitReached,
  type ClassifiedError,
} from './errorClassifier.js'
export { errorToFixMessage } from './errorToFixMessage.js'
export {
  loadAvailability,
  modelAvailability,
  assertModelAvailable,
  unavailableReasonText,
  supplierStatuses,
  ModelUnavailableError,
  type ModelAvailability,
  type UnavailableReason,
  type SupplierStatus,
} from './availability.js'
export { maskApiKey, resolveApiKeyPreview } from './maskApiKey.js'
export {
  verifyModel,
  checkCandidateModel,
  type VerifyModelResult,
  type CandidateCheck,
} from './verifyModel.js'
export {
  verifyAllModels,
  type VerifyAllModelsReport,
} from './verifyAllModels.js'
export {
  listAll as listAllStatuses,
  findByTargetId as findStatusByTargetId,
  upsertStatus,
  markChecking,
  type UpsertModelVerificationStatusInput,
} from './repository.js'
export {
  recommendedModels,
  assignedAgentModels,
  candidatesFor,
  type AgentRecommendation,
  type RecommendationsResult,
} from './recommendedModels.js'
