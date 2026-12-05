/**
 * Hand-rolled SVG sparkline for per-test "last 12 runs" indicator.
 *
 * Lighter than ECharts for a 12-cell strip rendered per row of a
 * potentially-hundreds-row list. Each outcome ('pass' | 'fail' |
 * 'skip') is one small column; absence of a run shows as a thin
 * baseline. Hover surfaces the outcome via the native `title`
 * attribute — no JS tooltip layer.
 *
 * When `runIds` and `onCellSelect` are both provided, each cell
 * backed by a real run becomes a focusable button (Pattern A in
 * the clickable-sparkline design — preserves the outer
 * TriageRow's link via stopPropagation/preventDefault on the
 * select handler in the caller). Padding cells (no run) stay
 * non-interactive.
 */
import { cn } from '@/lib/utils'

type Outcome = 'pass' | 'fail' | 'skip'

interface SparklineProps {
  /** Newest-last per the API contract (TriageEntry.last12Outcomes). */
  outcomes: Outcome[]
  /** Aligned 1:1 with `outcomes` (TriageEntry.last12RunIds). When
   * present alongside `onCellSelect`, cells become interactive. */
  runIds?: string[]
  /** Invoked when an interactive cell is clicked or activated via
   * keyboard. Caller is responsible for stopPropagation +
   * preventDefault if the sparkline sits inside another anchor. */
  onCellSelect?: (
    runId: string,
    event: React.MouseEvent | React.KeyboardEvent,
  ) => void
  /** Pixel width; default tuned for triage-list-row density. */
  width?: number
  /** Pixel height. */
  height?: number
  className?: string
}

export function Sparkline({
  outcomes,
  runIds,
  onCellSelect,
  width = 84,
  height = 18,
  className,
}: SparklineProps) {
  // Pad to 12 cells so every row's strip is the same physical width.
  // Padding is the leading slot — keeps real outcomes anchored to the
  // right (newest-last). runIds get the same null-prefix so the
  // index-aligned lookup below stays simple.
  const padCount = Math.max(0, 12 - outcomes.length)
  const cells: (Outcome | null)[] = [
    ...new Array<null>(padCount).fill(null),
    ...outcomes.slice(-12),
  ]
  const cellRunIds: (string | null)[] = runIds
    ? [...new Array<null>(padCount).fill(null), ...runIds.slice(-12)]
    : new Array<null>(12).fill(null)

  const interactive = !!onCellSelect

  const cellWidth = width / 12
  const padding = 1
  const drawableWidth = cellWidth - padding

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn('inline-block align-middle', className)}
      aria-label={`Recent runs: ${outcomes.join(', ') || 'no data'}`}
    >
      {cells.map((outcome, i) => {
        const x = i * cellWidth
        if (outcome === null) {
          // Empty slot — thin baseline so the grid alignment is still visible.
          return (
            <rect
              key={i}
              x={x}
              y={height - 1}
              width={drawableWidth}
              height={1}
              className="fill-muted-foreground/30"
            />
          )
        }
        const fill =
          outcome === 'pass'
            ? 'fill-success'
            : outcome === 'fail'
              ? 'fill-destructive'
              : 'fill-muted-foreground/40'
        const barHeight =
          outcome === 'pass' ? height * 0.55 : outcome === 'fail' ? height : height * 0.3
        const y = height - barHeight
        const runId = cellRunIds[i]
        const cellInteractive = interactive && runId !== null

        const bar = (
          <rect
            x={x}
            y={y}
            width={drawableWidth}
            height={barHeight}
            className={fill}
          />
        )
        const titleText = cellInteractive && runId
          ? `${outcome} — view run ${runId.slice(0, 8)}…`
          : outcome

        if (!cellInteractive || !runId) {
          return (
            <g key={i}>
              {/* Title on the wrapping <g> so it applies whether the
                  hover lands on the visible bar or any sibling
                  element added later. */}
              <title>{titleText}</title>
              {bar}
            </g>
          )
        }

        return (
          <g
            key={i}
            role="button"
            tabIndex={0}
            aria-label={`View run ${runId.slice(0, 8)} (${outcome})`}
            style={{ cursor: 'pointer' }}
            onClick={(e) => onCellSelect?.(runId, e)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onCellSelect?.(runId, e)
              }
            }}
          >
            {/* Title on the wrapping <g> so hovering anywhere in the
                cell — including the transparent space above a short
                pass bar — surfaces the tooltip. */}
            <title>{titleText}</title>
            {/* Full-cell hit target overlay so the click works on the
                empty space above a short pass-bar, not just the bar. */}
            <rect
              x={x}
              y={0}
              width={cellWidth}
              height={height}
              className="fill-transparent"
            />
            {bar}
          </g>
        )
      })}
    </svg>
  )
}
