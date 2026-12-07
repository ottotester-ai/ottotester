/**
 * CheckWaitRow — "Wait for each check", shared by all three run settings
 * dialogs (Run Tests, Resume Tests, Create Tests).
 *
 * How long one check (Playwright's `expect`) waits for the page to show
 * what it expects, stored as the template's `assertionTimeout` in ms and
 * shown here in seconds. It used to be "Assertion timeout", and the three
 * dialogs carried two inline copies and one local component. Shared, like
 * `TestDataRow`, so the name, the hover text and the range can't drift.
 *
 * Range 1 to 60 seconds: 0 would mean no wait at all to Playwright, which
 * is almost never what was meant.
 */
import { useId } from 'react'
import { Info } from 'lucide-react'
import { NumberField, Tooltip } from '@/components/ui'

/** The wait a new template starts with, and the fallback for an empty
 * field, in seconds. Matches the schema default and Playwright's own. */
export const DEFAULT_CHECK_WAIT_SEC = 5

export function CheckWaitRow({ value, onChange, align = 'start', className = 'space-y-1' }: {
  /** Seconds. */
  value: number
  onChange: (next: number) => void
  /** Which way the info tooltip opens. Pass 'end' (opens left) for a
   * right-column control so it doesn't run off the dialog's right edge. */
  align?: 'start' | 'end'
  /** The wrapper's spacing, so the field lines up with the one beside it. */
  className?: string
}) {
  const id = useId()
  // The caller's `space-y-*` spaced the label row from the box; the
  // label row keeps that gap.
  const labelRowClassName = className.includes('space-y-2') ? 'mb-2' : 'mb-1'
  return (
    <NumberField
      id={id}
      label="Wait for each check (sec)"
      labelClassName="text-xs"
      labelRowClassName={labelRowClassName}
      labelEnd={
        <Tooltip
          content={`How long a test waits for the page to show what a check expects, like a message or a button, before the check fails. Default: ${DEFAULT_CHECK_WAIT_SEC} seconds.`}
          triggerLabel="What is the wait for each check?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      }
      step={1}
      formatOptions={WHOLE}
      placeholder={String(DEFAULT_CHECK_WAIT_SEC)}
      value={value}
      // The box reports when it is left or Enter is pressed, so the range
      // applies then, as before. A cleared field, 0 or a negative number
      // takes the default, as on main.
      onChange={n => {
        const whole = Math.trunc(n ?? 0)
        onChange(whole > 0 ? Math.min(whole, 60) : DEFAULT_CHECK_WAIT_SEC)
      }}
      className="w-28"
    />
  )
}

/** Whole numbers only, as parseInt kept them. */
const WHOLE: Intl.NumberFormatOptions = { maximumFractionDigits: 0 }
