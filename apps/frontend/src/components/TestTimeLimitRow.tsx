/**
 * TestTimeLimitRow — "Time limit per test", shared by all three run
 * settings dialogs (Run Tests, Resume Tests, Create Tests).
 *
 * The longest one test may run, start to finish: Playwright's test
 * timeout, stored as the template's `playwrightTimeout` in ms and shown
 * here in seconds. It used to be "Page timeout", which reads as page
 * loading, and each dialog carried its own copy whose hover texts had
 * drifted apart. Shared, like `TestDataRow`, so the name, the hover text
 * and the range can't drift again.
 */
import { useId } from 'react'
import { Info } from 'lucide-react'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS, secondsInWords } from '@ottotester/shared-types'
import { Label, Input, Tooltip } from '@/components/ui'

/** The highest time limit per test the dialogs accept, in seconds. */
export const MAX_TEST_TIME_LIMIT_SEC = 300

const DEFAULT_SEC = DEFAULT_PLAYWRIGHT_TIMEOUT_MS / 1000

export function TestTimeLimitRow({ value, onChange, align = 'start', className = 'space-y-1' }: {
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
      {/* The info button sits beside the label, not inside it: inside, the
          label would name the button as well as the field. */}
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id} className="text-xs">Time limit per test (sec)</Label>
        <Tooltip
          content={`The longest one test may run, start to finish. A test that takes longer fails. Default: ${secondsInWords(DEFAULT_SEC)}.`}
          triggerLabel="What is the time limit per test?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      </div>
      <Input
        id={id}
        type="number"
        min={1}
        max={MAX_TEST_TIME_LIMIT_SEC}
        value={value}
        onChange={e => {
          // Held inside the range as it is typed. A cleared or unreadable
          // field falls back to the default rather than to 0, which
          // Playwright would read as no limit at all.
          const parsed = parseInt(e.target.value, 10)
          onChange(Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), MAX_TEST_TIME_LIMIT_SEC) : DEFAULT_SEC)
        }}
        className="w-24"
      />
    </div>
  )
}
