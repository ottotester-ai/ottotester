import * as React from 'react'
import { Button as AriaButton, type PressEvent } from 'react-aria-components'
import { cn } from '@/lib/utils'
import { useTitle } from './useTitle'
import { RouterLink } from './routerLink'

/**
 * The small bordered chip the Tests page shows in a row: Needs / Needed
 * by, Proposed test, Suites, Test Data and the suggestions' Sources. One
 * place owns how a chip looks, so a new chip can't drift from the rest.
 *
 * It picks its element from what it does:
 * - `onPress`: a button, built on React Aria's `Button`.
 * - `href`: a link, built on React Aria's `Link`. In-app paths move
 *   through React Router.
 * - neither: a `<span>`, a tag nobody presses.
 *
 * Callers keep their own children, so each chip keeps its own label,
 * truncation and icon. `title` is set on the element itself.
 *
 * `Badge` is a status pill; this is the chip shape, pressable or not.

 */
/** The chip's look, for a control that must be another element (a React
 * Aria button that opens a panel) but look like a chip. */
export const chipClassName =
  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted whitespace-nowrap'

const FOCUS = 'outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring'

export interface ChipProps {
  children?: React.ReactNode
  className?: string
  /** Hover text, set on the element itself. */
  title?: string
  /** Makes it a button. */
  onPress?: (e: PressEvent) => void
  /** Makes it a link. */
  href?: string
  'aria-label'?: string
  'aria-describedby'?: string
  'data-testid'?: string
}

const Chip = React.forwardRef<HTMLElement, ChipProps>(
  ({ children, className, title, onPress, href, ...aria }, ref) => {
    const titled = useTitle<HTMLElement>(title)
    React.useImperativeHandle(ref, () => titled.current as HTMLElement)
    const cls = cn(chipClassName, className)

    if (href !== undefined) {
      return (
        <RouterLink ref={titled as React.Ref<HTMLAnchorElement>} href={href} className={cn(cls, FOCUS)} {...aria}>
          {children}
        </RouterLink>
      )
    }
    if (onPress) {
      return (
        <AriaButton
          ref={titled as React.Ref<HTMLButtonElement>}
          type="button"
          onPress={onPress}
          className={cn(cls, FOCUS)}
          {...aria}
        >
          {children}
        </AriaButton>
      )
    }
    return (
      <span ref={titled as React.Ref<HTMLSpanElement>} className={cls} {...aria}>
        {children}
      </span>
    )
  }
)
Chip.displayName = 'Chip'

export { Chip }
