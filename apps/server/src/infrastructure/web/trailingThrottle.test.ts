/**
 * `createTrailingThrottle`: the live run stream's rate limit. An update held
 * back by the limit is sent once it runs out, never dropped.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTrailingThrottle } from './trailingThrottle.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function setup() {
  const sent: Array<[string, number]> = []
  const throttle = createTrailingThrottle<number>(500, (k, v) => { sent.push([k, v]) }, () => Date.now())
  return { sent, throttle }
}

describe('createTrailingThrottle', () => {
  it('sends the first update at once', () => {
    const { sent, throttle } = setup()
    throttle.push('run-1', 1)
    expect(sent).toEqual([['run-1', 1]])
  })

  it('sends the newest held-back update when the limit runs out', () => {
    const { sent, throttle } = setup()
    throttle.push('run-1', 1)
    vi.advanceTimersByTime(100)
    throttle.push('run-1', 2)
    throttle.push('run-1', 3)
    expect(sent).toEqual([['run-1', 1]])

    vi.advanceTimersByTime(400)
    expect(sent).toEqual([['run-1', 1], ['run-1', 3]])
  })

  it('sends an immediate update now and drops what was held back', () => {
    const { sent, throttle } = setup()
    throttle.push('run-1', 1)
    throttle.push('run-1', 2)
    throttle.push('run-1', 9, { immediate: true })
    vi.advanceTimersByTime(1000)
    expect(sent).toEqual([['run-1', 1], ['run-1', 9]])
  })

  it('keeps each key to its own limit', () => {
    const { sent, throttle } = setup()
    throttle.push('run-1', 1)
    throttle.push('run-2', 1)
    expect(sent).toEqual([['run-1', 1], ['run-2', 1]])
  })

  it('sends nothing for a key that was cleared', () => {
    const { sent, throttle } = setup()
    throttle.push('run-1', 1)
    throttle.push('run-1', 2)
    throttle.clear('run-1')
    vi.advanceTimersByTime(1000)
    expect(sent).toEqual([['run-1', 1]])
  })
})
