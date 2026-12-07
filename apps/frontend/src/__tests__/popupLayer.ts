/**
 * Open and close a pop-up layer (a dialog, a drawer, a menu, a popover, a
 * drop-down list, a calendar) the way a person does, without racing it.
 *
 * React Aria moves focus a moment after a layer changes, on both sides:
 *
 * - **Opening.** Focus moves into the layer a moment after it appears. An
 *   Escape pressed before then lands on the page and closes nothing.
 * - **Closing.** Focus goes back to the button that opened the layer a
 *   frame after the layer leaves. Until then it sits on nothing (the page's
 *   `body`). A layer the test opens in that frame has the late hand-back
 *   pull focus out of it.
 *
 * So:
 *
 * - `waitForLayerFocus(layer)` waits until focus is inside the layer.
 * - `waitForFocusBack(trigger)` waits out the hand-back after a layer
 *   closed: until focus is on `trigger`, or `trigger` has left the page, or
 *   two animation frames have passed. React Aria hands focus back in the
 *   frame after a layer closes, so two frames cover it. It never fails: a
 *   screen may redraw or disable the button after a pick, and then focus
 *   never comes back to it. A test that cares where focus ends up checks
 *   that itself.
 * - `closeLayerWithEscape(layer, trigger?)` waits for focus in the layer,
 *   presses Escape, waits until the layer has left the page, and then, given
 *   the button that opened it, waits out the hand-back.
 *
 * `layer` is a function that finds the layer, such as
 * `() => screen.queryByRole('menu')`, so each wait looks again.
 */
import { expect } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type FindLayer = () => HTMLElement | null

export async function waitForLayerFocus(layer: FindLayer): Promise<HTMLElement> {
  let found: HTMLElement | null = null
  await waitFor(() => {
    found = layer()
    expect(found).not.toBeNull()
    expect(found!.contains(document.activeElement)).toBe(true)
  })
  return found!
}

/** True once there is nothing left to wait for: focus is on the button, or
 * the button has left the page. */
export function focusIsBack(trigger: HTMLElement): boolean {
  return !trigger.isConnected || document.activeElement === trigger
}

/** Frames to wait at most. The hand-back comes in the first. */
const HAND_BACK_FRAMES = 2

export async function waitForFocusBack(trigger: HTMLElement): Promise<void> {
  for (let i = 0; i < HAND_BACK_FRAMES && !focusIsBack(trigger); i++) {
    await act(async () => {
      await new Promise(requestAnimationFrame)
    })
  }
}

export async function closeLayerWithEscape(layer: FindLayer, trigger?: HTMLElement): Promise<void> {
  await waitForLayerFocus(layer)
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(layer()).toBeNull())
  if (trigger) await waitForFocusBack(trigger)
}
