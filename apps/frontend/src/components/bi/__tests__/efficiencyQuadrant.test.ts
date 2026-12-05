/**
 * Quality-vs-cost scatter on the Model Leaderboard.
 *
 * The chart's whole claim is "top-left is where the efficient models are."
 * That claim is only true if cost is on X ascending and quality on Y
 * ascending — swap either and the chart silently means the opposite while
 * still rendering perfectly. A render test cannot see that; these can.
 */
import { describe, it, expect } from 'vitest'
import { buildEfficiencyOption } from '@/components/bi/ModelComparisonSection'
import type { ModelLeaderboardRow } from '@/lib/api'

function row(over: Partial<ModelLeaderboardRow> = {}): ModelLeaderboardRow {
  return {
    model: 'openrouter:acme/fast-1',
    runCount: 10,
    scoreCount: 10,
    meanQuality: 60,
    costCentsPerTest: 20,
    tokensPerRun: null,
    durationMsPerRun: null,
    itersPerRun: null,
    qualityPerDollar: null,
    ...over,
  }
}

type Axis = { type?: string; min?: number; max?: number; name?: string }
type Series = {
  data: { value: [number, number]; name: string; vendorModel: string; symbolSize: number; runCount: number }[]
  labelLayout?: { hideOverlap?: boolean; moveOverlap?: string }
  markLine?: { data: ({ xAxis?: number } | { yAxis?: number })[] }
}
const seriesOf = (o: Record<string, unknown>): Series => (o.series as Series[])[0]
/** Points are sorted by size for draw order, so look them up by name. */
const pointNamed = (o: Record<string, unknown>, name: string) =>
  seriesOf(o).data.find(d => d.name === name)!

describe('buildEfficiencyOption — orientation', () => {
  it('puts cost on X and quality on Y, so top-left is the desirable quadrant', () => {
    const o = buildEfficiencyOption([row({ meanQuality: 72, costCentsPerTest: 5 })], 'PQI')!
    expect(seriesOf(o).data[0].value).toEqual([5, 72])
    expect((o.yAxis as Axis).max).toBe(100)
    expect((o.yAxis as Axis).min).toBe(0)
  })

  it('scales cost logarithmically — model prices span orders of magnitude', () => {
    // On a linear axis the cheap models pile against the Y axis and the
    // comparison happens in the leftmost tenth of the plot.
    const o = buildEfficiencyOption([row()], 'PQI')!
    expect((o.xAxis as Axis).type).toBe('log')
  })

  it('snaps the cost axis to round bounds around the data', () => {
    // echarts prints an explicit min/max as its own boundary label WITHOUT
    // running it through `axisLabel.formatter`, so an unrounded bound renders
    // literally — "310.12800000000004" appeared on the axis before this.
    const o = buildEfficiencyOption(
      [row({ model: 'a', costCentsPerTest: 7 }), row({ model: 'b', costCentsPerTest: 194 })],
      'PQI',
    )!
    expect((o.xAxis as Axis).min).toBe(5)
    expect((o.xAxis as Axis).max).toBe(200)
  })

  it('keeps sub-cent axis ticks readable instead of rounding them to zero', () => {
    // A log axis places ticks at 0.2 and 0.5, not only at the decades, so a
    // genuinely cheap model would have had its whole range labeled "0¢".
    const o = buildEfficiencyOption([row({ costCentsPerTest: 0.3 }), row({ model: 'b', costCentsPerTest: 4 })], 'PQI')!
    const fmt = ((o.xAxis as { axisLabel: { formatter: (v: number) => string } }).axisLabel).formatter
    expect(fmt(0.2)).toBe('0.2¢')
    expect(fmt(0.5)).toBe('0.5¢')
    expect(fmt(1)).toBe('1¢')
    // Big values stay whole — decimals there are noise.
    expect(fmt(200)).toBe('200¢')
    expect(fmt(12.4)).toBe('12¢')
  })

  it('labels both axes with their direction, not just their name', () => {
    const o = buildEfficiencyOption([row()], 'TQI')!
    expect((o.xAxis as Axis).name).toMatch(/cheaper is left/i)
    expect(JSON.stringify(o.yAxis)).toMatch(/TQI/)
    expect(JSON.stringify(o.yAxis)).toMatch(/higher is better/i)
  })
})

