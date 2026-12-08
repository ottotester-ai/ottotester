/**
 * Pick an option in a `Select` (a drop-down) the way a person does: open it
 * with its button, then click the option. A `Select` is a button and a
 * list the app draws, not the browser's own `<select>`, so a test can't set
 * its value directly.
 *
 * - `chooseOption(button, value)` picks the option whose value is `value`.
 *   It waits for the open list to take focus first. After the pick, it
 *   waits for that list to close and for focus's hand-back to its button
 *   (`popupLayer`), so whatever the test opens next isn't robbed of focus a
 *   frame later.
 * - `chooseOptionAsUser(user, button, value)` does the same with
 *   user-event.
 *
 * - `selectedValue(button)` reads the value picked now ('' for none), and
 *   `selectedLabel(button)` the label the button shows.
 * - `selectButtons()` finds every drop-down's button on the page, and
 *   `selectShowing(label)` the one showing that label.
 * - `optionPairs(button)` lists every option as `[value, label]`.
 * - `optionValues(button)` and `optionLabels(button)` list every option.
 *
 * `button` is the drop-down's button, such as `screen.getByLabelText('Role')`.
 * Each helper also takes a browser `<select>`, for screens not moved yet.
 * The last three read the hidden `<select>` React Aria keeps beside the
 * button for forms, which always holds the value and the options.
 */
import { expect } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { waitForFocusBack, waitForLayerFocus } from './popupLayer'
import { optionKey as toKey, valueOfKey as fromKey } from '@/components/ui/select'

/** The list this drop-down opened: the one holding focus. Another list
 * already on the page is left alone. */
const openList = (): HTMLElement | null =>
  screen.queryAllByRole('listbox', { hidden: true }).find((list) => list.contains(document.activeElement)) ?? null

/** The option with this value in the open list. */
function optionFor(list: HTMLElement, value: string): HTMLElement {
  const option = within(list)
    .getAllByRole('option', { hidden: true })
    .find((el) => el.getAttribute('data-key') === toKey(value))
  expect(option, `no option with value "${value}" in the open list`).toBeDefined()
  return option!
}

const isNative = (el: HTMLElement): el is HTMLSelectElement => el.tagName === 'SELECT'

/** After a pick: the list that opened has left the page, and focus's
 * hand-back is over. */
async function listClosed(list: HTMLElement, button: HTMLElement): Promise<void> {
  await waitFor(() => expect(list.isConnected, 'the open list is still on the page').toBe(false))
  await waitForFocusBack(button)
}

export async function chooseOption(button: HTMLElement, value: string): Promise<void> {
  if (isNative(button)) {
    fireEvent.change(button, { target: { value } })
    return
  }
  fireEvent.click(button)
  const list = await waitForLayerFocus(openList)
  fireEvent.click(optionFor(list, value))
  await listClosed(list, button)
}

export async function chooseOptionAsUser(
  user: { click: (element: Element) => Promise<void>; selectOptions: (element: Element, value: string) => Promise<void> },
  button: HTMLElement,
  value: string,
): Promise<void> {
  if (isNative(button)) {
    await user.selectOptions(button, value)
    return
  }
  await user.click(button)
  const list = await waitForLayerFocus(openList)
  await user.click(optionFor(list, value))
  await listClosed(list, button)
}

/** The hidden `<select>` React Aria keeps beside the drop-down's button. */
function hiddenSelect(button: HTMLElement): HTMLSelectElement {
  if (isNative(button)) return button
  const select = button.parentElement?.querySelector<HTMLSelectElement>('[data-testid="hidden-select-container"] select')
  expect(select, 'not a Select button').toBeTruthy()
  return select!
}

export function selectedValue(button: HTMLElement): string {
  return fromKey(hiddenSelect(button).value)
}

/** Every option, in order, leaving out React Aria's empty placeholder. */
function realOptions(button: HTMLElement): HTMLOptionElement[] {
  if (isNative(button)) return Array.from(button.options)
  return Array.from(hiddenSelect(button).options).filter((o, i) => !(i === 0 && o.value === ''))
}

export function optionValues(button: HTMLElement): string[] {
  return realOptions(button).map((o) => fromKey(o.value))
}

export function optionLabels(button: HTMLElement): string[] {
  return realOptions(button).map((o) => o.textContent ?? '')
}

export function selectedLabel(button: HTMLElement): string {
  return realOptions(button).find((o) => o.selected)?.textContent ?? ''
}

export function optionPairs(button: HTMLElement): [string, string][] {
  return realOptions(button).map((o) => [fromKey(o.value), o.textContent ?? ''])
}

export function selectButtons(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="hidden-select-container"]'))
    .map((hidden) => hidden.parentElement!.querySelector<HTMLElement>('button')!)
}

export function selectShowing(label: string): HTMLElement {
  const button = selectButtons().find((b) => selectedLabel(b) === label)
  expect(button, `no drop-down showing "${label}"`).toBeDefined()
  return button!
}
