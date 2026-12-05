/**
 * Public barrel for the 5F Stage-1 signal extractor.
 *
 * Stage 1 is a pure function: failure observations + existing
 * hint state → new signals + evidence attachments. The caller
 * (the periodic sweeper, the post-run hook) is responsible for
 * I/O — reading observations and hints, and writing the
 * extractor's output back.
 *
 * Stage 2 (LLM synthesis, lands with 5F.2) and Stage 3
 * (operator approval UI, lands with 5F.3) are not in this
 * module — they live with the analyzer agent and the frontend
 * respectively.
 */

export {
  extractSignals,
  type ExtractInput,
  type EvidenceAttachmentProposal,
  type HintForMatching,
} from './extractor.js'

export {
  computeFingerprint,
  fingerprintComponents,
  classifyFailureType,
  normalizeError,
  isRateLimitedFailure,
  dropRateLimitedFailures,
  type FailureType,
  type RateLimitEvidence,
} from './fingerprint.js'

export {
  evaluateThresholds,
  partitionByWindow,
  resolveThresholds,
  type FingerprintQualification,
} from './thresholds.js'

export {
  DEFAULT_THRESHOLDS,
  type FailureObservation,
  type StateSignal,
  type ThresholdRule,
  type ThresholdsConfig,
  type ExtractionResult,
} from './types.js'
