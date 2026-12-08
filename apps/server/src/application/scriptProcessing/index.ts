export { lintRunScripts, type LintRunResult } from './linter.js'
export { generateDefaultSeed } from './seedGenerator.js'
export { validateTestFileCoverage, findLegacyTestDataViolations, hasUnusedDataRead, countUnusedDataReads, UNUSED_DATA_READ_REASON, findPlannedValueHardcodes, findTypedLiterals, findValuesOutsideTestData, wholeValueLiterals, evaluateSpecContract, findCleanupCallProblems, countActionVerbs, countExpects, COVERAGE_REMOVAL_SENTINELS, type TestFileValidationResult, type SpecContractResult, type TypedLiteral, type ValueOutsideTestData } from './validation.js'
export {
  KEPT_CHECKS_RULE, keptTestOfProposed, keptTestOfSaved, keptTestProblems, keptTestProblemsMessage, withKeptChecks, sourceChecksOf,
  checkStepsOf, checksMadeSometimes, scriptCheckProblems, hasCheckSteps, healCheckProblems, healChecksLost, checkStepsGone, dataValuesOf,
  inProposedSteps, proposedStepOf, proposedStepsOf,
  type CheckRuns, type DataValues, type KeptSources, type KeptTest, type KeptCheck, type KeptTestProblem,
} from './keptChecks.js'
export { parameterizePlannedValues } from './parameterizePlannedValues.js'
export { parameterizeTypedValues, addedFieldsReadBy, type TypedValueContext, type TypedValueResult } from './parameterizeTypedValues.js'
export { analyzeStepStructure, resolveAssertionRatioMax, DEFAULT_ASSERTION_RATIO_MAX, type StepStructureAnalysis } from './stepStructure.js'
export { ensureHelperImports } from './ensureHelperImports.js'
export { findUrlValueHardcodes, describeUrlValueHardcode, type UrlValueField, type UrlValueHardcode } from './parameterizeUrlValues.js'
export { urlPartsOf } from './urlChecks.js'
export {
  planNotSavedMessage, planSavedNumberProblems, planUrlDataProblems, planLinkProblems, planUnpickedSetProblems, stepProblemsMessage, stepFindingLines, checkProposedSteps,
  checkTestSteps, planCheckKindsSaid, refusalBudget, MAX_PLAN_REFUSALS, PLAN_CHECK_REASONS,
  type PlanCheckContext, type PlanCheckKind, type PlanCheckResult,
  fixProblemsMessage, checkScript, scriptFindingSays, scriptFindingsSaid, occurrencesAdded, stoppingOccurrences,
  scriptCheckContextOf, type ScriptCheckContext, type ScriptFinding, type AddedOccurrence,
} from './outputChecks.js'
export { scanAntiPatterns, findAntiPatterns, SCRIPT_CHECKS, ANTI_PATTERN_IDS, type AntiPatternId, type AntiPatternScan } from './antiPatterns.js'
export { findUnawaitedCode, describeUnawaitedCode } from './unawaitedCode.js'
export { findAppAddressChecks, describeAppAddressCheck, type AppAddressCheck } from './sanitizeGotoUrls.js'
export { applySourceRewrites, saveAppAddressesAsPaths, type SourceRewriteContext, type SourceRewriteResult } from './applySourceRewrites.js'
export { extractUrlsFromSteps, planStartUrl } from './sanitizeGotoUrls.js'
export { rewriteRoleAsTagSelectors, type RoleAsTagRewriteResult } from './rewriteRoleAsTagSelectors.js'
export {
  deriveAssertionInputContext,
  type AssertionGenContextPatch,
} from './deriveAssertionInputContext.js'
// The two-set derivers (deriveAssertionExpectedValuesContext +
// deriveFillCallInputContext) and their setId helpers were retired —
// the unified model reads all data via readData.
