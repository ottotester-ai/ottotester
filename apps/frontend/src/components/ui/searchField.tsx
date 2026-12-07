/**
 * SearchField — the compact search box: a magnifier at the left, and an X
 * at the right while there is text. Built on React Aria Components
 * (`SearchField`, `Input`, `Button`).
 *
 * Escape in a box with text clears it. In an empty box Escape goes on, so
 * a dialog around it can still close. Enter calls `onSubmit`.
 *
 * The X keeps focus in the box when pressed. It is left out of the Tab
 * order, as React Aria does, since Escape does the same from the box.
 *
 * Name it with `label`, or `aria-label`. With neither, the placeholder
 * names it.
 */
import * as React from 'react'
import {
  Button as AriaButton,
  Input as AriaInput,
  SearchField as AriaSearchField,
} from 'react-aria-components'
import { Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { fieldRootClass, FieldHelp, FieldLabel } from './textField'

export interface SearchFieldProps {
  value: string
  /** Called with the box's text. */
  onChange: (value: string) => void
  /** Called on Enter. */
  onSubmit?: (value: string) => void
  placeholder?: string
  label?: React.ReactNode
  description?: React.ReactNode
  'aria-label'?: string
  id?: string
  autoFocus?: boolean
  disabled?: boolean
  /** Classes for the element around the label and box. */
  className?: string
  /** Classes for the box itself. */
  inputClassName?: string
  'data-testid'?: string
}

export const SearchField = React.forwardRef<HTMLInputElement, SearchFieldProps>(
  (
    {
      value,
      onChange,
      onSubmit,
      placeholder = 'Search...',
      label,
      description,
      'aria-label': ariaLabel,
      id,
      autoFocus,
      disabled,
      className,
      inputClassName,
      'data-testid': testId,
    },
    ref,
  ) => (
    <AriaSearchField
      value={value}
      onChange={onChange}
      onSubmit={onSubmit}
      aria-label={label == null ? (ariaLabel ?? placeholder) : ariaLabel}
      id={id}
      autoFocus={autoFocus}
      isDisabled={disabled}
      className={cn(fieldRootClass, className)}
    >
      {label != null && <FieldLabel label={label} />}
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" aria-hidden />
        <AriaInput
          ref={ref}
          placeholder={placeholder}
          data-testid={testId}
          className={cn(
            'w-full rounded-md border border-border bg-background py-1.5 pl-7 text-xs outline-hidden',
            // The browser draws its own X in a search box; the app draws one.
            '[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none',
            'data-[focused]:border-primary/50 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
            // Room for the X whether or not it shows, so the caret
            // doesn't jump on the first and last character.
            'pr-6',
            inputClassName,
          )}
        />
        {value !== '' && (
          <AriaButton
            aria-label="Clear"
            className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-4 w-4 items-center justify-center rounded-sm text-muted-foreground outline-hidden hover:text-foreground hover:bg-muted"
          >
            <X className="h-3 w-3" />
          </AriaButton>
        )}
      </div>
      <FieldHelp description={description} />
    </AriaSearchField>
  ),
)
SearchField.displayName = 'SearchField'
