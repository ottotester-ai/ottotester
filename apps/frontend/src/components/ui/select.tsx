/**
 * Select — pick one value from a short list. Built on React Aria
 * Components (`Select`, `Button`, `SelectValue`, `Popover`, `ListBox`).
 *
 * The app draws the open list, not the browser or the operating system,
 * so it looks the same everywhere and follows dark mode. Space, Enter or ↓
 * opens it; the arrow keys move; a letter jumps to an option; Enter
 * picks; Esc closes only the list.
 *
 * For a long list that people search, use `SearchableSelect`.
 *
 * `onChange` gets the picked value. Options with a `group` are drawn
 * under that group's header, in the order the groups first appear.
 *
 * Name it with `label`, the text shown above it: React Aria links the label
 * to the button with an id it makes itself, so a screen reader hears the
 * label on screen, and a screen shown twice can't clash. A drop-down with
 * no visible label takes `aria-label` instead.
 */
import * as React from 'react'
import {
  Button as AriaButton,
  Header,
  Label as AriaLabel,
  ListBox,
  ListBoxItem,
  ListBoxSection,
  Popover,
  Select as AriaSelect,
  SelectValue,
} from 'react-aria-components'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

/** React Aria can't use '' as an option's key, and screens use '' for
 * "none" or "any". So every value travels as a key with this prefix, which
 * makes '' a usable key and can't clash with any real value. */
const KEY_PREFIX = 'v:'
export const optionKey = (value: string) => KEY_PREFIX + value
export const valueOfKey = (key: string) => (key.startsWith(KEY_PREFIX) ? key.slice(KEY_PREFIX.length) : key)

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
  /** A header to draw this option under. */
  group?: string
}

export interface SelectProps {
  value: string
  /** Called with the picked option's value. */
  onChange: (value: string) => void
  options: readonly SelectOption[]
  /** The visible label above the drop-down, which also names it. */
  label?: React.ReactNode
  /** Extra classes for the label, such as `text-xs` on a compact form. */
  labelClassName?: string
  /** Shown while no option is picked. */
  placeholder?: string
  disabled?: boolean
  /** Goes on the button. */
  id?: string
  'aria-label'?: string
  'aria-labelledby'?: string
  /** Extra classes for the button. */
  className?: string
  /** Hover text for the button. */
  title?: string
  /** Show the down arrow. Default true; a compact pill can hide it. */
  showChevron?: boolean
}

const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  ({ value, onChange, options, label, labelClassName, placeholder, disabled, id, className, title, showChevron = true, ...aria }, ref) => {
    // Groups in the order they first appear; ungrouped options first.
    const sections = React.useMemo(() => {
      const out: { group: string | null; items: SelectOption[] }[] = []
      for (const option of options) {
        const group = option.group ?? null
        let section = out.find((s) => s.group === group)
        if (!section) {
          section = { group, items: [] }
          if (group === null) out.unshift(section)
          else out.push(section)
        }
        section.items.push(option)
      }
      return out
    }, [options])
    const disabledKeys = options.filter((o) => o.disabled).map((o) => optionKey(o.value))
    const selected = options.some((o) => o.value === value) ? optionKey(value) : null

    const row = (option: SelectOption) => (
      <ListBoxItem
        key={optionKey(option.value)}
        id={optionKey(option.value)}
        textValue={option.label}
        className={({ isFocused, isSelected, isDisabled }) => cn(
          'cursor-default rounded-sm px-2 py-1.5 text-sm outline-hidden',
          isFocused && 'bg-muted',
          isSelected && 'font-medium',
          isDisabled && 'cursor-not-allowed opacity-50',
        )}
      >
        {option.label}
      </ListBoxItem>
    )

    return (
      <AriaSelect
        selectedKey={selected}
        onSelectionChange={(key) => { if (key != null) onChange(valueOfKey(String(key))) }}
        disabledKeys={disabledKeys}
        isDisabled={disabled}
        placeholder={placeholder ?? ''}
        aria-label={aria['aria-label']}
        aria-labelledby={aria['aria-labelledby']}
        className="relative"
      >
        {label != null && (
          <AriaLabel className={cn('mb-2 block text-sm font-medium leading-none', labelClassName)}>
            {label}
          </AriaLabel>
        )}
        <AriaButton
          ref={ref}
          id={id}
          className={cn(
            'flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-1 text-left text-sm shadow-xs transition-colors',
            'outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
            className
          )}
        >
          {/* React Aria's button takes no title, so the hover text sits on
              a span that fills it. */}
          <span title={title} className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <SelectValue className="truncate data-[placeholder]:text-muted-foreground" />
            {showChevron && <ChevronDown className="h-4 w-4 shrink-0 opacity-50" aria-hidden />}
          </span>
        </AriaButton>
        <Popover
          offset={4}
          containerPadding={8}
          className="z-50 min-w-[var(--trigger-width)] rounded-md border bg-popover text-popover-foreground shadow-md outline-hidden"
        >
          <ListBox className="max-h-72 overflow-y-auto p-1 outline-hidden">
            {sections.map((section) =>
              section.group ? (
                <ListBoxSection key={section.group} id={section.group}>
                  <Header className="px-2 pt-2 pb-1 text-xs font-semibold text-muted-foreground">{section.group}</Header>
                  {section.items.map(row)}
                </ListBoxSection>
              ) : (
                section.items.map(row)
              ),
            )}
          </ListBox>
        </Popover>
      </AriaSelect>
    )
  }
)
Select.displayName = 'Select'

export { Select }
