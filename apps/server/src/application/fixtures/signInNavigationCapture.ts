/**
 * Choose which recent browser actions constitute "how we reached sign-in".
 *
 * The observer sees a stream of settled navigations. When one of them lands on
 * a curated provider, some suffix of the actions that preceded it is the path
 * from the application to that provider — and everything before that suffix is
 * ordinary exploration. Picking that boundary is the whole problem: capture too
 * little and the replay starts in the wrong place, capture too much and we
 * persist unrelated planner activity as if it were sign-in.
 *
 * The rule, walking BACKWARDS from the provider match:
 *
 *   - Take actions whose pre-action page was NOT itself a provider page.
 *     Reaching one means we have walked back past the app→provider hop; the
 *     planner clicking around inside the provider is not how it got there.
 *   - Stop when the origin changes. A sign-in path leaves the app exactly
 *     once; a second origin change means we have wandered into a different
 *     site's history.
 *
 * Deliberately conservative — every rejection simply records nothing, and the
 * run behaves as it did before. A wrong recording is far worse than none: it
 * would replay into an unknown state on every future run.
 */
import type { RecordedSignInStep } from '@server/types/index.js'

/**
 * One observed action. `step` is null when the action could not be parsed
 * into an allowlisted shape.
 *
 * Unparseable actions are still buffered, and that is load-bearing: dropping
 * them at buffer time would let a window silently CLOSE OVER a gap, producing
 * a sequence that replays two clicks where three happened. Keeping the hole
 * visible is what lets us refuse the whole capture instead.
 */
export interface BufferedAction {
  step: RecordedSignInStep | null
  /** The page the action ran on — i.e. where the browser was BEFORE it. */
  pageUrlBefore: string
}

export interface CapturedSignInNavigation {
  startUrl: string
  steps: RecordedSignInStep[]
}

/** More than this many actions means we are capturing exploration, not a
 * sign-in path. Real ones are one or two clicks; three allows an interstitial
 * ("Sign in" -> "Sign in with X" -> provider) without opening the door wider. */
export const MAX_CAPTURED_STEPS = 3

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/**
 * Returns the captured navigation, or null to record nothing.
 *
 * Null cases, all treated identically by the caller: nothing collected, a
 * hole in the window, more actions than the cap, or an unparseable URL.
 */
export function selectSignInNavigation(
  buffer: readonly BufferedAction[],
  isProviderUrl: (url: string) => boolean,
  opts: { maxSteps?: number } = {},
): CapturedSignInNavigation | null {
  const maxSteps = opts.maxSteps ?? MAX_CAPTURED_STEPS
  const collected: BufferedAction[] = []
  let expectedOrigin: string | null = null

  for (let i = buffer.length - 1; i >= 0; i--) {
    const action = buffer[i]
    // Walked back to a page that is itself the provider: the app→provider
    // hop is already behind us, so stop.
    if (isProviderUrl(action.pageUrlBefore)) break

    const origin = originOf(action.pageUrlBefore)
    if (!origin) break
    if (expectedOrigin === null) expectedOrigin = origin
    else if (origin !== expectedOrigin) break

    collected.push(action)
    // Stop early once we exceed the cap — no point walking further back, and
    // it bounds the work regardless of buffer size.
    if (collected.length > maxSteps) return null
  }

  if (collected.length === 0) return null
  // A hole anywhere in the window sinks the whole capture. Half a sign-in
  // path is not a usable one.
  if (collected.some(a => a.step === null)) return null

  const ordered = collected.reverse()
  return {
    startUrl: ordered[0].pageUrlBefore,
    steps: ordered.map(a => a.step as RecordedSignInStep),
  }
}
