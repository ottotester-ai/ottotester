/**
 * Heal quality section — four charts off the
 * `/bi/charts/heal-quality` endpoint, rendered through the shared
 * `<QualityChartsSection>` engine:
 *
 *   - HQI trend over time (line, runs on X, HQI on Y)
 *   - Per-dimension HQI radar (4 axes — intentPreservation +
 *     repairCorrectness + oraclePreservation + patchMinimality)
 *   - Per-heal HQI distribution histogram (10-point bins)
 *   - Delta-flag rate over time (stacked area, 5 flags)
 *
 * Notable HQI-specific bits:
 *
 *   - The healer rubric is consolidated to four fixed dimensions.
 *     The radar plots all four every time — no N/A-able axis remains
 *     (the former `robustnessImprovement` axis, which dropped out when
 *     no heal in the window had a flake dimension, is gone; its signal
 *     folded into `repairCorrectness`).
 *
 *   - The 5th delta-flag series ("re-run failed") is derived
 *     server-side from `!deltaFlags.healedTestPassed` so the chart
 *     payload reads as a flag rather than a negated boolean.
 */
import { useMemo } from 'react'
import { biAPI, type BiFilter, type HealQualityChartsPayload } from '@/lib/api'
import { QualityChartsSection } from './qualityCharts/QualityChartsSection'
import { dimensionAxis } from './qualityCharts/dimensionDefinitions'
import type { QualityChartsConfig } from './qualityCharts/types'

interface Props {
  filter: BiFilter
}

export function HealQualitySection({ filter }: Props) {
  const config = useMemo<QualityChartsConfig<HealQualityChartsPayload>>(
    () => ({
      queryKey: ['bi', 'heal-quality', filter],
      fetcher: () => biAPI.healQuality(filter),
      trend: {
        title: 'Mean HQI over time',
        tooltip:
          "Per-heal Heal Quality Index (0–100), one point per audited heal, oldest on the left. HQI is the auditor's composite of four scores, each given a fixed weight: Covers test objective, Fixes the real cause, Checks not weakened and Makes the smallest needed change.",
        yAxisName: 'HQI',
        seriesName: 'HQI',
        points: data =>
          data.hqiTrend.map(p => ({ completedAt: p.completedAt, value: p.hqi })),
        emptyMessage: 'No HQI data in this window.',
      },
      radar: {
        title: 'Per-dimension mean (0–4)',
        tooltip:
          'Radar showing the average score on each HQI dimension across heals in the window. Lower-scoring spokes drag the composite down.',
        // Four fixed axes, always plotted — no N/A-able
        // dimension remains after robustnessImprovement was removed.
        data: data => {
          if (!data.radar) return null
          const r = data.radar
          return {
            axes: [
              dimensionAxis('intentPreservation', r.intentPreservation),
              dimensionAxis('repairCorrectness', r.repairCorrectness),
              dimensionAxis('oraclePreservation', r.oraclePreservation),
              dimensionAxis('patchMinimality', r.patchMinimality),
            ],
          }
        },
        emptyMessage: 'No heal audits in this window.',
      },
      distribution: {
        title: 'Per-heal HQI distribution',
        tooltip:
          'Histogram of individual heal HQI scores. A right-leaning distribution means most heals are high-quality; a long left tail flags problem heals worth opening individually (a heal whose re-run still failed, or one that dropped a planned assertion).',
        xAxisName: 'HQI bucket',
        yAxisName: 'heals',
        buckets: data => data.distribution,
        emptyMessage: 'No heal audits in this window.',
      },
      flagRate: {
        title: 'Delta-flag rate',
        tooltip:
          "Daily count of audited heals tripping each deterministic delta-scan flag (anti-pattern introduced by the heal, test removed/skipped, re-run still failed). Spikes suggest a healer prompt regression or a new failure mode the pre-scan caught.",
        yAxisName: 'flagged heals',
        points: data => data.flagRate,
        series: [
          { name: 'Empty assertion', key: 'introducedEmptyAssertion' },
          { name: 'URL regex OR', key: 'introducedUrlRegexOr' },
          { name: 'Silent skip guard', key: 'introducedSilentSkipGuard' },
          { name: 'Whole page visible', key: 'introducedWholePageVisible' },
          { name: "Check that can't fail", key: 'introducedCantFail' },
          { name: 'Failure caught', key: 'introducedCaughtCheck' },
          { name: 'Sign-in page check', key: 'introducedSignInPageCheck' },
          { name: 'Yes-or-no check', key: 'introducedYesNoCheck' },
          { name: 'Removed/skipped', key: 'testRemovedOrSkipped' },
          { name: 'Re-run failed', key: 'healedTestReRunFailed' },
        ],
        emptyMessage: 'No flagged heals in this window.',
      },
    }),
    [filter],
  )

  return <QualityChartsSection config={config} />
}
