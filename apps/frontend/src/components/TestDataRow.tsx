/**
 * TestDataRow — the "Test data" choice shared by all three run-template
 * dialogs (Run Tests, Resume Tests, Create Tests).
 *
 * Two choices over three stored values. A run only ever checks for
 * `all-rows`, so `off` and `single-row` do the same thing: each test runs
 * once with one row from its Set. One row is saved as `off`, the older of
 * the two, and a template saved as `single-row` opens as One row. Nothing
 * stored is rewritten; a saved `single-row` turns into `off` only when
 * someone saves those settings.
 *
 * The opening value goes through `toTestDataChoice` before it reaches the
 * dialog's state. That matters for the Save settings box, which shows once
 * what is on screen differs from how the dialog opened: a saved
 * `single-row` kept as-is in state would read as a change the moment the
 * operator picked One row, though nothing they can see had changed.
 *
 * Shared (not inlined per dialog) for the same reason as its sibling
 * `BetweenTestsPauseRow`: so the labels and the hint can't drift.
 */
import { useId } from 'react'
import { Info } from 'lucide-react'
import { Label, Select, Tooltip } from '@/components/ui'

/** What the row offers. A subset of the stored values. */
export type TestDataChoice = 'off' | 'all-rows'

/** The choice a saved value opens as. Anything but `all-rows` is One row,
 * including a missing value, which the server stores as `off`. */
export function toTestDataChoice(saved: string | undefined): TestDataChoice {
  return saved === 'all-rows' ? 'all-rows' : 'off'
}

const OPTIONS: { value: TestDataChoice; label: string }[] = [
  { value: 'off', label: 'One row' },
  { value: 'all-rows', label: 'All rows' },
]

export function TestDataRow({ value, onChange, align = 'start', className = 'space-y-1' }: {
  value: TestDataChoice
  onChange: (next: TestDataChoice) => void
  /** Which way the info tooltip opens. Pass 'end' (opens left) for a
   * right-column control so it doesn't run off the dialog's right edge. */
  align?: 'start' | 'end'
  /** The wrapper's spacing, so the field lines up with the one beside it. */
  className?: string
}) {
  const id = useId()
  const labelId = useId()
  return (
    <div className={className}>
      {/* The info button sits beside the label, not inside it: inside, the
          label would name the button as well as the dropdown. */}
      <div className="flex items-center gap-1.5">
        <Label id={labelId} htmlFor={id} className="text-xs">Test data</Label>
        <Tooltip
          content="One row: each test runs once, with one row from its Set. All rows: each test runs once for every row."
          triggerLabel="What do the test data choices mean?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      </div>
      {/* Named by the label above, which can't move into `label`: the info
          button beside it would then be part of the name. A click on the
          label still focuses the drop-down. */}
      <Select
        id={id}
        aria-labelledby={labelId}
        options={OPTIONS}
        value={value}
        onChange={v => onChange(toTestDataChoice(v))}
      />
    </div>
  )
}
