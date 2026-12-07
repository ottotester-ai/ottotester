/**
 * FileTrigger — a button that opens the file picker. Built on React Aria
 * Components (`FileTrigger`, `Button`).
 *
 * `onFiles` gets the chosen files. Choosing the same file again still
 * calls it. `accept` lists the file types the picker offers, as an
 * `<input accept>` would (".csv,text/csv").
 *
 * The button is a real, focusable button, so a keyboard reaches it: Tab,
 * then Enter or Space. Style it with `variant` and `size`, as on `Button`,
 * or with `className` alone for a link-like button.
 *
 * Never a hidden `<input type="file">` clicked through a ref, or a
 * `<label>` around one: the keyboard can't reach either.
 */
import * as React from 'react'
import { Button as AriaButton, FileTrigger as AriaFileTrigger } from 'react-aria-components'
import { type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'
import { buttonVariants } from './button'
import { useTitle } from './useTitle'

export interface FileTriggerProps extends Partial<VariantProps<typeof buttonVariants>> {
  /** Called with the chosen files. */
  onFiles: (files: File[]) => void
  /** The file types the picker offers, comma-separated. */
  accept?: string
  multiple?: boolean
  disabled?: boolean
  children: React.ReactNode
  className?: string
  /** Hover text. React Aria drops a `title` prop, so it is set on the
   * element itself. */
  title?: string
  /** Also called on a press, before the picker opens. */
  onPress?: () => void
  'aria-label'?: string
  'aria-describedby'?: string
  'data-testid'?: string
}

export function FileTrigger({
  onFiles,
  accept,
  multiple,
  disabled,
  children,
  className,
  variant,
  size,
  title,
  onPress,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedby,
  'data-testid': testId,
}: FileTriggerProps) {
  const titled = useTitle<HTMLButtonElement>(title)
  const styled = variant != null || size != null
  return (
    <AriaFileTrigger
      acceptedFileTypes={accept ? accept.split(',').map((t) => t.trim()).filter(Boolean) : undefined}
      allowsMultiple={multiple}
      onSelect={(list) => onFiles(list ? Array.from(list) : [])}
    >
      <AriaButton
        ref={titled}
        isDisabled={disabled}
        onPress={onPress}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedby}
        data-testid={testId}
        className={cn(
          styled && buttonVariants({ variant, size }),
          'outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
          className,
        )}
      >
        {children}
      </AriaButton>
    </AriaFileTrigger>
  )
}
