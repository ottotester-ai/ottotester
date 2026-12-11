/**
 * Test quality section — four charts off the
 * `/bi/charts/quality` endpoint, rendered through the shared
 * `<QualityChartsSection>` engine:
 *
 *   - TQI trend over time (line, runs on X, mean TQI on Y)
 *   - Per-dimension TQI radar (pentagon)
 *   - Per-test TQI distribution histogram (10-point bins)
 *   - Anti-pattern flag rate over time (stacked area, 3 flags)
 *
 * The four-chart layout and option shapes live in
 * `qualityCharts/QualityChartsSection.tsx`. This file is the TQI
 * adapter: maps the QualityChartsPayload into the generic config
 * shape. Plan / Heal quality sit alongside as sibling configs.
 */
import { useMemo } from 'react'
import { biAPI, type BiFilter, type QualityChartsPayload } from '@/lib/api'
import { QualityChartsSection } from './qualityCharts/QualityChartsSection'
import { dimensionAxis } from './qualityCharts/dimensionDefinitions'
import type { QualityChartsConfig } from './qualityCharts/types'

interface Props {
  filter: BiFilter
}

export function QualitySection({ filter }: Props) {
  const config = useMemo<QualityChartsConfig<QualityChartsPayload>>(
    () => ({
      queryKey: ['bi', 'quality', filter],
      fetcher: () => biAPI.quality(filter),
      trend: {
        title: 'Mean TQI over time',
        tooltip:
          "Run-level mean Test Quality Index (0–100), one point per run, oldest on the left. TQI is the auditor's composite of five scores: Covers test objective, Strong checks, Reliable on re-runs, Finds elements reliably and Easy to maintain.",
        yAxisName: 'TQI',
        seriesName: 'Mean TQI',
        points: data =>
          data.tqiTrend.map(p => ({ completedAt: p.completedAt, value: p.tqi })),
        emptyMessage: 'No TQI data in this window.',
      },
      radar: {
        title: 'Per-dimension mean (0–4)',
        tooltip:
          'Radar showing the average score (0–4) on each of the five TQI dimensions across all tests in the window. Spots which dimensions are dragging the composite down.',
        // Labels + ids come from the shared dimension-definitions map
        //  so the radar axis text and the meaning legend below
        // it never drift; the map's Sentence-case labels also keep the
        // camelCase schema field names off the chart.
        data: data => {
          if (!data.radar) return null
          const r = data.radar
          return {
            axes: [
              dimensionAxis('behaviorCorrectness', r.behaviorCorrectness),
              dimensionAxis('assertionQuality', r.assertionQuality),
              dimensionAxis('flakeResistance', r.flakeResistance),
              dimensionAxis('locatorStrategy', r.locatorStrategy),
              dimensionAxis('maintainability', r.maintainability),
            ],
          }
        },
        emptyMessage: 'No per-test scores in this window.',
      },
      distribution: {
        title: 'Per-test TQI distribution',
        tooltip:
          'Histogram of individual test TQI scores. A right-leaning distribution means most tests are high-quality; a long left tail flags problem tests worth opening individually.',
        xAxisName: 'TQI bucket',
        yAxisName: 'tests',
        buckets: data => data.distribution,
        emptyMessage: 'No per-test scores in this window.',
      },
      flagRate: {
        title: 'Anti-pattern flag rate',
        tooltip:
          "Daily count of tests in the window that triggered each anti-pattern (empty assertion, URL regex OR, silent skip guard, whole page visible, a check that can't fail, a failure caught, a sign-in page check, a yes-or-no check). A high count suggests a prompt regression or an app pattern that's tripping the deterministic detector.",
        yAxisName: 'flagged tests',
        points: data => data.antiPatternRate,
        series: [
          { name: 'Empty assertion', key: 'emptyAssertion' },
          { name: 'URL regex OR', key: 'urlRegexOr' },
          { name: 'Silent skip guard', key: 'silentSkipGuard' },
          { name: 'Whole page visible', key: 'wholePageVisible' },
          { name: "Check that can't fail", key: 'cantFail' },
          { name: 'Failure caught', key: 'caughtCheck' },
          { name: 'Sign-in page check', key: 'signInPageCheck' },
          { name: 'Yes-or-no check', key: 'yesNoCheck' },
        ],
        emptyMessage: 'No flagged tests in this window.',
      },
    }),
    [filter],
  )

  return <QualityChartsSection config={config} />
}
