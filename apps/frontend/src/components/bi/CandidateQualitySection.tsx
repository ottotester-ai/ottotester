/**
 * CQI charts section — three cards off the
 * `/bi/charts/candidate-quality` endpoint, rendered through the shared
 * `<QualityChartsSection>` engine:
 *
 *   - Mean CQI over time (line, one point per after-refiner candidate)
 *   - Per-dimension mean (BAR, not radar — CQI has only two dimensions,
 *     requirement fidelity + testability, which a radar can't draw)
 *   - Per-candidate CQI distribution histogram (10-point bins)
 *
 * All three show the AFTER-REFINER (final) score; the proposer-vs-refiner
 * comparison lives in the Table's two columns (and the Model Leaderboard,
 * slice 3c). CQI has no deterministic flags, so it omits the flag-rate card
 * the plan/test/heal sections carry — the engine renders one fewer card.
 */
import { useMemo } from 'react'
import { biAPI, type BiFilter, type CandidateQualityChartsPayload } from '@/lib/api'
import { QualityChartsSection } from './qualityCharts/QualityChartsSection'
import { dimensionAxis } from './qualityCharts/dimensionDefinitions'
import type { QualityChartsConfig } from './qualityCharts/types'

interface Props {
  filter: BiFilter
}

export function CandidateQualitySection({ filter }: Props) {
  const config = useMemo<QualityChartsConfig<CandidateQualityChartsPayload>>(
    () => ({
      queryKey: ['bi', 'candidate-quality', filter],
      fetcher: () => biAPI.candidateQuality(filter),
      trend: {
        title: 'Mean CQI over time',
        tooltip:
          'Daily mean Candidate Quality Index (0–100) of the final, after-refiner candidates, oldest on the left. CQI weights requirement fidelity 60% and testability 40%.',
        yAxisName: 'CQI',
        seriesName: 'CQI',
        points: data => data.cqiTrend.map(p => ({ completedAt: p.completedAt, value: p.cqi })),
        emptyMessage: 'No CQI data in this window.',
      },
      dimensionBar: {
        title: 'Per-dimension mean (0–4)',
        tooltip:
          'Average score (0–4) on the two things a proposed test is graded on: how well it matches the requirement, and whether it can be tested.',
        yAxisName: 'Mean score (0–4)',
        data: data => {
          if (!data.dimensionMean) return null
          const d = data.dimensionMean
          return {
            bars: [
              dimensionAxis('requirementsFidelity', d.requirementsFidelity),
              dimensionAxis('testability', d.testability),
            ],
          }
        },
        emptyMessage: 'No candidate scores in this window.',
      },
      distribution: {
        title: 'Per-candidate CQI distribution',
        tooltip:
          'Histogram of individual after-refiner candidate CQI scores. A right-leaning distribution means most proposals are strong; a long left tail flags weak proposals worth opening.',
        xAxisName: 'CQI bucket',
        yAxisName: 'candidates',
        buckets: data => data.distribution,
        emptyMessage: 'No candidate scores in this window.',
      },
    }),
    [filter],
  )

  return <QualityChartsSection config={config} />
}
