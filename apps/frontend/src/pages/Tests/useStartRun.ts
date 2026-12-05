/**
 * Start a run from the Tests page and go watch it.
 *
 * Every button that starts a run is on the Tests page and wants exactly
 * this: **Run Tests**, **Resume Tests** and **New Test**, the per-test
 * buttons, which start a run scoped to one test, and **Run Suite**, which
 * hands over what the replay settings dialog collected. They differ in
 * which settings they use and what they send, not in what happens around
 * it — trigger, say so, go to the run. The Runs page starts nothing; it
 * attaches to the run named in its address and watches it.
 *
 * Nothing here saves. A caller passes its values as a one-run override,
 * or passes none after its dialog saved them because Save settings was
 * selected.
 *
 * **One run starting at a time, page-wide.** The Tests page shares its own
 * instance with everything inside it (`SharedStartRun`), so a run starting
 * from one test, a suite or the toolbar grays out every other start button
 * on the page until the request settles. Each caller having its own
 * would let Run Tests start a second run while Run this Test's is still
 * in flight. Outside the page, a caller gets its own instance.
 */
import { createContext, useContext, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { triggerRun } from '@/lib/api'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { useToast } from '@/hooks/useToast'
import { toUserMessage, extractRawDetails } from '@/lib/userMessage'

export interface StartRun {
  /** Trigger, then open the run's report. `settingsOverride` applies to
   * this run only. Resolves when the request has settled. */
  start: (templateId: string, startedMessage: string, settingsOverride?: Record<string, unknown>) => Promise<void>
  /** True while a request is in flight. Disables the trigger. */
  starting: boolean
}

/** The Tests page's own `StartRun`, handed to everything inside it. */
export const SharedStartRun = createContext<StartRun | null>(null)

/** The page's shared instance when there is one, else this caller's own. */
export function useStartRun(): StartRun {
  const shared = useContext(SharedStartRun)
  // Always called, so the hooks run in the same order either way.
  const own = useOwnStartRun()
  return shared ?? own
}

function useOwnStartRun(): StartRun {
  const navigate = useNavigate()
  const wp = useWorkspacePath()
  const toast = useToast()
  const [starting, setStarting] = useState(false)
  // A ref as well as the flag: a second button pressed before React has
  // applied the flag would read it as false.
  const inFlight = useRef(false)

  async function start(
    templateId: string,
    startedMessage: string,
    settingsOverride?: Record<string, unknown>,
  ): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    setStarting(true)
    try {
      const { runId } = await triggerRun(
        templateId,
        settingsOverride ? { settingsOverride } : {},
      )
      toast({ title: startedMessage, variant: 'success' })
      // Watching it is why the button was pressed. A link the
      // operator has to notice is a step between them and what they asked
      // for, and the one they could not find on screen at all.
      //
      // The Runs page, not `/runs/<id>/report`: that route is the
      // Playwright HTML report, which exists only once a run has finished,
      // so it opened on "Report not found" every time. The run id rides
      // along so the page attaches to THIS run rather than to whichever
      // one the active list returns first.
      navigate(wp(`/results?run=${runId}`))
    } catch (err) {
      toast({
        title: 'Could not start',
        description: toUserMessage(err, "Couldn't start the run. Try again."),
        rawDetails: extractRawDetails(err) ?? undefined,
        variant: 'error',
      })
    } finally {
      inFlight.current = false
      setStarting(false)
    }
  }

  return { start, starting }
}
