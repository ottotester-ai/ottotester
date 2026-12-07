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
 * backed by a real run becomes a button, through React Aria's
 * `useButton`: Enter and Space press it, and a press stays with it.
 * Padding cells (no run) stay non-interactive. A caller that puts the
 * strip in a clickable row keeps the strip outside the row's link.
 */
import { useRef, type ReactNode } from 'react'
import { useButton } from 'react-aria'
import { cn } from '@/lib/utils'

type Outcome = 'pass' | 'fail' | 'skip'

interface SparklineProps {
  /** Newest-last per the API contract (TriageEntry.last12Outcomes). */
  outcomes: Outcome[]
  /** Aligned 1:1 with `outcomes` (TriageEntry.last12RunIds). When
   * present alongside `onCellSelect`, cells become interactive. */
  runIds?: string[]
  /** Invoked when an interactive cell is pressed, by mouse, touch or
   * keyboard. */
  onCellSelect?: (runId: string) => void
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
          <SparkCell
            key={i}
            label={`View run ${runId.slice(0, 8)} (${outcome})`}
            title={titleText}
            onPress={() => onCellSelect?.(runId)}
          >
            {/* Full-cell hit target overlay so the press works on the
                empty space above a short pass-bar, not just the bar. */}
            <rect
              x={x}
              y={0}
              width={cellWidth}
              height={height}
              className="fill-transparent"
            />
            {bar}
          </SparkCell>
        )
      })}
    </svg>
  )
}

/** One pressable cell: an SVG group that React Aria makes a button. The
 * title sits on the group, so hovering anywhere in the cell, including
 * the empty space above a short bar, shows it. */
function SparkCell({
  label,
  title,
  onPress,
  children,
}: {
  label: string
  title: string
  onPress: () => void
  children: ReactNode
}) {
  const ref = useRef<SVGGElement>(null)
  const { buttonProps } = useButton(
    { elementType: 'g', onPress, 'aria-label': label },
    ref as unknown as React.RefObject<HTMLElement | null>,
  )
  return (
    <g
      {...(buttonProps as React.SVGProps<SVGGElement>)}
      ref={ref}
      style={{ cursor: 'pointer', pointerEvents: 'auto' }}
      className="outline-none focus-visible:[&>rect:first-of-type]:stroke-ring focus-visible:[&>rect:first-of-type]:[stroke-width:1.5]"
    >
      <title>{title}</title>
      {children}
    </g>
  )
}
