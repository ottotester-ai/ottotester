/**
 * TextField — the one text box: a single line, or several with
 * `multiline`. Built on React Aria Components (`TextField`, `Input`,
 * `TextArea`, `Label`, `Text`, `FieldError`).
 *
 * `onChange` gets the text, not the event.
 *
 * Name it with `label`, the text shown above it. React Aria links the
 * label, the `description` and the error to the box with ids it makes
 * itself, so a screen reader hears all three. A box with no visible label
 * takes `aria-label`.
 *
 * Errors show as red text under the box:
 * - `errorMessage` is the screen's own message, and marks the box invalid.
 * - The browser's own checks (`required`, `type="email"`, `minLength`)
 *   show here too, in place of the browser's pop-up bubble, once the
 *   form is sent.
 *
 * `className` styles the box itself, as on the old `Input`.
 * `fieldClassName` styles the element around the label, box and text.
 *
 * `clearable` adds an X at the right end while there is text. Escape in a
 * box with text clears it too; in an empty one Escape goes on to close a
 * dialog. A search box should use `SearchField`, which does this itself.
 */
import * as React from 'react'
import {
  FieldError,
  Input as AriaInput,
  Label as AriaLabel,
  Text,
  TextArea as AriaTextArea,
  TextField as AriaTextField,
} from 'react-aria-components'
import { useObjectRef } from 'react-aria'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from './button'

/** The look of a text box: the old `Input`'s, with focus shown only when
 * reached by keyboard, as on every React Aria control. */
export const textBoxClass = cn(
  'flex w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs transition-colors',
  'placeholder:text-muted-foreground',
  'outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring',
  'data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
)

export const fieldLabelClass = 'text-sm font-medium leading-none'
/** The root of a field: label, box, then help, in a column. */
export const fieldRootClass = 'flex flex-col'
export const fieldDescriptionClass = 'mt-1.5 text-xs text-muted-foreground'
export const fieldErrorClass = 'mt-1.5 text-xs text-destructive'

/** The label row: the label, and anything drawn at its right end. */
export function FieldLabel({
  label,
  labelEnd,
  className,
  rowClassName,
}: {
  label: React.ReactNode
  labelEnd?: React.ReactNode
  className?: string
  /** Classes for the row a `labelEnd` makes, such as `mb-1` to match a
   * form row's old 4px gap. Default `mb-1.5`. */
  rowClassName?: string
}) {
  const node = <AriaLabel className={cn(fieldLabelClass, className)}>{label}</AriaLabel>
  // A label alone sits in a line of its own with nothing under it, as the
  // old inline `<Label>` did: its form row's spacing never reached it. So
  // the box sits where it did.
  if (labelEnd == null) return <div>{node}</div>
  return (
    <div className={cn('mb-1.5 flex items-center gap-1.5', rowClassName)}>
      {node}
      {labelEnd}
    </div>
  )
}

/** The description and the error under a box. The error shows the
 * screen's message, or the browser's own once the form is sent. */
export function FieldHelp({
  description,
  errorMessage,
}: {
  description?: React.ReactNode
  errorMessage?: React.ReactNode
}) {
  return (
    <>
      {description != null && (
        <Text slot="description" className={fieldDescriptionClass}>
          {description}
        </Text>
      )}
      <FieldError className={fieldErrorClass}>{errorMessage}</FieldError>
    </>
  )
}

type NativeInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'value' | 'defaultValue' | 'onChange' | 'disabled' | 'required' | 'readOnly' | 'size'
>

