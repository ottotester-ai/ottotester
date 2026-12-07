import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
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
 *
 * While the screens move (slice 7 of #11), `onClick` and `asChild` still
 * work; both go in the slice's last PR.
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
  /** Use `onPress`. Kept only while the screens move (slice 7 of #11). */
  onClick?: (e: PressEvent) => void
  /** Kept only while the screens move (slice 7 of #11): a tag is a Chip
   * with neither `onPress` nor `href`. */
  asChild?: boolean
  /** Kept only while the screens move (slice 7 of #11). */
  type?: 'button' | 'submit' | 'reset'
}

const Chip = React.forwardRef<HTMLElement, ChipProps>(
  ({ children, className, title, onPress, onClick, href, asChild, type, ...aria }, ref) => {
    const titled = useTitle<HTMLElement>(title)
    React.useImperativeHandle(ref, () => titled.current as HTMLElement)
    const cls = cn(chipClassName, className)

    if (asChild) {
      return (
        <Slot ref={titled} className={cls} {...aria}>
          {children}
        </Slot>
      )
    }
    if (href !== undefined) {
      return (
        <RouterLink ref={titled as React.Ref<HTMLAnchorElement>} href={href} className={cn(cls, FOCUS)} {...aria}>
          {children}
        </RouterLink>
      )
    }
    const press = onPress ?? onClick
    if (press) {
      return (
        <AriaButton
          ref={titled as React.Ref<HTMLButtonElement>}
          type={type ?? 'button'}
          onPress={press}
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
