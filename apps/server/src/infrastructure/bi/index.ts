/**
 * `infrastructure/bi/` — Mongo-backed storage primitives for the BI
 * workstream. Holds the `MetricsRepository` interface
 * + Mongo implementation, the cost-calculation helper, and the
 * one-time seed that bootstraps `bi.modelPricing` from the legacy TS
 * price table at first install.
 *
 * Per the project's three-layer rule, this module is infrastructure:
 * the interface is a horizontal mechanical primitive that any
 * project doing BI on Mongo would replicate verbatim. The swap seam
 * for ClickHouse / Postgres / DuckDB is right here — when BI outgrows
 * Mongo, replace `MongoMetricsRepository` with a new impl and the
 * application layer doesn't move.
 *
 * The materialization function — which reads from domain repos at
 * run-end to build the per-run rollup — is NOT in this module; it
 * lives in `application/bi/` because it's a product-specific
 * orchestration concern, not a primitive.
 */
export type {
  MetricsRepository,
  RunMetricsInput,
  RunMetricsCostFields,
  LateChargeOutcome,
  ModelPricingUpsert,
  ModelPricingDiscoveryInput,
  RunMetricsFilter,
  RunOutcome,
  RunScoreInput,
  RunScoreFilter,
  RunPlanScoreInput,
  RunPlanScoreFilter,
  RunHealScoreInput,
  RunHealScoreFilter,
  CandidateScoreInput,
  CandidateScoreFilter,
  AgentExecutionInput,
} from './mongoMetricsRepository.js'
export { getMetricsRepository, UnreadableScoreError, planObjectiveOf, planObjectiveSamples, scoresObjectivePerTest } from './mongoMetricsRepository.js'
export type { OverridableCapability, ScriptReviewGroup, PlanReviewRow, TestReviews } from './mongoMetricsRepository.js'
// The one rule for "this proposal score holds a real grade", for every
// reader of proposal scores.
export { isGradedCandidateScore } from '@server/db/biModels/CandidateScore.js'
// The steps a proposal records as having removed a test before the save,
// for the grading job's payload check.
export { REMOVED_BEFORE_SAVE_BY } from '@server/db/biModels/CandidateScore.js'
export { seedModelPricingIfEmpty } from './seed.js'
export {
  computeRunCostCents,
  lookupPricingFromRows,
  ensureModelPriced,
  type TokenRollupRow,
  type PerModelCost,
  type EnsureModelPricedOutcome,
} from './pricing.js'
// The model catalog refresh. One runner over a table of sources;
// each source's own fetch and converter stay exported for the tests and the
// seed-file script that drive them directly.
export {
  refreshCatalogSource,
  refreshCommunityDetails,
  refreshSupplierListing,
  type CommunityDetailsOutcome,
  type ListingOutcome,
} from './modelCatalog/refresh.js'
export { supplierListingEnabled } from './modelCatalog/supplierLists.js'
export {
  CATALOG_SOURCES,
  catalogSource,
  offUntilKey,
  type CatalogSource,
  type CatalogSourceId,
} from './modelCatalog/sources.js'
export { toPricingRow } from './modelCatalog/pricingRow.js'
export {
  fetchUpstreamRateCard,
  detectExtremeSwings,
  UPSTREAM_URL,
  EXTREME_SWING_MULTIPLIER,
  type RefreshLog,
  type RefreshOutcome,
  type PricingSwing,
  type CurrentRate,
} from './modelCatalog/rateCard.js'
export {
  fetchAggregatorCatalog,
  fetchAggregatorPage,
  CATALOG_URL,
} from './modelCatalog/aggregator.js'
export {
  convertAggregatorToRows,
  priceToCentsPer1M,
  type AggregatorModelEntry,
  type AggregatorCatalogResponse,
} from './modelCatalog/aggregatorConverter.js'
export {
  getHintRetrievalRepository,
  injectedHintIds,
  type HintRetrievalRepository,
  type RecordHintRetrievalInput,
  type HintRetrievalFilter,
  type HintRetrievalAgentPhase,
  type RetrievalScoreEntry,
  type ShownHintsSummary,
  type ShownHint,
} from './hintRetrievalRepository.js'
