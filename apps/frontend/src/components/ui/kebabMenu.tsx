/**
 * A kebab button and the menu it opens.
 *
 * **Why it exists.** This lived inside `ProviderBlock`, which was the only
 * thing that needed it. Three more places need one — one for the whole test
 * list, one for the open test, one per suite — and four copies of a menu
 * is four places for the dismiss behavior to drift. So it moved here and
 * `ProviderBlock` uses it like everyone else; the extraction is meant to
 * be behavior-neutral, and anything that looks odd here looked odd there.
 *
 * **What it owns.** Open state, dismissal, and how an item renders.
 * Nothing about what the items DO — the caller passes those, because that
 * is the only part that differs between four callers.
 *
 * **Dismissal** (Escape, a click outside, focus going back to the button)
 * is React Aria's, so it works the same for every caller.
 *
 * It is the shared `Menu` with a three-dot button, or a small text button
 * (`triggerLabel`). A button with the screen's own content and look uses
 * `Menu` itself.
 */
import { MoreHorizontal, MoreVertical } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Menu, type MenuItem } from './menu'

/** An item in a kebab menu: the shared `Menu`'s item. */
export type KebabMenuItem = MenuItem

export interface KebabMenuProps {
  items: KebabMenuItem[]
  /** What the button announces to a screen reader. Say what it acts on —
   * "More actions" three times on one screen tells nobody which is which. */
  ariaLabel: string
  /** Vertical dots by default; horizontal where the row is tight. */
  orientation?: 'vertical' | 'horizontal'
  /** Extra classes for the trigger. */
  className?: string
  /** Narrower menus suit one-word actions; the default fits a sentence.
   * Wide fits items that carry a `detail` line. */
  width?: 'default' | 'narrow' | 'wide'
  /** Show a text button (e.g. "Assign to") instead of the dots. */
  triggerLabel?: string
  /** Disables the trigger, with `ariaLabel` or a caller tooltip saying why. */
  triggerDisabled?: boolean
  /** Optional heading line at the top of the open menu. */
  heading?: string
  /** Optional muted note at the bottom of the open menu. */
  footer?: string
}

export function KebabMenu({
  items,
  ariaLabel,
  orientation = 'vertical',
  className,
  width = 'default',
  triggerLabel,
  triggerDisabled = false,
  heading,
  footer,
}: KebabMenuProps) {
  const Dots = orientation === 'vertical' ? MoreVertical : MoreHorizontal
  return (
    <Menu
      items={items}
      ariaLabel={ariaLabel}
      triggerAriaLabel={ariaLabel}
      triggerDisabled={triggerDisabled}
      width={width}
      heading={heading}
      footer={footer}
      trigger={triggerLabel ? <>{triggerLabel} <span aria-hidden>▾</span></> : <Dots className="h-4 w-4" />}
      triggerClassName={cn(
        triggerLabel
          ? 'h-7 px-2.5 inline-flex items-center gap-1 rounded border text-xs font-semibold whitespace-nowrap transition-colors border-border hover:bg-muted data-[disabled]:opacity-45 data-[disabled]:cursor-not-allowed'
          : 'w-7 h-7 flex items-center justify-center rounded border text-muted-foreground transition-colors border-transparent hover:bg-background hover:border-border data-[pressed]:bg-background data-[pressed]:border-border',
        className,
      )}
    />
  )
}
