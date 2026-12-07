/**
 * Type a value into a `NumberField` and leave it, as a person does. The
 * box hands the screen its number when it is left or Enter is pressed,
 * not on each key, so a test that only changes the text would see nothing.
 */
import { fireEvent } from '@testing-library/react'

export function setNumber(box: HTMLElement, value: string) {
  fireEvent.change(box, { target: { value } })
  fireEvent.blur(box)
}
