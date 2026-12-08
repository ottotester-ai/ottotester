/**
 * Menu — a button that opens a list of actions. Built on React Aria
 * Components (`MenuTrigger`, `Menu`, `Popover`).
 *
 * **What it owns.** Open state, dismissal, and how an item looks. The caller
 * gives the button's content and look (`trigger`, `triggerClassName`) and
 * the items; nothing about what the items DO.
 *
 * React Aria draws the open menu at the page level next to its button, so a
 * scrolling container never cuts it off, and it opens upward when there is
 * no room below. It handles the arrow keys, typing to jump to an item,
 * Escape, a click outside, and giving focus back to the button.
 *
 * `selectedKey` checks the item in effect, for a menu that also shows which
 * choice is current; the items then read as `menuitemradio`.
 *
 * `KebabMenu` is this with a three-dot (or small text) button.
 */
import { useId, type ReactNode } from 'react'
import {
  Button as AriaButton,
  Header,
  Menu as AriaMenu,
  MenuItem as AriaMenuItem,
  MenuSection,
  MenuTrigger,
  Popover,
  Separator,
} from 'react-aria-components'
import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTitle } from './useTitle'

export interface MenuItem {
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
  /** Runs when the item is chosen, by mouse, Enter or Space. */
  onAction: () => void
  disabled?: boolean
  /** Renders in the destructive color. Pair with `separator` so a
   * destructive item is never adjacent to a safe one it could be
   * mistaken for. */
  danger?: boolean
  /** Draws a divider ABOVE this item. */
  separator?: boolean
}

export interface MenuProps {
  items: MenuItem[]
  /** The menu's name, for a screen reader. Say what it acts on. */
  ariaLabel: string
  /** The button's content. */
  trigger: ReactNode
  /** The button's classes. */
  triggerClassName?: string
  /** The button's name, when its content doesn't say it (an icon). */
  triggerAriaLabel?: string
  /** The button's hover text. React Aria drops a `title` prop, so it is
   * set on the button itself. */
  triggerTitle?: string
  triggerTestId?: string
  /** Disables the button, with a caller tooltip saying why. */
  triggerDisabled?: boolean
  /** The item in effect now, marked with a check. */
  selectedKey?: string
  /** Where the menu opens: under the button's right edge by default. */
  placement?: 'bottom end' | 'bottom start'
  /** Narrower menus suit one-word actions; the default fits a sentence.
   * Wide fits items that carry a `detail` line. */
  width?: 'default' | 'narrow' | 'wide'
  /** Classes for the open menu, such as its width and a scrolling height. */
  menuClassName?: string
  /** Optional heading line at the top of the open menu. */
  heading?: string
  /** Optional muted note at the bottom of the open menu. */
  footer?: string
}

export function Menu({
  items,
  ariaLabel,
  trigger,
  triggerClassName,
  triggerAriaLabel,
  triggerTitle,
  triggerTestId,
  triggerDisabled = false,
  selectedKey,
  placement = 'bottom end',
  width = 'default',
  menuClassName,
  heading,
  footer,
}: MenuProps) {
  const footerId = useId()
  const titled = useTitle<HTMLButtonElement>(triggerTitle)
  if (items.length === 0) return null
  const byKey = new Map(items.map((item) => [item.key, item]))
  const disabledKeys = items.filter((item) => item.disabled).map((item) => item.key)
  const itemRow = (item: MenuItem) => (
    <AriaMenuItem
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
    </AriaMenuItem>
  )

  return (
    <MenuTrigger>
      <AriaButton
        ref={titled}
        aria-label={triggerAriaLabel}
        isDisabled={triggerDisabled}
        data-testid={triggerTestId}
        className={cn('outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring', triggerClassName)}
      >
        {trigger}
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
        <AriaMenu
          aria-label={heading ?? ariaLabel}
          // A menu holds only its items, so the note sits under it and is
          // tied to it as its description, for a screen reader.
          aria-describedby={footer ? footerId : undefined}
          disabledKeys={disabledKeys}
          selectionMode={selectedKey !== undefined ? 'single' : undefined}
          selectedKeys={selectedKey !== undefined ? [selectedKey] : undefined}
          disallowEmptySelection={selectedKey !== undefined}
          onAction={(key) => byKey.get(String(key))?.onAction()}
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
        </AriaMenu>
        {footer && (
          <div id={footerId} className="mt-1 border-t border-border px-3 pt-2 pb-1 text-xs text-muted-foreground whitespace-normal">{footer}</div>
        )}
      </Popover>
    </MenuTrigger>
  )
}
