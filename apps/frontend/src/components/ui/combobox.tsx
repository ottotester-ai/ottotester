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
 *
 * A picker that adds values, such as chips of people, passes `onPick`.
 * A pick then goes to `onPick` with the option's value, and the box is
 * the screen's to clear; typing still goes to `onChange`. Such a picker
 * can also pass:
 *   - options as `{ value, label }`, where the value (an id) differs from
 *     what is shown;
 *   - `filter={false}` when the server already narrowed the list;
 *   - `loading` while it waits, which shows "Searching…".
 * To offer the typed text itself, add it as one more option, such as
 * `{ value: text, label: 'Add "text"' }`.
 *
 * `label` shows a name above the box, tied to it. An option's `content`
 * draws it richer than its `label` (colored marks, a time); the `label`
 * stays what a screen reader hears and what typing matches.
 */
import { forwardRef, useContext, useEffect, useRef, type InputHTMLAttributes, type ReactNode } from 'react'
import {
  ComboBox as AriaComboBox,
  ComboBoxStateContext,
  Input as AriaInput,
  Label as AriaLabel,
  ListBox,
  ListBoxItem,
  Popover,
} from 'react-aria-components'
import { cn } from '@/lib/utils'

/** A suggestion whose value differs from what it shows. */
export interface ComboboxOption {
  value: string
  label: string
  /** Drawn in place of `label` in the list; `label` is still what is
   * read out and matched. */
  content?: ReactNode
}

export interface ComboboxProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'list'> {
  /** What is in the box. */
  value: string
  /** Called with the box's text as it is typed, and, without `onPick`,
   * with a picked suggestion's value. */
  onChange: (value: string) => void
  /** Suggestion list: plain strings, or `{ value, label }`. Filter is
   * applied on the frontend per keystroke unless `filter` is false;
   * assume bounded sizes (~100s of items max). */
  options: readonly (string | ComboboxOption)[]
  /** Called with a picked suggestion's value instead of `onChange`, for a
   * picker that adds what is picked (chips) and clears the box itself. */
  onPick?: (value: string) => void
  /** Narrow the list to what is typed. Default true; false when the
   * server already did. */
  filter?: boolean
  /** Waiting for suggestions: the list says "Searching…". */
  loading?: boolean
  /** Classes for the text box itself; `className` is the outer element. */
  inputClassName?: string
  /** Classes for the list, such as a width wider than the box. */
  listClassName?: string
  /** Whether Tab picks the highlighted suggestion before leaving, as
   * React Aria does by default. Pass false where a pick does something
   * (opens a run), so Tab only moves on. */
  pickOnTab?: boolean
  /** A name shown above the box, tied to it. */
  label?: string
  /** Classes for that name. */
  labelClassName?: string
  /** Maximum number of suggestions to render. Defaults to 50; keep
   * the dropdown short enough to scan visually. */
  maxOptions?: number
}

/** Forward the input ref so form libraries (and focus-management
 * helpers) can drive the combobox like the other ui primitives
 * (`Input`, `Textarea`, `Select`). */
