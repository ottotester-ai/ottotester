/**
 * The shared waits for a pop-up layer (`popupLayer.ts`, `chooseOption.ts`):
 * after a layer closes, they wait out the frame where focus sits on nothing,
 * and give up after two frames when focus never comes back.
 */
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Select } from '@/components/ui'
import { chooseOption, selectedValue } from './chooseOption'
import { focusIsBack, waitForFocusBack } from './popupLayer'

function twoButtons() {
  render(<><button type="button">Opener</button><button type="button">Elsewhere</button></>)
  return { opener: screen.getByRole('button', { name: 'Opener' }), elsewhere: screen.getByRole('button', { name: 'Elsewhere' }) }
}

describe('waitForFocusBack', () => {
  it('waits while focus sits on nothing, and ends once it lands on the button', async () => {
    const { opener } = twoButtons()
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(focusIsBack(opener)).toBe(false)
    // The late hand-back, two frames on.
    requestAnimationFrame(() => requestAnimationFrame(() => opener.focus()))
    await waitForFocusBack(opener)
    expect(opener).toHaveFocus()
  })

  it('gives up after two frames when focus never comes back, without failing', async () => {
    const { opener, elsewhere } = twoButtons()
    elsewhere.focus()
    let frames = 0
    const count = () => { frames++; if (frames < 10) requestAnimationFrame(count) }
    requestAnimationFrame(count)
    await waitForFocusBack(opener)
    expect(elsewhere).toHaveFocus()
    expect(frames).toBeGreaterThanOrEqual(2)
    expect(frames).toBeLessThan(10)
  })

  it('ends when the button has left the page', () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    opener.remove()
    expect(document.activeElement).toBe(document.body)
    expect(focusIsBack(opener)).toBe(true)
  })
})

describe('chooseOption', () => {
  function Held() {
    const [value, setValue] = useState('')
    return <Select label="Role" value={value} onChange={setValue} options={[{ value: '', label: 'Any role' }, { value: 'admin', label: 'Admin' }]} />
  }

  it('returns only once the list has closed and focus is back on the drop-down', async () => {
    render(<Held />)
    const button = screen.getByRole('button', { name: /Role/ })
    await chooseOption(button, 'admin')
    expect(selectedValue(button)).toBe('admin')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('picks from the list it opened, and does not wait on another list already on the page', async () => {
    render(
      <>
        <ul role="listbox" aria-label="Always shown">
          <li role="option" aria-selected="false" data-key="admin">Admin elsewhere</li>
        </ul>
        <Held />
      </>,
    )
    const button = screen.getByRole('button', { name: /Role/ })
    await chooseOption(button, 'admin')
    expect(selectedValue(button)).toBe('admin')
    expect(screen.getByRole('listbox', { name: 'Always shown' })).toBeInTheDocument()
    expect(button).toHaveFocus()
  })
})
