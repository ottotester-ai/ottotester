/**
 * The footer the three run-settings dialogs show when they were opened by a
 * Run Tests, Create Tests or Resume Tests button rather than from a list.
 *
 * **Why a shared component.** The three dialogs are otherwise unrelated —
 * different fields, different validation, different save calls — but this
 * footer is the same offer in all three, and it is the part an operator
 * learns once and then expects everywhere. Three copies of it is how one of
 * them ends up saying something slightly different.
 *
 * **One Run button and a Save settings box.** Run uses what is on screen.
 * With the box cleared, that is for this run only and the saved settings
 * stay as they are. With it selected, the changes are saved first. The box
 * shows only once something on screen differs from how the dialog opened,
 * because with nothing changed there is nothing to keep, and it starts
 * cleared each time it shows.
 *
 * It replaced a second button, Save and run. Run does not always save,
 * because every later run, and any CI trigger set on these settings, uses
 * what is saved: a change meant for one run would quietly become everyone's.
 * That is the problem this footer exists for: before it, running once with
 * something different meant making another template, and the list grew
 * every time anyone wanted a one-off.
 */
import { useEffect, useState } from 'react'
import { Play } from 'lucide-react'
import { Button, Checkbox, DialogFooter } from '@/components/ui'

export interface RunTemplateLaunchFooterProps {
  /** Disables the footer while a save or a start is in flight. */
  busy: boolean
  /** Blocks Run when the form is not complete enough to run. */
  canRun: boolean
  onCancel: () => void
  /** Start the run. `save` is true when Save settings is selected: save
   * what is on screen first, then run. */
  onRun: (save: boolean) => void
  /** Show the Save settings box. The dialog passes true once what is on
   * screen differs from how it opened, and never for settings made for one
   * test or one suite, where saving would write that one run's values into
   * the settings every later run shares. */
  offerSave?: boolean
}

export function RunTemplateLaunchFooter({
  busy,
  canRun,
  onCancel,
  onRun,
  offerSave = false,
}: RunTemplateLaunchFooterProps) {
  const [save, setSave] = useState(false)
  // Cleared whenever the box goes away, so it shows cleared when it comes
  // back: changing a value back to how it was takes back the offer too.
  useEffect(() => {
    if (!offerSave) setSave(false)
  }, [offerSave])
  const saving = offerSave && save

  return (
    <DialogFooter className="sm:items-center">
      {offerSave && (
        <label className="flex items-center gap-2 text-sm sm:mr-auto" title="Keep these changes for later runs">
          <Checkbox checked={save} onCheckedChange={setSave} disabled={busy} aria-label="Save settings" />
          <span>Save settings</span>
        </label>
      )}
      <Button variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
      {/* The hint sits on a wrapping span, not on the button. A disabled
          button ignores pointer events, so a `title` on it never appears —
          which is how a tooltip meant to explain WHY a control is
          unavailable ends up unreachable exactly when it is needed.
          The span is not disabled and still shows it. */}
      <span
        title={saving
          ? 'Save these settings, then start the run.'
          : 'Use these settings for this run only. What you have saved stays as it is.'}
      >
        <Button onClick={() => onRun(saving)} disabled={busy || !canRun}>
          <Play className="h-3.5 w-3.5 mr-1.5" />
          Run
        </Button>
      </span>
    </DialogFooter>
  )
}
