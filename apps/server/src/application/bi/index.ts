/**
 * `application/bi/` — admin analytics about how the agents and runs
 * perform. Nothing else.
 *
 * That means cost, model usage, pricing, agent quality scores and run
 * drill-downs. Its readers are admins: superadmin screens and evaluation
 * tools today, and possibly a workspace admin's own slice through a second
 * route later. It answers "how well and how cheaply are the agents
 * working?", never "how well is this application tested?".
 *
 * NOT here: test reporting, meaning how well an application or variant is
 * tested. That includes coverage. It lives in `application/testReporting/`
 * (coverage in `testReporting/coverage/`), even when it reads data stored
 * in the analytics database. Where data is stored does not decide where
 * its code goes. Before adding a function here, check that it describes
 * the agents, not the application under test.
 *
 * What it holds:
 *   - `materializeRunMetrics`: the hook that runs when a run finishes.
 *     It builds the per-run rollup from the domain repositories and the
 *     run's `TokenTracker`, then writes it through the `infrastructure/bi/`
 *     repository.
 *   - Dashboard service helpers: they turn `MetricsRepository` reads into
 *     chart-ready payloads for the admin analytics routes. The storage
 *     boundary is in `infrastructure/bi/`; this module owns which charts,
 *     filters and time windows exist.
 *
 * Per the project's three-layer rule, materialization is application
 * work (reads from domain repos, ottotester-specific aggregate
 * shape), not a horizontal infra primitive. The "would another
 * project clone this verbatim?" test fails for the rollup logic
 * itself; passes for the Mongo repository sitting under it.
 */
export { materializeRunMetrics } from './materialization.js'
export type { MaterializationInputs } from './materialization.js'
export {
  getToolCallsByAgent,
  getCostByAgent,
  getTokensByModel,
  getRunDrillDown,
  getKpiSummary,
  getQualityCharts,
  getPlanQualityCharts,
  getHealQualityCharts,
  getCandidateQualityCharts,
  getEfficiencyCharts,
  getActivityCharts,
  getAgentMemoryCharts,
  getModelComparisonCharts,
  getRecentRunsForPicker,
  getRecentRunsWithTraceLinks,
  getDistinctModelsForPicker,
  RUN_AGENTS,
  decodeRunType,
  MODEL_COMPARISON_AGENTS,
} from './dashboardService.js'
export type {
  DashboardFilter,
  ToolCallsByAgentPayload,
  ToolCallsByAgentRow,
  CostByAgentPayload,
  CostByAgentRunRow,
  TokensByModelPayload,
  TokensByModelSeries,
  TokensByModelPoint,
  RunDrillDownPayload,
  RunPlanRadar,
  RunHealRadar,
  KpiSummaryPayload,
  QualityChartsPayload,
  TqiTrendPoint,
  TqiRadar,
  TqiDistributionBucket,
  AntiPatternRatePoint,
  PlanQualityChartsPayload,
  PqiTrendPoint,
  PqiRadar,
  PqiDistributionBucket,
  PqiFlagRatePoint,
  HealQualityChartsPayload,
  HqiTrendPoint,
  HqiRadar,
  HqiDistributionBucket,
  HqiDeltaFlagRatePoint,
  CandidateQualityChartsPayload,
  CqiTrendPoint,
  CqiDimensionMean,
  CqiDistributionBucket,
  EfficiencyChartsPayload,
  CacheHitRatioRow,
  WallClockRow,
  PassRateVsCostPoint,
  ActivityChartsPayload,
  IterationsByAgentRow,
  TopToolRow,
  ScheduleHeatmapCell,
  AgentMemoryChartsPayload,
  AgentMemoryHintRow,
  ModelComparisonPayload,
  ModelComparisonAgent,
  ModelComparisonDimension,
  ModelDimensionDistribution,
  ModelLeaderboardRow,
  ModelTrendSeries,
  ModelTrendPoint,
  RunPickerRow,
  RunPickerFilter,
  TracedRunRow,
} from './dashboardService.js'
export {
  getTestQualityReport,
  getPlanQualityReport,
  getHealQualityReport,
  getCandidateQualityReport,
  getTestCostReport,
  REPORT_ROW_CAP,
} from './qualityReports.js'
export type {
  QualityReport,
  TestQualityReportRow,
  PlanQualityReportRow,
  HealQualityReportRow,
  CandidateQualityReportRow,
  CandidatePassBlock,
  TestQualityEvidence,
  HealQualityEvidence,
  TestCostRow,
  ReportScope,
  RowEfficiency,
} from './qualityReports.js'
export {
  testQualityReportToCsv,
  planQualityReportToCsv,
  healQualityReportToCsv,
  candidateQualityReportToCsv,
  testCostReportToCsv,
  parseCsvMode,
} from './qualityReportsCsv.js'
export type { CsvMode } from './qualityReportsCsv.js'
export {
  getHintEfficacyReport,
  EFFICACY_REPORT_ROW_CAP,
} from './efficacyReport.js'
export type {
  HintEfficacyReport,
  HintEfficacyRow,
  EfficacyCorpusRollup,
} from './efficacyReport.js'
export { scoreBand, SCORE_BAND_LABEL, SCORE_BAND_MIN } from './scoreBands.js'
export type { ScoreBand } from './scoreBands.js'
