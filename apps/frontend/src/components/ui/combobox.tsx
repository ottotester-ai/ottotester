/**
 * Combobox — a text box with a list of suggestions under it. Typing a
 * value that isn't in `options` is allowed and sent through `onChange`:
 * the suggestions help people find a value, they don't limit it. The
 * audit page uses it so an investigator can filter on an action key the
 * list doesn't know yet.
 *
 * Built on React Aria Components (`ComboBox`, `Input`, `Popover`,
 * `ListBox`), which give it the WAI-ARIA combobox pattern: the arrow keys
 * move through the suggestions, Enter picks one, Escape closes the list,
 * and a screen reader hears the list open and the highlighted option.
 *
 * Behavior:
 *   - Focus or click → the list opens (up to `maxOptions` suggestions).
 *   - The list holds the suggestions that contain what is in the box, in
 *     any case; an empty box shows them all.
 *   - Picking a suggestion fills the box and closes the list.
 *   - A click outside or Escape closes the list and keeps what is typed.
 */
import { forwardRef, useContext, type InputHTMLAttributes } from 'react'
import {
  ComboBox as AriaComboBox,
  ComboBoxStateContext,
  Input as AriaInput,
  ListBox,
  ListBoxItem,
  Popover,
} from 'react-aria-components'
import { cn } from '@/lib/utils'

export interface ComboboxProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'list'> {
  value: string
  onChange: (value: string) => void
  /** Suggestion list. Filter is applied on the frontend per
   * keystroke; assume bounded sizes (~100s of items max). */
  options: readonly string[]
  /** Maximum number of suggestions to render. Defaults to 50; keep
   * the dropdown short enough to scan visually. */
  maxOptions?: number
}

/** Forward the input ref so form libraries (and focus-management
 * helpers) can drive the combobox like the other ui primitives
 * (`Input`, `Textarea`, `Select`). */
export const Combobox = forwardRef<HTMLInputElement, ComboboxProps>(function Combobox(
  { value, onChange, options, maxOptions = 50, className, id, disabled, 'aria-label': ariaLabel, ...inputProps },
  ref,
) {
  // The list narrows to the suggestions containing what is in the box.
  const needle = value.trim().toLowerCase()
  const filtered = needle ? options.filter((o) => o.toLowerCase().includes(needle)) : options
  const visible = filtered.slice(0, maxOptions)

  return (
    <AriaComboBox
      className={cn('relative', className)}
      inputValue={value}
      onInputChange={onChange}
      // The suggestion the box holds, if any, so React Aria doesn't take a
      // picked value showing in the box as new typing and reopen the list.
      selectedKey={options.includes(value) ? value : null}
      onSelectionChange={(key) => {
        if (key != null) onChange(String(key))
      }}
      allowsCustomValue
      allowsEmptyCollection={false}
      menuTrigger="focus"
      isDisabled={disabled}
      aria-label={ariaLabel}
      // Filtering is done above, so the list React Aria gets is final.
      defaultFilter={() => true}
    >
      <SuggestionsInput
        {...inputProps}
        id={id}
        ref={ref}
        autoComplete="off"
        className={cn(
          'flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors placeholder:text-muted-foreground',
          'focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
        )}
      />
      <Popover
        placement="bottom start"
        offset={4}
        isNonModal
        className="z-50 w-[var(--trigger-width)] rounded-md border bg-popover py-1 text-sm shadow-md outline-hidden"
      >
        <ListBox className="max-h-64 overflow-y-auto outline-hidden">
          {visible.map((opt) => (
            <ListBoxItem
              key={opt}
              id={opt}
              textValue={opt}
              className={({ isFocused, isSelected }) => cn(
                'w-full cursor-default px-3 py-1.5 text-left font-mono text-xs outline-hidden',
                (isFocused || isSelected) && 'bg-muted/60',
                opt === value && 'font-semibold',
              )}
            >
              {opt}
            </ListBoxItem>
          ))}
        </ListBox>
        {filtered.length > maxOptions && (
          <p className="mt-1 border-t px-3 py-1.5 text-[10px] text-muted-foreground" aria-hidden="true">
            Showing first {maxOptions} of {filtered.length} matches — narrow your search to see more.
          </p>
        )}
      </Popover>
    </AriaComboBox>
  )
})

/** The text box. A click on it opens the list even while it already has
 * focus, such as after Escape closed the list. */
const SuggestionsInput = forwardRef<HTMLInputElement, React.ComponentProps<typeof AriaInput>>(
  function SuggestionsInput(props, ref) {
    const state = useContext(ComboBoxStateContext)
    return (
      <AriaInput
        {...props}
        ref={ref}
        onClick={(e) => {
          props.onClick?.(e)
          if (state && !state.isOpen) state.open(null, 'manual')
        }}
      />
    )
  },
)
