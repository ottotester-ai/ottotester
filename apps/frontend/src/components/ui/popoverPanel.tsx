/**
 * PopoverPanel — a button that opens a small panel beside it, for a pop-up
 * that holds more than a list of actions: buttons inside its rows, a search
 * box, a form. Built on React Aria Components (`DialogTrigger`, `Popover`,
 * `Dialog`). A list of actions is a `Menu` instead.
 *
 * React Aria draws the panel at the page level next to its button, so a
 * scrolling container never cuts it off, and flips it to stay on screen
 * near an edge. Focus moves into the panel when it opens and stays inside
 * it; Escape or a press outside closes it and gives focus back to the
 * button. The page behind is hidden from screen readers while it is open,
 * so an error belongs inside the panel (`DialogError`).
 *
 * The caller gives the button's content and look (`trigger`,
 * `triggerClassName`) and the panel's content and look (`children`,
 * `className`). Pass `open` and `onOpenChange` to hold the state outside.
 */
import * as React from 'react'
import { Button as AriaButton, Dialog as AriaDialog, DialogTrigger, Popover } from 'react-aria-components'
import { cn } from '@/lib/utils'
import { useTitle } from './useTitle'

export interface PopoverPanelProps {
  /** The panel's name, for a screen reader. */
  ariaLabel: string
  /** The button's content. */
  trigger: React.ReactNode
  /** The button's classes. */
  triggerClassName?: string
  /** The button's name, when its content doesn't say it (an icon). */
  triggerAriaLabel?: string
  /** The button's hover text. React Aria drops a `title` prop, so it is
   * set on the button itself. */
  triggerTitle?: string
  triggerTestId?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Where the panel opens: under the button's right edge by default. */
  placement?: 'bottom end' | 'bottom start'
  /** The gap between the button and the panel, in pixels. */
  offset?: number
  /** The panel's greatest height, in pixels. React Aria also caps it at the
   * room on screen and uses the smaller, so pass a limit here, not as a
   * max-height class, which its own cap would replace. */
  maxHeight?: number
  /** The panel's classes: its width, height, padding and look. */
  className?: string
  children: React.ReactNode
}

export function PopoverPanel({
  ariaLabel,
  trigger,
  triggerClassName,
  triggerAriaLabel,
  triggerTitle,
  triggerTestId,
  open,
  onOpenChange,
  placement = 'bottom end',
  offset = 4,
  maxHeight,
  className,
  children,
}: PopoverPanelProps) {
  const titled = useTitle<HTMLButtonElement>(triggerTitle)
  return (
    <DialogTrigger isOpen={open} onOpenChange={onOpenChange}>
      <AriaButton
        ref={titled}
        aria-label={triggerAriaLabel}
        data-testid={triggerTestId}
        className={cn('outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring', triggerClassName)}
      >
        {trigger}
      </AriaButton>
      <Popover
        placement={placement}
        offset={offset}
        containerPadding={8}
        maxHeight={maxHeight}
        // A column, so a panel capped to a short screen can let one part of
        // its content shrink and scroll (give it min-h-0) while the rest
        // keeps its size.
        className={cn('z-50 flex flex-col rounded-lg border bg-popover shadow-lg outline-hidden', className)}
      >
        <AriaDialog aria-label={ariaLabel} className="flex min-h-0 flex-1 flex-col outline-hidden">
          {children}
        </AriaDialog>
      </Popover>
    </DialogTrigger>
  )
}
