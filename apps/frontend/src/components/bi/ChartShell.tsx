/**
 * Shared chart container used by the BI dashboards.
 *
 * Extracted from the three chart components so styling stays in
 * lockstep — when one chart's empty-state placeholder gets a height
 * tweak, the others move with it. Pre-extraction the same shell
 * lived three times verbatim.
 *
 * Optional `tooltip` renders a small `(i)` icon next to the title;
 * hovering it surfaces an operator-facing explanation of what the
 * chart shows. Lets the Analytics page stay tight while still
 * explaining unfamiliar metrics (TQI, anti-pattern flags, etc.) to
 * users who don't live in the BI module.
 */
import type { ReactNode } from 'react'
import { Info } from 'lucide-react'
import { Tooltip } from '@/components/ui'

export interface ChartShellProps {
  title: string
  /** When set, renders an `(i)` icon next to the title; hover shows
   * the supplied text in a small popover. Plain text recommended;
   * keep it short (≤ ~200 characters) — long explanations crowd the
   * chart. */
  tooltip?: string
  /** When set, renders a centered message in place of the chart
   * (used for loading / error / empty states). When omitted,
   * `children` renders. */
  body?: string
  /** Plain-language caption rendered under the chart. Use
   * when the chart needs a one-line clarifier the tooltip alone
   * doesn't carry — e.g. "instruction adherence averaged across 12
   * of 30 runs" on the PQI radar where N/A semantics aren't obvious
   * from the chart shape alone. */
  footer?: string | null
  children?: ReactNode
}

export function ChartShell({ title, tooltip, body, footer, children }: ChartShellProps) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <h3 className="text-sm font-medium mb-3 flex items-center gap-1.5">
        {title}
        {tooltip && (
          // Tooltip wraps the icon in a `<button>` for keyboard focus
          // + ARIA wiring; `triggerLabel` gives screen-reader users
          // the chart name when they focus the icon. The icon itself
          // is decorative (`aria-hidden`); the button carries the
          // accessible name.
          <Tooltip content={tooltip} triggerLabel={`About ${title}`}>
            <Info
              aria-hidden="true"
              className="h-3.5 w-3.5 text-muted-foreground/70 cursor-help"
            />
          </Tooltip>
        )}
      </h3>
      {body ? (
        <div className="flex items-center justify-center h-[300px] text-muted-foreground text-sm">
          {body}
        </div>
      ) : (
        children
      )}
      {footer && <p className="mt-2 text-xs text-muted-foreground italic">{footer}</p>}
    </div>
  )
}