export interface TextFieldProps extends NativeInputProps {
  value?: string
  defaultValue?: string
  /** Called with the box's text. */
  onChange?: (value: string) => void
  /** The visible label above the box, which also names it. */
  label?: React.ReactNode
  /** Extra classes for the label. */
  labelClassName?: string
  /** Drawn after the label in its row, outside the label, so it isn't
   * part of the box's name: a help button, or a "Forgot?" link (give it
   * `ml-auto` to push it to the row's end). */
  labelEnd?: React.ReactNode
  /** Classes for the row `labelEnd` makes; see `FieldLabel`. */
  labelRowClassName?: string
  /** A hint under the box. */
  description?: React.ReactNode
  /** The screen's error, shown under the box. Marks the box invalid. */
  errorMessage?: React.ReactNode
  /** Several lines: a text area. */
  multiline?: boolean
  /** Rows for a text area. */
  rows?: number
  /** Show an X that clears the text, and clear it on Escape. Needs a
   * controlled `value` and `onChange`: the X shows only while `value`
   * has text, and clearing calls `onChange('')`. */
  clearable?: boolean
  /** Drawn inside the box at its right end, such as a reveal button. Give
   * the box room for it with a right padding in `className`. */
  trailing?: React.ReactNode
  disabled?: boolean
  required?: boolean
  readOnly?: boolean
  /** Classes for the element around the label, box and text. */
  fieldClassName?: string
}

const TextField = React.forwardRef<HTMLInputElement & HTMLTextAreaElement, TextFieldProps>(
  (
    {
      value,
      defaultValue,
      onChange,
      label,
      labelClassName,
      labelEnd,
      labelRowClassName,
      description,
      errorMessage,
      multiline,
      rows,
      clearable,
      trailing,
      disabled,
      required,
      readOnly,
      className,
      fieldClassName,
      id,
      type,
      name,
      autoComplete,
      autoFocus,
      maxLength,
      minLength,
      pattern,
      inputMode,
      onKeyDown,
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledby,
      'aria-describedby': ariaDescribedby,
      ...rest
    },
    forwardedRef,
  ) => {
    const ref = useObjectRef(forwardedRef)
    const canClear = !!clearable && !multiline && !disabled && !readOnly && !!value

    const clear = () => {
      onChange?.('')
      ref.current?.focus()
    }

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement & HTMLTextAreaElement>) => {
      // Escape in a box with text clears it. In an empty box it goes on,
      // so a dialog around it can still close.
      if (canClear && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        clear()
        return
      }
      onKeyDown?.(e)
    }

    const boxProps = {
      ...rest,
      ref,
      onKeyDown: handleKeyDown,
    }

    return (
      <AriaTextField
        value={value}
        defaultValue={defaultValue}
        onChange={onChange}
        isDisabled={disabled}
        isRequired={required}
        isReadOnly={readOnly}
        isInvalid={errorMessage ? true : undefined}
        id={id}
        type={multiline ? undefined : (type as React.ComponentProps<typeof AriaTextField>['type'])}
        name={name}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        maxLength={maxLength}
        minLength={minLength}
        pattern={pattern}
        inputMode={inputMode}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledby}
        aria-describedby={ariaDescribedby}
        className={cn(fieldRootClass, fieldClassName)}
      >
        {label != null && <FieldLabel label={label} labelEnd={labelEnd} className={labelClassName} rowClassName={labelRowClassName} />}
        {multiline ? (
          <AriaTextArea
            {...(boxProps as React.ComponentProps<typeof AriaTextArea>)}
            rows={rows}
            className={cn(textBoxClass, 'min-h-[60px] py-2', className)}
          />
        ) : (
          <div className="relative">
            <AriaInput
              {...(boxProps as React.ComponentProps<typeof AriaInput>)}
              className={cn(
                textBoxClass,
                'h-9 py-1',
                // Room for the X whether or not it shows, so the caret
                // doesn't jump on the first and last character.
                clearable && 'pr-8',
                className,
              )}
            />
            {canClear && (
              <Button
                variant="bare"
                type="button"
                aria-label="Clear"
                onPress={clear}
                // Its own button, even inside a React Aria field that hands its
                // buttons a job (a number box's step buttons).
                slot={null}
                // Keep focus in the box: a press would move it to the X.
                preventFocusOnPress
                className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground hover:bg-muted"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
            {trailing}
          </div>
        )}
        <FieldHelp description={description} errorMessage={errorMessage} />
      </AriaTextField>
    )
  },
)
TextField.displayName = 'TextField'

export { TextField }
