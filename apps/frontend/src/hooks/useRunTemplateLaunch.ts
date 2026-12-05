/**
 * The run that a run-settings dialog starts, for whichever dialog is
 * showing the launch footer.
 *
 * All three dialogs need the same thing: run with what is on screen, saving
 * it first when the operator asked to keep it, with the same in-flight guard
 * around both. The dialogs differ in what they save and what they collect;
 * they do not differ in this, so it lives once.
 *
 * **Whether anything changed.** The footer offers to save only once what is
 * on screen differs from how the dialog opened. The first `buildSettings()`
 * is kept as the opening values, and every render compares against it. The
 * comparison is of the stored shape, not of each field, so a field added to
 * a dialog is covered without touching this.
 *
 * A dialog can still be settling when it first renders: Max test cases is
 * trimmed to the per-run limit once the server says what it is. A dialog
 * with such a value passes `normalize`, which applies the same trim, and
 * both sides of the comparison go through it. So the trim never reads as a
 * change, whether it lands before or after the operator changes something,
 * and undoing their change hides the box again.
 *
 * The guard is a ref rather than the busy flag: a second click lands before
 * React has applied the state update from the first, so reading state to
 * decide would start two runs. Same reason `useLiveRun` keeps one.
 */
import { useCallback, useRef, useState } from 'react'

export interface RunTemplateLaunch {
  /** True while a save or a start is in flight. Disables the footer. */
  busy: boolean
  /** Whether what is on screen differs from how the dialog opened. The
   * footer shows Save settings only then: with nothing changed there is
   * nothing to keep. */
  changed: boolean
  /** Start the run with what is on screen. With `save`, keep it first, and
   * start nothing if the save fails. */
  run: (save: boolean) => Promise<void>
}

export function useRunTemplateLaunch(opts: {
  /** Collect the form as the template's stored shape. */
  buildSettings: () => Record<string, unknown>
  /** Persist the form. Resolves `true` when the write landed, `false`
   * when it failed — the caller has already told the operator why.
   * A run that was to save does NOT start on `false`: starting it after a
   * failed save would use the old saved values while the screen shows the
   * new ones, which is the most confusing outcome available. */
  save: () => Promise<boolean>
  /** Start the run. `settings` present means "for this run only". */
  launch: (settings?: Record<string, unknown>) => Promise<void> | void
  /** Applied to both the opening values and what is on screen before they
   * are compared: the trims the dialog makes by itself, such as Max test
   * cases to the per-run limit once it is known. */
  normalize?: (settings: Record<string, unknown>) => Record<string, unknown>
  /** Values on screen that saving keeps but a run does not use, such as
   * "Set as default template". Changing one counts as a change. */
  savedOnly?: unknown
}): RunTemplateLaunch {
  const { buildSettings, save, launch, normalize, savedOnly } = opts
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  // The opening values, taken on the first render, before anyone can type.
  // Kept as they were, and normalized afresh on every comparison, so a trim
  // that arrives later applies to both sides.
  const now = { settings: buildSettings(), savedOnly: savedOnly ?? null }
  const opening = useRef<typeof now | null>(null)
  if (opening.current === null) opening.current = now
  const view = (v: typeof now) =>
    JSON.stringify([normalize ? normalize(v.settings) : v.settings, v.savedOnly])
  const changed = view(now) !== view(opening.current)

  const run = useCallback(
    async (saveFirst: boolean) => {
      if (inFlight.current) return
      inFlight.current = true
      setBusy(true)
      try {
        if (saveFirst) {
          if (!(await save())) return
          // Saved values ARE the template now, so the run needs no
          // override — sending one would be the same values twice, and
          // the second copy would be the one that goes stale.
          await launch()
        } else {
          await launch(buildSettings())
        }
      } finally {
        inFlight.current = false
        setBusy(false)
      }
    },
    [buildSettings, save, launch],
  )

  return { busy, changed, run }
}
