/**
 * Open and close a pop-up layer (a dialog, a drawer, a menu, a popover)
 * the way a person does, without racing it.
 *
 * React Aria moves focus into a layer a moment after it opens, and a key
 * goes where focus is. An Escape pressed before focus arrives lands on the
 * page and closes nothing, and a test that then looks behind the layer
 * finds the page hidden. So:
 *
 * - `waitForLayerFocus(layer)` waits until focus is inside the layer.
 * - `closeLayerWithEscape(layer)` does that, presses Escape, and waits
 *   until the layer has left the page.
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

export async function closeLayerWithEscape(layer: FindLayer): Promise<void> {
  await waitForLayerFocus(layer)
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(layer()).toBeNull())
}
