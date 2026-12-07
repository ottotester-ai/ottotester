/**
 * NumberField — a box for a number. Built on React Aria Components
 * (`NumberField`, `Input`).
 *
 * `onChange` gets a number, or `undefined` when the box is empty. It is
 * called when the typed value is done: on Enter, or when focus leaves.
 *
 * - Letters can't be typed in.
 * - The up and down arrow keys step the value by `step` (default 1). A
 *   typed value is kept as typed, even between steps: `step` only sets
 *   how far a key moves it.
 * - The mouse wheel doesn't change it.
 * - 1000 stays "1000", not "1,000".
 * - There are no step buttons, as before.
 *
 * Text that isn't a number when the box is left, such as a lone "-" or
 * ".", counts as empty: the box empties and `onChange` gets `undefined`.
 * React Aria would put the old number back instead, so a Save would send a
 * value the person had replaced. The screen's own check then says what is
 * missing.
 *
 * It takes no lower or upper limit on purpose. React Aria would quietly
 * pull a typed value into range when focus leaves. The screen keeps its
 * own range check and its own message, passed as `errorMessage`.
 *
 * Name it with `label`, or `aria-label`. `className` styles the box,
 * `fieldClassName` the element around the label, box and text.
 */
import * as React from 'react'
import { Input as AriaInput, NumberField as AriaNumberField } from 'react-aria-components'
import { useLocale } from 'react-aria'
import { NumberFormatter, NumberParser } from '@internationalized/number'
import { cn } from '@/lib/utils'
import { fieldRootClass, FieldHelp, FieldLabel, textBoxClass } from './textField'

export interface NumberFieldProps {
  value: number | undefined
  /** Called with the number, or `undefined` when the box is empty. */
  onChange: (value: number | undefined) => void
  /** How far an arrow key moves the value. Default 1. */
  step?: number
  /** Also report each whole number as it is typed, not only when the box
   * is left. For a box a Save button waits on, so the first click saves.
   * The screen's own check runs on each report, so use it only where that
   * check can't get in the way of typing (a floor of 0, not a floor of
   * 10, which would jump "1" to 10 before "15" is typed). */
  reportWhileTyping?: boolean
  label?: React.ReactNode
  labelClassName?: string
  /** Drawn after the label in its row, outside the label, such as a help
   * button; see `TextField`. */
  labelEnd?: React.ReactNode
  /** Classes for the row `labelEnd` makes; see `FieldLabel`. */
  labelRowClassName?: string
  description?: React.ReactNode
  /** The screen's error, such as a value out of range. Marks the box invalid. */
  errorMessage?: React.ReactNode
  /** How the number is shown. Grouping (1,000) is off unless set here. */
  formatOptions?: Intl.NumberFormatOptions
  placeholder?: string
  id?: string
  name?: string
  disabled?: boolean
  required?: boolean
  readOnly?: boolean
  autoFocus?: boolean
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  onBlur?: (e: React.FocusEvent<HTMLInputElement>) => void
  onFocus?: (e: React.FocusEvent<HTMLInputElement>) => void
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void
  title?: string
  'data-testid'?: string
  /** Classes for the box itself. */
  className?: string
  /** Classes for the element around the label, box and text. */
  fieldClassName?: string
}

/** How many decimals a number is written with: 2 for 0.01. */
function decimals(n: number): number {
  const text = String(n)
  return text.includes('.') ? text.split('.')[1].length : 0
}

/** Up to 20 decimals, so a typed 0.0001 isn't rounded to 0. */
const DEFAULT_FORMAT: Intl.NumberFormatOptions = { useGrouping: false, maximumFractionDigits: 20 }

