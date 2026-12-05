/**
 * Single 0–4 dimension radar for the per-run Analytics drill-down.
 * The cross-run quality tabs render their radar through the
 * four-chart `QualityChartsSection` engine; the per-run page needs just
 * one radar per quality stage (TQI / PQI / HQI), so this is a small
 * standalone renderer.
 *
 * The echarts option mirrors `buildRadarOption` in `qualityCharts/`;
 * kept separate rather than importing that helper because its parameter
 * type is coupled to the section's config shape. The duplication is a
 * dozen lines of pure option-building — cheaper than the coupling.
 *
 * N/A axes: a dimension whose value is `null`/`undefined` is dropped
 * from the radar so a missing dimension doesn't read as a real zero.
 * The caller still lists it as "N/A" in the numeric breakdown. (Today
 * no quality stage emits an N/A-able dimension — the planner and
 * healer rubrics are fixed-axis — but the capability is retained for any
 * future nullable dimension.) Returns `null` when fewer than three real
 * axes remain — a radar needs three to be meaningful — so the caller can
 * fall back to numbers only.
 */
import ReactECharts from 'echarts-for-react'

export interface RadarAxis {
  name: string
  value: number | null | undefined
}

/** Break a label onto lines of about 12 characters, at spaces. A single
 * word longer than a line ("Maintainability") is split in half with a
 * hyphen, since a radar label cannot overflow its chart. */
export function wrapAxisName(name: string): string {
  const lines: string[] = []
  for (const word of name.split(' ')) {
    if (word.length > 12) {
      const cut = Math.ceil(word.length / 2)
      lines.push(`${word.slice(0, cut)}-`, word.slice(cut))
      continue
    }
    const last = lines.length - 1
    if (last >= 0 && !lines[last].endsWith('-') && lines[last].length + 1 + word.length <= 12) {
      lines[last] += ` ${word}`
    } else {
      lines.push(word)
    }
  }
  return lines.join('\n')
}

export function DimensionRadar({ axes, color }: { axes: RadarAxis[]; color?: string }) {
  const real = axes.filter(
    (a): a is { name: string; value: number } => typeof a.value === 'number',
  )
  if (real.length < 3) return null

  const option = {
    tooltip: {},
    radar: {
      indicator: real.map((a) => ({ name: a.name, max: 4 })),
      radius: 46,
      center: ['50%', '52%'],
      // The axes carry the full dimension labels, which run to three
      // words. Wrapped, at this size they fit a card about 240px wide.
      axisName: { formatter: wrapAxisName, fontSize: 10, lineHeight: 12 },
    },
    series: [
      {
        type: 'radar',
        data: [
          {
            value: real.map((a) => a.value),
            areaStyle: { opacity: 0.25, ...(color ? { color } : {}) },
            ...(color ? { itemStyle: { color }, lineStyle: { color } } : {}),
          },
        ],
      },
    ],
  }
  return <ReactECharts style={{ height: 220, width: '100%' }} notMerge option={option} />
}
