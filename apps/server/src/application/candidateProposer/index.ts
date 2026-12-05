/**
 * Public barrel for the candidate-proposer application module.
 *
 * Exposes the boot-time entry points (`startCandidateProposerDispatcher`,
 * `startProposerBackfillOnBoot`), the application-layer enqueue
 * (`enqueueProposerForReferenceDoc`) called from the upload route,
 * and the testing seams (`dispatchOne`, `proposeCandidates`,
 * `PROPOSER_VERSION`).
 *
 * The transport itself is intentionally NOT re-exported — callers
 * never invoke `transport.dispatch(...)` directly; they go through
 * the outbox by enqueueing, and the dispatcher's `getTransport`
 * lookup binds the transport at runtime.
 */
export {
  startCandidateProposerDispatcher,
  _stopCandidateProposerDispatcherForTests,
  dispatchOne,
  resolvePollIntervalMs,
} from './dispatcher.js'
// Grading runs on its own channel, so the boot path starts a
// second dispatcher beside the proposer's.
export { startCandidateGradingDispatcher } from './gradingDispatcher.js'

export {
  enqueueProposerForReferenceDoc,
  isReferenceDocBeingRead,
  type EnqueueProposerInput,
  type EnqueueProposerResult,
} from './enqueue.js'

export {
  backfillProposerForPreSliceDocs,
  startProposerBackfillOnBoot,
  type BackfillResult,
} from './backfill.js'

export {
  proposeCandidates,
  type ProposeCandidatesInput,
  type ProposeCandidatesResult,
  type ProposerOutput,
} from './proposeCandidates.js'

export { PROPOSER_VERSION } from './proposerPrompt.js'
