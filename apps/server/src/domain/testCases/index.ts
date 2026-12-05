export { shredPlan, partitionPlannerOutputForDispatch, normalizeExpect, createShreddedTestCase, savedRoleAndType } from './dispatcher.js'
export type { ShreddedTestCase, ShredderResult, DispatchPartition } from './dispatcher.js'
export { testCaseRepo, TestCaseRepository, isSignInStep, providesState, isPrerequisiteTest, fieldDescriptorsOf, prerequisiteDeletedReason } from './caseRepository.js'
export type { ProviderRow, ProviderFieldDescriptor, TestNeeding } from './caseRepository.js'
export { copyPlanCases, assertCopyable, buildCopies, upgradeForNewWrite, writeCopies, linkCopiesToLogins, readPlanCases, variantHasCases } from './planCopy.js'
export type { CopyPlanCasesInput, BuildCopiesOptions } from './planCopy.js'
// Semantic dedup at plan time.
export {
  partitionBySemanticSimilarity,
  topCoverageMatch,
  resolveSemanticDedupEnabled,
  resolveSemanticDedupThreshold,
  UNMEASURED_TESTCASE_SEMANTIC_DEDUP_THRESHOLD,
  buildSemanticDedupSummary,
  type ExistingCaseVector,
  type SuppressedCase,
  type SemanticPartition,
  type SemanticDedupCounters,
  type SemanticDedupRunSummary,
  type DedupAdjudicator,
} from './semanticDedup.js'
export {
  buildTestCaseEmbedText,
  tryEmbedTestCase,
  embedTestCasesMany,
  type TestCaseEmbedInput,
  type TestCaseEmbeddingResult,
} from './retrieval/embed.js'
export {
  runTestCaseEmbedBackfill,
  startTestCaseEmbedBackfillOnBoot,
  type TestCaseEmbedBackfillReport,
} from './embedBackfill.js'
// State-fixture identity primitives.
export { isValidStateId, parseStateId, formatStateId, stateIdInWords, STATE_ID_REGEX } from './stateId.js'
// State-fixture dependency graph + cycle detection.
export { detectCycles, topologicalSort, orderByLinks, buildRunGroups, signInsBefore, pickTestsWithChains, walkChain, linksFromRows, chainOf, linkLabels, chainOrder, readChainRows, deletedPrerequisitesIn, rowsNeeding, ownCopyChain, copiedLabels, requiredOwnCopies } from './stateFixtureGraph.js'
export type { StateFixtureNode, CycleReport, RunGroupRow, RunGroup, RunGroups, RunSignIn, SignInStepRow } from './stateFixtureGraph.js'
