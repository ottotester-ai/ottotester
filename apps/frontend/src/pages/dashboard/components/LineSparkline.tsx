/**
 * LineSparkline — a tiny multi-line SVG sparkline for summary tiles.
 * Hand-rolled (the codebase has no chart lib; the existing
 * `Sparkline` is bar-based for pass/fail outcomes, so a continuous %
 * trend needs its own line variant).
 *
 * Used by the Pass rate tile (one line) and the Test Coverage tile
 * (two lines — Authored + Passing). All lines share one auto-scaled
 * domain (min..max across every series) so cross-series relationships
 * stay truthful (e.g. Passing always sits at or below Authored). A flat
 * series renders as a centered line rather than dividing by zero.
 *
 * Non-finite points (none occur in today's pass-rate / coverage series,
 * but the guard is cheap) are skipped AFTER their x position is assigned
 * from the original index — so a gap preserves time spacing rather than
 * collapsing it; the line spans the gap.
 */
interface SparkLine {
  /** Values oldest→newest (left→right). */
  values: number[]
  /** Tailwind stroke class, e.g. `stroke-primary`. */
  className: string
  /** The last value is live, not a saved point: draw the step into it
   * dashed and mark it with a dot. Used for the coverage trend's "Now". */
  liveLast?: boolean
  /** Tailwind background class for that dot, matching the stroke. */
  dotClassName?: string
}

interface Props {
  lines: SparkLine[]
  /** viewBox width / height (the SVG scales to its container width). */
  width?: number
  height?: number
  ariaLabel?: string
}

/** True when at least one line is worth drawing: ≥2 finite points AND
 * real movement (min ≠ max). Callers gate on this so a tile with too
 * few runs — OR flat data (an all-passing variant pinned at 100%,
 * coverage that hasn't moved between runs) — shows clean numbers
 * instead of a meaningless flat horizontal line. Slow-moving metrics
 * like coverage are flat most of the time, so this gate matters. */
export function hasSparklineData(lines: SparkLine[]): boolean {
  return lines.some(l => {
    const finite = l.values.filter(Number.isFinite)
    if (finite.length < 2) return false
    return Math.min(...finite) !== Math.max(...finite)
  })
}

export function LineSparkline({ lines, width = 120, height = 28, ariaLabel }: Props) {
  const all = lines.flatMap(l => l.values).filter(Number.isFinite)
  if (all.length === 0) return null
  let min = Math.min(...all)
  let max = Math.max(...all)
  // Flat series → center the line (avoid divide-by-zero) with a tiny
  // synthetic band so the stroke renders mid-height.
  if (min === max) {
    min -= 1
    max += 1
  }
  const pad = 2 // keep the stroke off the exact top/bottom edges
  const yOf = (v: number) => {
    const t = (v - min) / (max - min) // 0 (min) … 1 (max)
    return pad + (1 - t) * (height - pad * 2)
  }
  const xOf = (i: number, n: number) => (n <= 1 ? 0 : (i / (n - 1)) * width)

  // The live point's dot is drawn in HTML over the SVG, not as an SVG
  // circle: the SVG stretches to its container (`preserveAspectRatio`
  // none), which would squash a circle into an oval.
  const live = lines.find(l => l.liveLast && l.values.length >= 2 && Number.isFinite(l.values[l.values.length - 1]))
  const liveDot = live ? (
    <span
      data-testid="sparkline-live-dot"
      aria-hidden="true"
      className={`absolute h-2 w-2 rounded-full ${live.dotClassName ?? 'bg-primary'}`}
      style={{
        left: `calc(${(xOf(live.values.length - 1, live.values.length) / width) * 100}% - 4px)`,
        top: `${yOf(live.values[live.values.length - 1]) - 4}px`,
      }}
    />
  ) : null

  const svg = (
    <svg
      width="100%"
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="block"
      role="img"
      aria-label={ariaLabel ?? 'trend sparkline'}
    >
      {lines.map((line, li) => {
        // X is the value's ORIGINAL index over the full series length, so
        // a missing/NaN point doesn't collapse the time spacing — the
        // remaining points keep their true horizontal positions and the
        // line simply spans the gap (Copilot review). Filtering happens
        // AFTER assigning x, not before.
        const n = line.values.length
        const pts = line.values
          .map((v, i) => ({ v, x: xOf(i, n) }))
          .filter(p => Number.isFinite(p.v))
        if (pts.length < 2) return null
        const toPoints = (ps: typeof pts) => ps.map(p => `${p.x},${yOf(p.v)}`).join(' ')
        const stroke = {
          fill: 'none',
          className: line.className,
          strokeWidth: 1.5,
          strokeLinejoin: 'round' as const,
          strokeLinecap: 'round' as const,
          vectorEffect: 'non-scaling-stroke' as const,
        }
        if (!line.liveLast) return <polyline key={li} {...stroke} points={toPoints(pts)} />
        // Saved points solid, the step into the live point dashed.
        const saved = pts.slice(0, -1)
        return (
          <g key={li}>
            {saved.length >= 2 && <polyline {...stroke} points={toPoints(saved)} />}
            <polyline {...stroke} strokeDasharray="3 3" data-testid="sparkline-live-step" points={toPoints(pts.slice(-2))} />
          </g>
        )
      })}
    </svg>
  )
  if (!liveDot) return svg
  return (
    <div className="relative">
      {svg}
      {liveDot}
    </div>
  )
}