export const NumberField = React.forwardRef<HTMLInputElement, NumberFieldProps>(
  (
    {
      value,
      onChange,
      step,
      reportWhileTyping,
      label,
      labelClassName,
      labelEnd,
      labelRowClassName,
      description,
      errorMessage,
      formatOptions,
      placeholder,
      id,
      name,
      disabled,
      required,
      readOnly,
      autoFocus,
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledby,
      'aria-describedby': ariaDescribedby,
      onBlur,
      onFocus,
      onKeyDown,
      title,
      'data-testid': testId,
      className,
      fieldClassName,
    },
    ref,
  ) => {
    const format = React.useMemo(() => ({ ...DEFAULT_FORMAT, ...formatOptions }), [formatOptions])
    const { locale } = useLocale()
    const parser = React.useMemo(() => new NumberParser(locale, format), [locale, format])
    const formatter = React.useMemo(() => new NumberFormatter(locale, format), [locale, format])
    // With `reportWhileTyping`, report text that already reads exactly as
    // its number is written. React Aria rewrites the box in that form when
    // the value changes, so anything else would be rewritten under the
    // person's cursor: "1." would lose its dot. Partial text ("-", "1.")
    // waits for the box to be left, as without the prop.
    // The text as typed, for the check when the box is left.
    const typedText = React.useRef<string | null>(null)

    /** Unfinished text ("-", ".") counts as empty, not as the old number. */
    const settleUnfinished = (text: string) => {
      const t = text.trim()
      if (t !== '' && Number.isNaN(parser.parse(t)) && value !== undefined) onChange(undefined)
    }

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      typedText.current = e.target.value
      if (reportWhileTyping) reportTyped(e)
    }

    const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
      if (typedText.current !== null) settleUnfinished(typedText.current)
      typedText.current = null
      onBlur?.(e)
    }

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' && typedText.current !== null) {
        settleUnfinished(typedText.current)
        typedText.current = null
      }
      onKeyDown?.(e)
    }

    const reportTyped = (e: React.ChangeEvent<HTMLInputElement>) => {
      const text = e.target.value.trim()
      if (text === '') return
      const n = parser.parse(text)
      if (!Number.isNaN(n) && formatter.format(n) === text && n !== value) onChange(n)
    }
    // Up and Down by `step`, from the number in the box, typed or not.
    // This runs before React Aria's own keys, which would step by 1, and
    // stops them.
    const stepByKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (step === undefined || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
      if (disabled || readOnly) return
      e.preventDefault()
      e.stopPropagation()
      // Read the text as React Aria does, in the viewer's locale, so
      // "٢٠٠٠" in Arabic counts as 2000, not as unreadable.
      const typed = e.currentTarget.value.trim()
      const parsed = typed === '' ? NaN : parser.parse(typed)
      const base = Number.isNaN(parsed) ? (value ?? 0) : parsed
      const next = base + (e.key === 'ArrowUp' ? step : -step)
      // Round off float noise: 0.1 + 0.2 should read 0.3.
      onChange(Number(next.toFixed(decimals(step) + decimals(base))))
    }
    return (
      <AriaNumberField
        // React Aria holds an empty box as NaN; the screen gets undefined.
        value={value ?? NaN}
        onChange={(n) => onChange(Number.isNaN(n) ? undefined : n)}
        // No `step` for React Aria: given one, it rounds a typed value to
        // the nearest step when focus leaves (12 becomes 10 with step 5).
        // The arrow keys use `step` through `stepByKey` below instead.
        formatOptions={format}
        isWheelDisabled
        isDisabled={disabled}
        isRequired={required}
        isReadOnly={readOnly}
        isInvalid={errorMessage ? true : undefined}
        id={id}
        name={name}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledby}
        aria-describedby={ariaDescribedby}
        className={cn(fieldRootClass, fieldClassName)}
      >
        {label != null && <FieldLabel label={label} labelEnd={labelEnd} className={labelClassName} rowClassName={labelRowClassName} />}
        <AriaInput
          ref={ref}
          placeholder={placeholder}
          title={title}
          data-testid={testId}
          onBlur={handleBlur}
          onFocus={onFocus}
          onKeyDownCapture={step === undefined ? undefined : stepByKey}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          className={cn(textBoxClass, 'h-9 py-1', className)}
        />
        <FieldHelp description={description} errorMessage={errorMessage} />
      </AriaNumberField>
    )
  },
)
NumberField.displayName = 'NumberField'
