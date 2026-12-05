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
import { Label, Input, Tooltip } from '@/components/ui'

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
  return (
    <div className={className}>
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id} className="text-xs">Wait for each check (sec)</Label>
        <Tooltip
          content={`How long a test waits for the page to show what a check expects, like a message or a button, before the check fails. Default: ${DEFAULT_CHECK_WAIT_SEC} seconds.`}
          triggerLabel="What is the wait for each check?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      </div>
      <Input
        id={id}
        type="number"
        min={1}
        max={60}
        step={1}
        placeholder={String(DEFAULT_CHECK_WAIT_SEC)}
        value={value}
        onChange={e => {
          // Any non-negative whole number while typing: holding it to the
          // range mid-type would break clearing the field and typing a
          // larger number. The range is applied when the field is left.
          const parsed = parseInt(e.target.value, 10)
          onChange(Number.isFinite(parsed) && parsed >= 0 ? parsed : 0)
        }}
        onBlur={() => onChange(Math.min(Math.max(value || DEFAULT_CHECK_WAIT_SEC, 1), 60))}
        className="w-28"
      />
    </div>
  )
}
