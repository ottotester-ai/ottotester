/**
 * The three time-limit rows the run settings dialogs share: Time limit per
 * test, Wait for each check, and Time limit per browser action.
 *
 * Their names and hover texts are the approved wording, with times written
 * out with their units. The browser action row also carries the rule that
 * an action never gets more time than a whole test. Each dialog's own
 * tests check where the rows sit and what the dialog saves.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { secondsInWords } from '@ottotester/shared-types'
import { TestTimeLimitRow } from '../TestTimeLimitRow'
import { CheckWaitRow } from '../CheckWaitRow'
import {
  BrowserStepLimitRow,
  browserStepMsToSave,
  openingBrowserStepSeconds,
} from '../BrowserStepLimitRow'

async function hoverText(name: string): Promise<void> {
  await userEvent.setup().hover(screen.getByRole('button', { name }))
}

describe('TestTimeLimitRow', () => {
  it('is named for what it limits, and its hover text gives the default with units', async () => {
    render(<TestTimeLimitRow value={180} onChange={vi.fn()} />)
    expect(screen.getByLabelText('Time limit per test (sec)')).toHaveValue('180')
    await hoverText('What is the time limit per test?')
    expect(await screen.findByText(
      'The longest one test may run, start to finish. A test that takes longer fails. Default: 180 seconds (3 minutes).',
    )).toBeInTheDocument()
  })

  it('falls back to the default for an empty field, never to 0, which would mean no limit', () => {
    const onChange = vi.fn()
    render(<TestTimeLimitRow value={180} onChange={onChange} />)
    const field = screen.getByLabelText('Time limit per test (sec)')
    // The box reports when it is left, so each value is typed, then left.
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.blur(field)
    expect(onChange).toHaveBeenLastCalledWith(180)
    fireEvent.change(field, { target: { value: '900' } })
    fireEvent.blur(field)
    expect(onChange).toHaveBeenLastCalledWith(300)
  })
})

describe('CheckWaitRow', () => {
  it('takes the default for a cleared field, 0 or a negative number, as before', () => {
    const onChange = vi.fn()
    render(<CheckWaitRow value={20} onChange={onChange} />)
    const field = screen.getByLabelText('Wait for each check (sec)')
    for (const typed of ['-1', '0', '']) {
      fireEvent.change(field, { target: { value: typed } })
      fireEvent.blur(field)
      expect(onChange).toHaveBeenLastCalledWith(5)
    }
    fireEvent.change(field, { target: { value: '99' } })
    fireEvent.blur(field)
    expect(onChange).toHaveBeenLastCalledWith(60)
  })

  it('is named for what it waits for, and its hover text gives the default with units', async () => {
    render(<CheckWaitRow value={5} onChange={vi.fn()} />)
    expect(screen.getByLabelText('Wait for each check (sec)')).toHaveValue('5')
    await hoverText('What is the wait for each check?')
    expect(await screen.findByText(
      'How long a test waits for the page to show what a check expects, like a message or a button, before the check fails. Default: 5 seconds.',
    )).toBeInTheDocument()
  })
})

/** The row with its own state, as a dialog holds it. */
function Harness({ start, perTest }: { start: number; perTest: number }) {
  const [value, setValue] = useState(start)
  return <BrowserStepLimitRow value={value} perTestSeconds={perTest} onChange={setValue} />
}

describe('BrowserStepLimitRow', () => {
  it('says what an action is and that the run stops, with the default in units', async () => {
    render(<BrowserStepLimitRow value={120} perTestSeconds={180} onChange={vi.fn()} />)
    expect(screen.getByLabelText('Time limit per browser action (sec)')).toHaveValue('120')
    await hoverText('What is the time limit per browser action?')
    expect(await screen.findByText(
      'While OttoTester plans or writes tests, it works your site one action at a time, like opening a page or clicking. ' +
      'This is the longest one action may take. If one takes longer, the run stops. ' +
      "It doesn't limit how long the AI takes to answer. Default: 120 seconds (2 minutes).",
    )).toBeInTheDocument()
  })

  it('says why when it is more than the time limit per test, and changes neither number', () => {
    render(<Harness start={120} perTest={60} />)
    const field = screen.getByLabelText('Time limit per browser action (sec)')
    expect(screen.getByText("Can't be more than the time limit per test, 60 seconds (1 minute).")).toBeInTheDocument()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveValue('120')
  })

  it('says nothing when it is at or under the time limit per test', () => {
    render(<BrowserStepLimitRow value={60} perTestSeconds={60} onChange={vi.fn()} />)
    expect(screen.queryByText(/Can't be more than/)).toBeNull()
  })

  it('raises a number below 10 to 10 when the field is left', () => {
    render(<Harness start={120} perTest={180} />)
    const field = screen.getByLabelText('Time limit per browser action (sec)')
    fireEvent.change(field, { target: { value: '5' } })
    expect(field).toHaveValue('5')
    fireEvent.blur(field)
    expect(field).toHaveValue('10')
  })
})

describe('what the browser action row opens on and saves', () => {
  it('opens on the saved value, or the default, never above the time limit per test', () => {
    expect(openingBrowserStepSeconds(200_000, 240)).toBe(200)
    expect(openingBrowserStepSeconds(undefined, 180)).toBe(120)
    // Saved before the limit existed, with a chosen per-test limit of 60.
    expect(openingBrowserStepSeconds(undefined, 60)).toBe(60)
  })

  it('saves what is shown, and holds a hidden one under the time limit per test', () => {
    expect(browserStepMsToSave(150, 180, true)).toBe(150_000)
    expect(browserStepMsToSave(4, 180, true)).toBe(10_000)
    // Resume with Generate off: the row is hidden, so it can't be fixed by
    // hand, and a save must not be refused for it.
    expect(browserStepMsToSave(120, 60, false)).toBe(60_000)
    // Even the minimum is above a 7-second limit per test: cleared, so the
    // default applies, never above the limit per test. Shown or hidden.
    expect(browserStepMsToSave(120, 7, false)).toBeNull()
    expect(browserStepMsToSave(7, 7, true)).toBeNull()
  })

  it('offers no message under a limit per test below 10 seconds, where nothing could fit', () => {
    render(<Harness start={7} perTest={7} />)
    const field = screen.getByLabelText('Time limit per browser action (sec)')
    fireEvent.blur(field)
    // Floored at the limit per test, not raised past it.
    expect(field).toHaveValue('7')
    expect(screen.queryByText(/Can't be more than/)).toBeNull()
  })
})

describe('secondsInWords', () => {
  it('writes seconds first, with minutes when there are any', () => {
    expect(secondsInWords(5)).toBe('5 seconds')
    expect(secondsInWords(1)).toBe('1 second')
    expect(secondsInWords(60)).toBe('60 seconds (1 minute)')
    expect(secondsInWords(120)).toBe('120 seconds (2 minutes)')
    expect(secondsInWords(200)).toBe('200 seconds (3 minutes 20 seconds)')
    expect(secondsInWords(61)).toBe('61 seconds (1 minute 1 second)')
  })
})