export const Combobox = forwardRef<HTMLInputElement, ComboboxProps>(function Combobox(
  { value, onChange, options, onPick, filter = true, loading = false, maxOptions = 50, className, inputClassName, listClassName, label, labelClassName, pickOnTab = true, id, disabled, 'aria-label': ariaLabel, ...inputProps },
  ref,
) {
  const all: ComboboxOption[] = options.map((o) => (typeof o === 'string' ? { value: o, label: o } : o))
  // The list narrows to the suggestions containing what is in the box.
  const needle = value.trim().toLowerCase()
  const filtered = filter && needle ? all.filter((o) => o.label.toLowerCase().includes(needle)) : all
  const visible = filtered.slice(0, maxOptions)
  // With `onPick`, nothing stays picked: what is picked goes to the screen.
  const selectedKey = onPick ? null : all.some((o) => o.value === value) ? value : null

  return (
    <AriaComboBox
      className={cn('relative', className)}
      inputValue={value}
      // With `onPick`, a pick writes nothing into the box (the box isn't
      // tied to a selection), so every change here is typing.
      onInputChange={onChange}
      // The suggestion the box holds, if any, so React Aria doesn't take a
      // picked value showing in the box as new typing and reopen the list.
      selectedKey={selectedKey}
      onSelectionChange={(key) => {
        if (key == null) return
        if (onPick) onPick(String(key))
        else onChange(String(key))
      }}
      allowsCustomValue
      allowsEmptyCollection={loading}
      menuTrigger="focus"
      isDisabled={disabled}
      aria-label={ariaLabel}
      // Filtering is done above, so the list React Aria gets is final.
      defaultFilter={() => true}
    >
      {label && <AriaLabel className={labelClassName}>{label}</AriaLabel>}
      <OpenWhenReady ready={visible.length > 0 || loading} />
      <SuggestionsInput
        {...inputProps}
        pickOnTab={pickOnTab}
        id={id}
        ref={ref}
        autoComplete="off"
        className={cn(
          'flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors placeholder:text-muted-foreground',
          'focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
          inputClassName,
        )}
      />
      <Popover
        placement="bottom start"
        offset={4}
        isNonModal
        className={cn('z-50 w-[var(--trigger-width)] rounded-md border bg-popover py-1 text-sm shadow-md outline-hidden', listClassName)}
      >
        {loading && <p className="px-3 py-1.5 text-[11px] text-muted-foreground">Searching…</p>}
        <ListBox className="max-h-64 overflow-y-auto outline-hidden">
          {visible.map((opt) => (
            <ListBoxItem
              key={opt.value}
              id={opt.value}
              textValue={opt.label}
              // Drawn richer than its label: the label is what's read out.
              aria-label={opt.content ? opt.label : undefined}
              className={({ isFocused, isSelected }) => cn(
                'w-full cursor-default px-3 py-1.5 text-left font-mono text-xs outline-hidden',
                (isFocused || isSelected) && 'bg-muted/60',
                !onPick && opt.value === value && 'font-semibold',
              )}
            >
              {opt.content ?? opt.label}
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

/** Opens the list when suggestions arrive while the box has focus. React
 * Aria decides whether to open as the text changes, so a list that fills
 * in later, from the server, would otherwise stay shut. */
function OpenWhenReady({ ready }: { ready: boolean }) {
  const state = useContext(ComboBoxStateContext)
  // The state object changes on every render; read it through a ref so
  // the timer below isn't cancelled by the next render.
  const stateRef = useRef(state)
  stateRef.current = state
  const wasReady = useRef(ready)
  useEffect(() => {
    // Only when suggestions turn up, so a list closed by a pick or Escape
    // stays closed.
    const appeared = ready && !wasReady.current
    wasReady.current = ready
    if (!appeared) return
    // React Aria builds its list a step after this render, and won't open
    // an empty one, so open on the next tick.
    const timer = setTimeout(() => {
      const s = stateRef.current
      if (s && s.isFocused && !s.isOpen) s.open(null, 'manual')
    }, 0)
    return () => clearTimeout(timer)
  }, [ready])
  return null
}

/** The text box. A click on it opens the list even while it already has
 * focus, such as after Escape closed the list. Without `pickOnTab`, Tab
 * leaves without picking. */
const SuggestionsInput = forwardRef<HTMLInputElement, React.ComponentProps<typeof AriaInput> & { pickOnTab: boolean }>(
  function SuggestionsInput({ pickOnTab, ...props }, ref) {
    const state = useContext(ComboBoxStateContext)
    return (
      <AriaInput
        {...props}
        ref={ref}
        // Without `pickOnTab`, Tab leaves before React Aria's own key
        // handler (which picks the highlighted suggestion) hears it. The
        // browser still moves focus, and the list closes on blur.
        onKeyDownCapture={(e) => {
          props.onKeyDownCapture?.(e)
          if (!pickOnTab && e.key === 'Tab') e.stopPropagation()
        }}
        onClick={(e) => {
          props.onClick?.(e)
          if (state && !state.isOpen) state.open(null, 'manual')
        }}
      />
    )
  },
)
