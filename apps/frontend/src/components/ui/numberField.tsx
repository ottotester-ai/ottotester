/**
 * NumberField — a box for a number. Built on React Aria Components
 * (`NumberField`, `Input`).
 *
 * `onChange` gets a number, or `undefined` when the box is empty. It is
 * called when the typed value is done: on Enter, or when focus leaves.
 *
 * - Letters can't be typed in.
 * - The up and down arrow keys step the value by `step` (default 1).
 * - The mouse wheel doesn't change it.
 * - 1000 stays "1000", not "1,000".
 * - There are no step buttons, as before.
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
import { cn } from '@/lib/utils'
import { fieldRootClass, FieldHelp, FieldLabel, textBoxClass } from './textField'

export interface NumberFieldProps {
  value: number | undefined
  /** Called with the number, or `undefined` when the box is empty. */
  onChange: (value: number | undefined) => void
  /** How far an arrow key moves the value. Default 1. */
  step?: number
  label?: React.ReactNode
  labelClassName?: string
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
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void
  title?: string
  'data-testid'?: string
  /** Classes for the box itself. */
  className?: string
  /** Classes for the element around the label, box and text. */
  fieldClassName?: string
}

/** Up to 20 decimals, so a typed 0.0001 isn't rounded to 0. */
const DEFAULT_FORMAT: Intl.NumberFormatOptions = { useGrouping: false, maximumFractionDigits: 20 }

export const NumberField = React.forwardRef<HTMLInputElement, NumberFieldProps>(
  (
    {
      value,
      onChange,
      step,
      label,
      labelClassName,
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
      onKeyDown,
      title,
      'data-testid': testId,
      className,
      fieldClassName,
    },
    ref,
  ) => {
    const format = React.useMemo(() => ({ ...DEFAULT_FORMAT, ...formatOptions }), [formatOptions])
    return (
      <AriaNumberField
        // React Aria holds an empty box as NaN; the screen gets undefined.
        value={value ?? NaN}
        onChange={(n) => onChange(Number.isNaN(n) ? undefined : n)}
        step={step}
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
        {label != null && <FieldLabel label={label} className={labelClassName} />}
        <AriaInput
          ref={ref}
          placeholder={placeholder}
          title={title}
          data-testid={testId}
          onBlur={onBlur}
          onKeyDown={onKeyDown}
          className={cn(textBoxClass, 'h-9 py-1', className)}
        />
        <FieldHelp description={description} errorMessage={errorMessage} />
      </AriaNumberField>
    )
  },
)
NumberField.displayName = 'NumberField'
