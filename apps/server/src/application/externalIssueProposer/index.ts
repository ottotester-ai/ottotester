/**
 * Public barrel for the external-issue ingest application module.
 *
 * Exposes the boot-time dispatcher start, the trigger-agnostic enqueue
 * (`enqueueIssueIngest`, called by the manual import route and a future
 * sync), and the testing seams (`dispatchOne`, poll-interval resolver).
 * The transport is intentionally NOT re-exported — callers enqueue; the
 * dispatcher binds the transport at runtime.
 */
export {
  startExternalIssueProposerDispatcher,
  _stopExternalIssueProposerDispatcherForTests,
  dispatchOne,
  resolvePollIntervalMs,
} from './dispatcher.js'

export {
  enqueueIssueIngest,
  type EnqueueIssueIngestInput,
  type EnqueueIssueIngestResult,
} from './enqueue.js'