describe('buildEfficiencyOption — reference lines', () => {
  it('draws medians of what is actually plotted, not fixed thresholds', () => {
    // A hardcoded "good" line goes stale the moment the roster changes.
    const o = buildEfficiencyOption(
      [
        row({ model: 'a', meanQuality: 40, costCentsPerTest: 10 }),
        row({ model: 'b', meanQuality: 60, costCentsPerTest: 20 }),
        row({ model: 'c', meanQuality: 80, costCentsPerTest: 60 }),
      ],
      'PQI',
    )!
    const lines = seriesOf(o).markLine!.data
    expect(lines).toContainEqual(expect.objectContaining({ xAxis: 20 }))
    expect(lines).toContainEqual(expect.objectContaining({ yAxis: 60 }))
  })

  it('takes the mean of the middle two on an even count', () => {
    const o = buildEfficiencyOption(
      [
        row({ model: 'a', meanQuality: 10, costCentsPerTest: 10 }),
        row({ model: 'b', meanQuality: 20, costCentsPerTest: 20 }),
        row({ model: 'c', meanQuality: 30, costCentsPerTest: 30 }),
        row({ model: 'd', meanQuality: 40, costCentsPerTest: 40 }),
      ],
      'PQI',
    )!
    const lines = seriesOf(o).markLine!.data
    expect(lines).toContainEqual(expect.objectContaining({ xAxis: 25 }))
    expect(lines).toContainEqual(expect.objectContaining({ yAxis: 25 }))
  })
})

describe('buildEfficiencyOption — bubble size', () => {
  it('makes AREA proportional to run count, so radius goes as the square root', () => {
    // The eye compares areas. Radius-proportional sizing would make a 4×
    // sample look 16× heavier.
    const o = buildEfficiencyOption(
      [
        row({ model: 'few', runCount: 25 }),
        row({ model: 'many', runCount: 100 }),
      ],
      'PQI',
    )!
    // Looked up by name, not index: points are sorted biggest-first so the
    // small ones draw on top of the large ones rather than being swallowed.
    const few = pointNamed(o, 'few')
    const many = pointNamed(o, 'many')
    // Radii are MIN + (MAX-MIN)*sqrt(n/maxN): sqrt(25/100)=0.5, sqrt(1)=1.
    const MIN_D = 12
    const MAX_D = 52
    expect(many.symbolSize).toBeCloseTo(MAX_D, 5)
    expect(few.symbolSize).toBeCloseTo(MIN_D + (MAX_D - MIN_D) * 0.5, 5)
  })

  it('normalizes against the largest count present, so huge run counts still fit', () => {
    // Production counts are unbounded; a fixed constant that looks right at
    // 20 runs produces overlapping blobs at 20,000.
    const small = buildEfficiencyOption([row({ runCount: 3 }), row({ model: 'b', runCount: 12 })], 'PQI')!
    const huge = buildEfficiencyOption([row({ runCount: 5_000 }), row({ model: 'b', runCount: 20_000 })], 'PQI')!
    const biggest = (o: Record<string, unknown>) => Math.max(...seriesOf(o).data.map(d => d.symbolSize))
    expect(biggest(small)).toBeCloseTo(biggest(huge), 5)
  })
})

describe('buildEfficiencyOption — models it cannot place', () => {
  it('drops a model with no cost rather than plotting it at zero', () => {
    const o = buildEfficiencyOption(
      [row({ model: 'priced' }), row({ model: 'unpriced', costCentsPerTest: null })],
      'PQI',
    )!
    expect(seriesOf(o).data.map(d => d.name)).toEqual(['priced'])
  })

  it('drops a zero cost too — a log axis has no place to put it', () => {
    const o = buildEfficiencyOption([row({ costCentsPerTest: 0 })], 'PQI')
    expect(o).toBeNull()
  })

  it('returns null when nothing can be plotted, so the caller can say so', () => {
    expect(buildEfficiencyOption([], 'PQI')).toBeNull()
  })

  it('treats a recorded zero and a missing cost the same way', () => {
    // Both are unplottable on a log axis, so both are excluded — which is why
    // the footer says "no cost to plot" rather than "no cost recorded". A
    // recorded zero IS recorded.
    const o = buildEfficiencyOption(
      [row({ model: 'ok' }), row({ model: 'zero', costCentsPerTest: 0 }), row({ model: 'missing', costCentsPerTest: null })],
      'PQI',
    )!
    expect(seriesOf(o).data.map(d => d.name)).toEqual(['ok'])
  })
})

