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
 * **Not only dots.** Any button that opens a list of actions uses it:
 * `triggerLabel` gives a small text button, and `trigger` with
 * `triggerClassName` gives the button the screen's own content and look
 * (the app picker, the CSV export). `selectedKey` marks the current item,
 * for a menu that also shows which choice is in effect.
 */
import { useId, type ReactNode } from 'react'
import {
  Button as AriaButton,
  Header,
  Menu,
  MenuItem,
  MenuSection,
  MenuTrigger,
  Popover,
  Separator,
} from 'react-aria-components'
import { Check, MoreHorizontal, MoreVertical } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTitle } from './useTitle'

export interface KebabMenuItem {
  /** React key, and the handle a test uses to find the item. */
  key: string
  label: string
  /** The label as shown, when it needs styling (a bold name beside a plain
   * one). `label` stays its text, for typing to jump and for its name. */
  labelNode?: ReactNode
  /** Optional second line under the label, in muted text. */
  detail?: string
  /** Optional short note at the right edge of the item, e.g. a status mark. */
  trailing?: ReactNode
  /** Optional leading icon, sized by the menu rather than the caller. */
  icon?: ReactNode
  onClick: () => void
  disabled?: boolean
  /** Renders in the destructive color. Pair with `separator` so a
   * destructive item is never adjacent to a safe one it could be
   * mistaken for. */
  danger?: boolean
  /** Draws a divider ABOVE this item. */
  separator?: boolean
}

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
  /** The button's own content, in place of the dots or `triggerLabel`. */
  trigger?: ReactNode
  /** With `trigger`: the button's classes, in place of the built-in look. */
  triggerClassName?: string
  /** The button's hover text. React Aria drops a `title` prop, so it is
   * set on the button itself. */
  triggerTitle?: string
  triggerTestId?: string
  /** The item in effect now, marked with a check; the menu then reads as a
   * set of choices (`menuitemradio`). */
  selectedKey?: string
  /** Where the menu opens: under the button's right edge by default. */
  placement?: 'bottom end' | 'bottom start'
  /** Classes for the open menu, such as its width and a scrolling height. */
  menuClassName?: string
}

/**
 * Built on React Aria Components (`MenuTrigger`, `Menu`, `Popover`). The
 * open menu is drawn at the page level next to its button, so a scrolling
 * container (a table cell) never cuts it off, and it opens upward when there
 * is no room below. React Aria handles the arrow keys, typing to jump to an
 * item, Escape, a click outside, and giving focus back to the button.
 */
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
  trigger,
  triggerClassName,
  triggerTitle,
  triggerTestId,
  selectedKey,
  placement = 'bottom end',
  menuClassName,
}: KebabMenuProps) {
  const footerId = useId()
  const titled = useTitle<HTMLButtonElement>(triggerTitle)
  if (items.length === 0) return null
  const Dots = orientation === 'vertical' ? MoreVertical : MoreHorizontal
  const byKey = new Map(items.map((item) => [item.key, item]))
  const disabledKeys = items.filter((item) => item.disabled).map((item) => item.key)

  const itemRow = (item: KebabMenuItem) => (
    <MenuItem
      key={item.key}
      id={item.key}
      textValue={item.label}
      className={({ isFocused, isDisabled }) => cn(
        'w-full flex items-center gap-2.5 px-3 py-2 text-sm rounded transition-colors cursor-default outline-hidden',
        isDisabled && 'opacity-50 cursor-not-allowed',
        item.danger ? 'text-destructive' : 'text-foreground',
        isFocused && !isDisabled && (item.danger ? 'bg-destructive/10' : 'bg-muted'),
      )}
    >
      {selectedKey !== undefined && (
        <span className="w-4 h-4 flex items-center justify-center flex-shrink-0 text-primary" aria-hidden>
          {item.key === selectedKey && <Check className="h-3.5 w-3.5" />}
        </span>
      )}
      {item.icon && (
        <span className={cn(
          'w-4 h-4 flex items-center justify-center flex-shrink-0',
          item.danger ? 'text-destructive' : 'text-muted-foreground',
        )}>
          {item.icon}
        </span>
      )}
      {item.detail || item.trailing ? (
        // The bare spaces are for the item's spoken name: flex drops them
        // from the layout, but without them a screen reader runs the label,
        // detail and note together ("Fullincludes tokens").
        <span className="flex flex-1 items-center justify-between gap-2 text-left">
          <span className="flex flex-col">
            <span>{item.labelNode ?? item.label}</span>
            {item.detail && <>{' '}<span className="text-xs text-muted-foreground">{item.detail}</span></>}
          </span>
          {item.trailing && <>{' '}<span className="text-xs whitespace-nowrap">{item.trailing}</span></>}
        </span>
      ) : (
        <span>{item.labelNode ?? item.label}</span>
      )}
    </MenuItem>
  )

  return (
    <MenuTrigger>
      <AriaButton
        ref={titled}
        aria-label={trigger ? undefined : ariaLabel}
        isDisabled={triggerDisabled}
        data-testid={triggerTestId}
        className={({ isPressed }) => trigger ? cn('outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring', triggerClassName) : cn(
          'outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring',
          triggerLabel
            ? 'h-7 px-2.5 inline-flex items-center gap-1 rounded border text-xs font-semibold whitespace-nowrap transition-colors border-border hover:bg-muted data-[disabled]:opacity-45 data-[disabled]:cursor-not-allowed'
            : 'w-7 h-7 flex items-center justify-center rounded border text-muted-foreground transition-colors',
          !triggerLabel && (isPressed ? 'bg-background border-border' : 'border-transparent hover:bg-background hover:border-border'),
          className,
        )}
      >
        {trigger ? trigger : triggerLabel ? <>{triggerLabel} <span aria-hidden>▾</span></> : <Dots className="h-4 w-4" />}
      </AriaButton>
      <Popover
        placement={placement}
        offset={4}
        containerPadding={8}
        className={cn(
          'z-50 rounded-md border border-border bg-background shadow-md py-1 outline-hidden',
          width === 'narrow' ? 'min-w-[160px]' : width === 'wide' ? 'w-[320px]' : 'min-w-[220px]',
          menuClassName,
        )}
      >
        <Menu
          aria-label={heading ?? ariaLabel}
          // A menu holds only its items, so the note sits under it and is
          // tied to it as its description, for a screen reader.
          aria-describedby={footer ? footerId : undefined}
          disabledKeys={disabledKeys}
          selectionMode={selectedKey !== undefined ? 'single' : undefined}
          selectedKeys={selectedKey !== undefined ? [selectedKey] : undefined}
          disallowEmptySelection={selectedKey !== undefined}
          onAction={(key) => byKey.get(String(key))?.onClick()}
          className="outline-hidden"
        >
          {heading ? (
            <MenuSection>
              <Header className="px-3 pt-1.5 pb-1 text-xs font-semibold text-muted-foreground">{heading}</Header>
              {items.map((item) => [
                item.separator ? <Separator key={`${item.key}-sep`} className="my-1 h-px bg-border" /> : null,
                itemRow(item),
              ])}
            </MenuSection>
          ) : (
            items.map((item) => [
              item.separator ? <Separator key={`${item.key}-sep`} className="my-1 h-px bg-border" /> : null,
              itemRow(item),
            ])
          )}
        </Menu>
        {footer && (
          <div id={footerId} className="mt-1 border-t border-border px-3 pt-2 pb-1 text-xs text-muted-foreground whitespace-normal">{footer}</div>
        )}
      </Popover>
    </MenuTrigger>
  )
}
