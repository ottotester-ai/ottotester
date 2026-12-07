/**
 * BetweenTestsPauseRow — the "Pause between tests" control shared by all
 * three run-template dialogs (Replay, Generation, Resume).
 *
 * Inserts a pause after each test during the run so a rate-limited app
 * under test isn't overwhelmed by back-to-back specs — the between-tests
 * companion to the per-action slow-motion control. Surfaced in SECONDS to
 * match the sibling timeout rows; callers convert s→ms at save and ms→s at
 * init. The range starts at 0 (= no pause, the default) — unlike the
 * timeout rows, where 0 would mean "no timeout".
 *
 * Shared (not inlined per dialog) because all three dialogs render the same
 * control — the rule-of-three extraction so the label, help text, and clamp
 * can't drift across them.
 */
import { Info } from 'lucide-react'
import { NumberField, Tooltip } from '@/components/ui'

export function BetweenTestsPauseRow({ value, onChange, align = 'start' }: {
  value: number
  onChange: (next: number) => void
  /** Which way the info tooltip opens. Pass 'end' (opens left) for a
   * right-column control so it doesn't run off the dialog's right edge;
   * 'start' (opens right) for a left-column control. */
  align?: 'start' | 'end'
}) {
  return (
    <NumberField
      label="Pause between tests (sec)"
      labelClassName="text-xs"
      // The old label row took its parent's 4px gap.
      labelRowClassName="mb-1"
      labelEnd={
        <Tooltip
          content="Waits this long after each test before the next one starts. Use it when the app under test rate-limits or blocks rapid automation and a run hits 'too many requests'. 0 = no pause."
          triggerLabel="What is the pause between tests?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      }
      step={1}
      formatOptions={{ maximumFractionDigits: 0 }}
      placeholder="0"
      value={value}
      // Reported when the field is left or Enter is pressed, then held to
      // 0 to 30, as before.
      onChange={n => onChange(Math.min(Math.max(Math.trunc(n ?? 0) || 0, 0), 30))}
      className="w-28"
    />
  )
}
