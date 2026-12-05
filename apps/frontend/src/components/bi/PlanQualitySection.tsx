/**
 * Plan quality section — four charts off the
 * `/bi/charts/plan-quality` endpoint, rendered through the shared
 * `<QualityChartsSection>` engine:
 *
 *   - PQI trend over time (line, runs on X, PQI on Y)
 *   - Per-dimension PQI radar (3 axes — objectiveCompletion +
 *     oracleQuality + stepExecutability, after consolidation)
 *   - Per-plan PQI distribution histogram (10-point bins)
 *   - Pre-scan flag rate over time (stacked area, 5 flags)
 *
 * Notable PQI-specific bit the generic doesn't know about:
 *
 *   - Pre-scan flag rate stacks 5 flag types vs TQI's 3
 *     anti-patterns. Both fit the generic's `flagRate.series` shape.
 *
 * No N/A-aware axis remains: `instructionAdherence` was merged into
 * `objectiveCompletion`, so all three dimensions are always present.
 * All three are scored per test; an older plan's objective score was
 * scored once for the plan and counts once.
 */
import { useMemo } from 'react'
import { biAPI, type BiFilter, type PlanQualityChartsPayload } from '@/lib/api'
import { QualityChartsSection } from './qualityCharts/QualityChartsSection'
import { dimensionAxis } from './qualityCharts/dimensionDefinitions'
import type { QualityChartsConfig } from './qualityCharts/types'

interface Props {
  filter: BiFilter
}

export function PlanQualitySection({ filter }: Props) {
  const config = useMemo<QualityChartsConfig<PlanQualityChartsPayload>>(
    () => ({
      queryKey: ['bi', 'plan-quality', filter],
      fetcher: () => biAPI.planQuality(filter),
      trend: {
        title: 'Mean PQI over time',
        tooltip:
          "Run-level Plan Quality Index (0–100), one point per plan audited, oldest on the left. PQI is the auditor's composite of three scores, each given a fixed weight: Covers test objective, Strong checks and Steps can run.",
        yAxisName: 'PQI',
        seriesName: 'PQI',
        points: data =>
          data.pqiTrend.map(p => ({ completedAt: p.completedAt, value: p.pqi })),
        emptyMessage: 'No PQI data in this window.',
      },
      radar: {
        title: 'Per-dimension mean (0–4)',
        tooltip:
          'Radar showing the average score on each of the three PQI dimensions across runs in the window. Lower-scoring spokes drag the composite down.',
        data: data => {
          if (!data.radar) return null
          const r = data.radar
          return {
            axes: [
              dimensionAxis('objectiveCompletion', r.objectiveCompletion),
              dimensionAxis('oracleQuality', r.oracleQuality),
              dimensionAxis('stepExecutability', r.stepExecutability),
            ],
          }
        },
        emptyMessage: 'No plan audits in this window.',
      },
      distribution: {
        title: 'Per-plan PQI distribution',
        tooltip:
          'Histogram of individual plan PQI scores. A right-leaning distribution means most plans are high-quality; a long left tail flags problem plans worth opening individually.',
        xAxisName: 'PQI bucket',
        yAxisName: 'plans',
        buckets: data => data.distribution,
        emptyMessage: 'No plan audits in this window.',
      },
      flagRate: {
        title: 'Pre-scan flag rate',
        tooltip:
          'Daily count of plans tripping each deterministic pre-scan flag (tests with no expects, outcome step missing an expect, weak expectation, duplicate test names, role without matching fixture). Spikes suggest a planner prompt regression or a new failure mode the pre-scan caught before the LLM judge did.',
        yAxisName: 'flags raised',
        points: data => data.flagRate,
        series: [
          { name: 'No expects', key: 'testWithNoExpects' },
          { name: 'Outcome missing', key: 'outcomeStepMissingExpect' },
          { name: 'Weak expectation', key: 'weakExpect' },
          { name: 'Duplicate names', key: 'duplicateTestNames' },
          { name: 'Missing fixture', key: 'missingFixtureForRole' },
        ],
        emptyMessage: 'No flagged plans in this window.',
      },
    }),
    [filter],
  )

  return <QualityChartsSection config={config} />
}
