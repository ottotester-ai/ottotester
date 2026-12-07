/**
 * BetweenStepsPauseRow — the "Pause between test steps" control shared by
 * all three run-template dialogs.
 *
 * Pauses before each step (action) inside a test — Playwright's slowMo,
 * named plainly and in parallel with "Pause between tests". Value is in
 * milliseconds (a per-step delay is fine-grained), persisted as the
 * template's `slowMotionMs`. A template setting: 0 means no pause.
 *
 * A plain number field (matching the timeout rows and its "Pause between
 * tests" sibling) rather than a slider — the slider overflowed its
 * half-width grid cell and tripped the dialog's horizontal scrollbar.
 * Shared (rule of three) so label, copy, and clamp can't drift.
 */
import { Info } from 'lucide-react'
import { NumberField, Tooltip } from '@/components/ui'

export function BetweenStepsPauseRow({ value, onChange, align = 'end' }: {
  value: number
  onChange: (next: number) => void
  /** Which way the info tooltip opens. Defaults to 'end' (opens left)
   * since this control sits in the right column of the pacing pair; pass
   * 'start' if it's ever placed on the left. */
  align?: 'start' | 'end'
}) {
  return (
    <NumberField
      label="Pause between test steps (ms)"
      labelClassName="text-xs"
      // The old label row took its parent's 4px gap.
      labelRowClassName="mb-1"
      labelEnd={
        <Tooltip
          content="Waits this long before each step inside a test. Use it for apps that block or rate-limit rapid automation. 0 = no pause."
          triggerLabel="What is the pause between test steps?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      }
      step={50}
      formatOptions={{ maximumFractionDigits: 0 }}
      placeholder="0"
      value={value}
      // Reported when the field is left or Enter is pressed: never below 0.
      onChange={n => onChange(Math.max(Math.round(n ?? 0) || 0, 0))}
      className="w-28"
    />
  )
}