describe('buildEfficiencyOption — labels and hover', () => {
  it('labels the circle with the bare model name and keeps the vendor for hover', () => {
    // Two names per point. Rendering the real 21-model payload showed the full
    // vendor-qualified ids are wide enough to collide however they are laid
    // out; the vendor still disambiguates in the tooltip.
    const o = buildEfficiencyOption([row({ model: 'openrouter:anthropic/claude-haiku-4.5' })], 'PQI')!
    expect(seriesOf(o).data[0].name).toBe('claude-haiku-4.5')
    expect(seriesOf(o).data[0].vendorModel).toBe('anthropic/claude-haiku-4.5')
  })

  it('shifts colliding labels apart rather than dropping them', () => {
    // Every circle stays named. `hideOverlap` was tried first and rendering
    // the real payload showed it dropping a third of the labels — and the
    // survivors still overprinted each other.
    const o = buildEfficiencyOption([row()], 'PQI')!
    expect(seriesOf(o).labelLayout?.moveOverlap).toBe('shiftY')
    expect(seriesOf(o).labelLayout?.hideOverlap).toBe(false)
  })

  it('carries the run count on each point so hover can report the sample size', () => {
    const o = buildEfficiencyOption([row({ runCount: 42 })], 'PQI')!
    expect(seriesOf(o).data[0].runCount).toBe(42)
  })
})

describe('buildEfficiencyOption — realistic payload', () => {
  it('produces finite numbers for a 27-model field spanning 40x in cost', () => {
    // The shape actually on this instance. A log axis is where this breaks:
    // a zero or negative cost yields -Infinity and echarts renders an empty
    // plot with no error, which is exactly the failure a render test would
    // miss too.
    const rows: ModelLeaderboardRow[] = Array.from({ length: 27 }, (_, i) =>
      row({
        model: `openrouter:vendor-${i}/model-${i}`,
        meanQuality: 20 + (i * 71) % 80,
        costCentsPerTest: 0.8 * Math.pow(1.16, i),
        runCount: 1 + (i * 37) % 200,
      }),
    )
    const o = buildEfficiencyOption(rows, 'PQI')!
    const pts = seriesOf(o).data

    expect(pts).toHaveLength(27)
    for (const p of pts) {
      expect(Number.isFinite(p.value[0])).toBe(true)
      expect(p.value[0]).toBeGreaterThan(0)
      expect(Number.isFinite(p.value[1])).toBe(true)
      expect(Number.isFinite(p.symbolSize)).toBe(true)
      // Never so small it vanishes, never so large it swallows its neighbors.
      expect(p.symbolSize).toBeGreaterThanOrEqual(12)
      expect(p.symbolSize).toBeLessThanOrEqual(52)
    }
    for (const line of seriesOf(o).markLine!.data) {
      const v = Object.values(line)[0] as number
      expect(Number.isFinite(v)).toBe(true)
    }
  })

  it('handles a single model without dividing by zero', () => {
    const o = buildEfficiencyOption([row({ runCount: 1 })], 'HQI')!
    expect(seriesOf(o).data[0].symbolSize).toBeCloseTo(52, 5)
  })
})

describe('buildEfficiencyOption — tooltip is inert', () => {
  type Tip = { formatter: (p: { data: unknown }) => string }
  const tipOf = (o: Record<string, unknown>): Tip => o.tooltip as Tip

  it('escapes markup in a model name instead of letting it render', () => {
    // ECharts renders a formatter's string return as HTML, and the model id
    // is operator-configurable free text arriving from stored config.
    const o = buildEfficiencyOption(
      [row({ model: 'openrouter:evil/<img src=x onerror=alert(1)>' })],
      'PQI',
    )!
    const html = tipOf(o).formatter({ data: seriesOf(o).data[0] })

    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
    // The operator still sees what the model is actually called.
    expect(html).toContain('onerror=alert(1)')
  })

  it('escapes quotes and ampersands too, not just angle brackets', () => {
    const o = buildEfficiencyOption([row({ model: `a&b"c'd` })], 'PQI')!
    const html = tipOf(o).formatter({ data: seriesOf(o).data[0] })
    expect(html).toContain('&amp;')
    expect(html).toContain('&quot;')
    expect(html).toContain('&#39;')
  })

  it('still reports the measure, the cost and the run count', () => {
    const o = buildEfficiencyOption(
      [row({ model: 'plain', meanQuality: 63.25, costCentsPerTest: 4.5, runCount: 7, scoreCount: 6 })],
      'PQI',
    )!
    const html = tipOf(o).formatter({ data: seriesOf(o).data[0] })
    expect(html).toContain('PQI: 63.3')
    expect(html).toContain('4.50¢')
    expect(html).toContain('7 runs')
    expect(html).toContain('6 scored')
  })

  it('says "1 run", not "1 runs"', () => {
    const o = buildEfficiencyOption([row({ runCount: 1 })], 'PQI')!
    const html = tipOf(o).formatter({ data: seriesOf(o).data[0] })
    expect(html).toContain('1 run ')
    expect(html).not.toContain('1 runs')
  })
})
