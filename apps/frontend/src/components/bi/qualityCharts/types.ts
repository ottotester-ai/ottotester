/**
 * Config interface for `<QualityChartsSection>` — the generic
 * component that drives the Test / Plan / Heal / CQI "Charts" tabs.
 * Each tab supplies a config of this shape; the section renders its
 * cards uniformly off it. `trend` and `distribution` are always
 * present; `radar` (3+ dimensions) OR `dimensionBar` (2 dimensions)
 * carries the per-dimension mean; `flagRate` is present only for a
 * rubric with deterministic flags (CQI has none). So a config yields
 * three to four cards. Radar and flagRate are optional,
 * and there is a two-dimension bar alternative.
 *
 * The three quality tabs render the same four-card layout with the
 * same loading/error/empty-state behavior. Pre-extraction the Test
 * and Plan tabs were two ~180-line near-duplicate components, and a
 * naive Heal addition would have tripled the duplication. The
 * generic + thin config pattern lets a new quality dimension (or a
 * styling tweak across all three) be a one-file edit rather than
 * three.
 *
 * Design notes:
 *
 *   - **Each chart's data is a lambda over the payload, not the
 *     payload directly.** Lets each tab map its shape ({pqiTrend,
 *     hqiTrend, tqiTrend}) into the generic's `{completedAt, value}`
 *     shape without naming everything `value` upstream — payload
 *     fields keep their domain-meaningful names.
 *
 *   - **The radar config returns a pre-filtered axes list.** When a
 *     dimension is genuinely absent across the window, the config
 *     DROPS THE AXIS rather than plotting 0. A zero would visually
 *     read as a failing dimension, which is the wrong conclusion. The
 *     radar.data lambda is responsible for that decision per-metric;
 *     the generic just renders the axes it receives. (Now that the
 *     plan and heal rubrics are fixed-axis, so no tab currently drops
 *     an axis — the capability is retained for any future nullable
 *     dimension.)
 *
 *   - **Footnote text is per-metric.** The radar can carry a
 *     plain-language caption (e.g. "instruction adherence averaged
 *     across 12 of 30 runs") rendered under the chart — composed by
 *     the per-tab config since the wording is metric-specific.
 *
 *   - **No layout knobs.** Every quality tab uses the same 2-col
 *     grid, same chart heights (300px), same ChartShell padding.
 *     Adding a per-tab override would be sprawl; we want all three
 *     tabs to move together by default.
 */

export interface QualityChartsConfig<TPayload> {
  /** React-query cache key. The generic prepends the scope key
   * (admin / org:<id>) automatically so callers don't repeat it. */
  queryKey: readonly unknown[]

  /** Fetcher invoked by react-query. Throws on non-2xx. */
  fetcher: () => Promise<TPayload>

  /** Trend chart (line, oldest-on-the-left). */
  trend: {
    /** Card title, e.g. "Mean TQI over time". */
    title: string
    /** Tooltip (i-icon) text — explains what the chart shows. */
    tooltip: string
    /** Y-axis name, typically the metric label (TQI / PQI / HQI). */
    yAxisName: string
    /** ECharts series name shown in tooltips. */
    seriesName: string
    /** Map payload → series points (oldest-first). */
    points: (data: TPayload) => Array<{ completedAt: string; value: number }>
    /** Empty-state message when `points` is empty. */
    emptyMessage: string
  }

  /** Per-dimension mean radar (0–4 axes). OPTIONAL: a rubric with fewer
   * than three dimensions can't form a polygon, so it supplies
   * `dimensionBar` instead. A config gives one or the
   * other, never both. */
  radar?: {
    title: string
    tooltip: string
    /** Map payload → radar shape. Return `null` when there's
     * nothing to show (no audited rows in window). The `axes` list
     * is rendered as-is — drop N/A axes here, don't plot zeros. */
    data: (
      data: TPayload,
    ) => null | {
      // `id` is the dimension key (`objectiveCompletion`, …) — present
      // when the axis maps to a known audit dimension, so the section
      // below the radar can render its meaning legend. Absent
      // for any future non-dimension axis.
      axes: Array<{ name: string; value: number; max?: number; id?: string }>
      footer?: string | null
    }
    emptyMessage: string
  }

  /** Per-dimension mean bar chart (0–4), the two-dimension alternative to
   * `radar` (CQI has requirementsFidelity + testability,
   * which a radar can't draw). Same meaning-legend treatment as the radar:
   * each bar's `id` drives the DimensionLegend below the card. A config
   * supplies either this or `radar`, not both. */
  dimensionBar?: {
    title: string
    tooltip: string
    /** Y-axis name, e.g. "Mean score (0–4)". */
    yAxisName: string
    /** Map payload → bars. Return `null` when there's nothing to show. */
    data: (
      data: TPayload,
    ) => null | {
      bars: Array<{ name: string; value: number; max?: number; id?: string }>
      footer?: string | null
    }
    emptyMessage: string
  }

  /** Per-row distribution histogram (10-point bins by convention,
   * but the bin count is data-driven from the payload). */
  distribution: {
    title: string
    tooltip: string
    /** X-axis name, e.g. "TQI bucket". */
    xAxisName: string
    /** Y-axis name (row noun plural), e.g. "tests", "plans", "heals". */
    yAxisName: string
    /** Map payload → buckets. Each bucket is the LOWER edge of a
     * 10-point bin (0, 10, 20, …, 90); the chart renders
     * `${bucket}–${bucket+9}` labels. */
    buckets: (data: TPayload) => Array<{ bucket: number; count: number }>
    emptyMessage: string
  }

  /** Flag-rate stacked area chart over time. The set of flag
   * series varies per metric (TQI has 3 anti-patterns, PQI has 5
   * pre-scan flags, HQI has 5 delta flags). OPTIONAL: a rubric with no
   * deterministic flags (CQI) omits it and the section
   * renders one fewer card. */
  flagRate?: {
    title: string
    tooltip: string
    yAxisName: string
    /** Day-keyed rows; each row has `date` plus one numeric field
     * per series. Sorted oldest-first. The inline index signature
     * lets the per-tab payload row types (`AntiPatternRatePoint`,
     * `PqiFlagRatePoint`, `HqiDeltaFlagRatePoint`) flow through
     * without a cast — each declares `date: string` plus number
     * fields whose names match the `series[].key` strings below. */
    points: (data: TPayload) => ReadonlyArray<FlagRateRow>
    /** Series specs — `name` is the legend label; `key` is the
     * field on each point to pull the count from. */
    series: ReadonlyArray<{ name: string; key: string }>
    emptyMessage: string
  }
}

/** Row shape the flag-rate chart consumes. The engine only needs
 * `date` for the X-axis; per-series counts are read via the
 * `series[].key` strings declared alongside (each per-tab payload
 * row type declares those keys explicitly, so this loose contract
 * doesn't lose static safety at the consumer — it just lets each
 * payload's flag-rate row type satisfy the generic without an
 * index signature). */
export interface FlagRateRow {
  readonly date: string
}
