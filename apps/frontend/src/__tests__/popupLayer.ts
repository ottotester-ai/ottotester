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
 * - `waitForFocusBack(trigger)` waits until focus has come back after a
 *   layer closed: on `trigger`, or anywhere else the screen sent it, or
 *   `trigger` has left the page. It waits through the frame where focus is
 *   on nothing.
 * - `closeLayerWithEscape(layer, trigger?)` waits for focus in the layer,
 *   presses Escape, waits until the layer has left the page, and then, given
 *   the button that opened it, waits for focus to come back.
 *
 * `layer` is a function that finds the layer, such as
 * `() => screen.queryByRole('menu')`, so each wait looks again.
 */
import { expect } from 'vitest'
import { waitFor } from '@testing-library/react'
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

/** True once focus has come back after a layer closed. */
export function focusIsBack(trigger: HTMLElement): boolean {
  const active = document.activeElement
  if (!trigger.isConnected || active === trigger) return true
  return active !== null && active !== document.body
}

export async function waitForFocusBack(trigger: HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(focusIsBack(trigger), 'focus is still on nothing after the layer closed').toBe(true)
  })
}

export async function closeLayerWithEscape(layer: FindLayer, trigger?: HTMLElement): Promise<void> {
  await waitForLayerFocus(layer)
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(layer()).toBeNull())
  if (trigger) await waitForFocusBack(trigger)
}
