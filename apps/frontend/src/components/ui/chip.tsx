import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cn } from '@/lib/utils'

/**
 * The small bordered chip the Tests page shows in a row: Needs / Needed
 * by, Proposed test, Suites, Test Data and the suggestions' Sources. One
 * place owns how a chip looks, so a new chip can't drift from the rest.
 *
 * It composes the way `Button` does. By default it renders a `<button>`
 * and passes its ref and every attribute through; with `asChild` it
 * styles the caller's own element instead, such as a router `Link`.
 * Callers keep their own children, so each chip keeps its own label,
 * truncation and icon. Separate link, button and span variants were
 * rejected: they need a prop for every difference between chips.
 *
 * `Badge` is a status pill that nobody clicks; this is the clickable
 * kind. It adds no `type`, so each caller keeps the markup it had.
 */
/** The chip's look, for a control that must be another element (a React
 * Aria button that opens a panel) but look like a chip. */
export const chipClassName =
  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted whitespace-nowrap'

export interface ChipProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  asChild?: boolean
}

const Chip = React.forwardRef<HTMLButtonElement, ChipProps>(
  ({ className, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return <Comp className={cn(chipClassName, className)} ref={ref} {...props} />
  }
)
Chip.displayName = 'Chip'

export { Chip }
