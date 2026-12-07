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
 */
import * as React from 'react'
import {
  Button as AriaButton,
  Header,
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
  /** Shown while no option is picked. */
  placeholder?: string
  disabled?: boolean
  /** Goes on the button, so a `Label htmlFor` can point at it. */
  id?: string
  'aria-label'?: string
  'aria-labelledby'?: string
  /** Extra classes for the button. */
  className?: string
}

const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  ({ value, onChange, options, placeholder, disabled, id, className, ...aria }, ref) => {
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
    // Screens name a drop-down with `<Label htmlFor={id}>`. React Aria names
    // its button by an id list, which would leave that label out, so the
    // label is found and added: a screen reader hears "Role, Member".
    const [labelId, setLabelId] = React.useState<string | undefined>()
    const fallbackLabelId = React.useId()
    const named = !!(aria['aria-label'] || aria['aria-labelledby'])
    React.useEffect(() => {
      if (!id || named) return
      const label = document.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(id)}"]`)
      if (!label) return
      if (!label.id) label.id = fallbackLabelId
      setLabelId(label.id)
    }, [id, named, fallbackLabelId])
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
        aria-labelledby={aria['aria-labelledby'] ?? labelId}
        className="relative"
      >
        <AriaButton
          ref={ref}
          id={id}
          className={cn(
            'flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-1 text-left text-sm shadow-xs transition-colors',
            'outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
            className
          )}
        >
          <SelectValue className="truncate data-[placeholder]:text-muted-foreground" />
          <ChevronDown className="h-4 w-4 shrink-0 opacity-50" aria-hidden />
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
