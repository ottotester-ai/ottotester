/**
 * The zip request limit: two at once, the rest wait in order, and a
 * waiter leaves at 60 seconds, when its client goes, or at once when the
 * line is full.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  takeZipTurn,
  ZipBusyError,
  ZipRequestGoneError,
  ZIP_BUSY_MESSAGE,
  ZIP_MAX_WAITING,
  ZIP_REQUESTS_AT_ONCE,
  ZIP_WAIT_MS,
} from '../zipRequestLimit.js'

/** Whether each promise has settled yet, without waiting for it. */
async function settled(...ps: Array<Promise<unknown>>): Promise<boolean[]> {
  const marks = ps.map(() => false)
  ps.forEach((p, i) => { p.then(() => { marks[i] = true }, () => { marks[i] = true }) })
  await vi.advanceTimersByTimeAsync(0)
  return marks
}

describe('takeZipTurn', () => {
  const held: Array<() => void> = []
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(async () => {
    // Give every turn back, so one test's line doesn't reach the next.
    while (held.length) held.pop()!()
    vi.useRealTimers()
  })
  const take = async (signal?: AbortSignal) => { const g = await takeZipTurn(signal); held.push(g); return g }

  it('lets two in, and the third in once one gives its turn back', async () => {
    expect(ZIP_REQUESTS_AT_ONCE).toBe(2)
    const a = await take()
    await take()
    const third = takeZipTurn()
    expect(await settled(third)).toEqual([false])
    a()
    held.push(await third)
  })

  it('lets waiters in first come, first served', async () => {
    const a = await take(); const b = await take()
    const order: string[] = []
    const first = takeZipTurn().then(g => { order.push('first'); held.push(g) })
    const second = takeZipTurn().then(g => { order.push('second'); held.push(g) })
    b(); a()
    await Promise.all([first, second])
    expect(order).toEqual(['first', 'second'])
  })

  it('gives up at 60 seconds with the plain message, and never lets that one in', async () => {
    const a = await take(); await take()
    const late = takeZipTurn()
    const outcome = expect(late).rejects.toBeInstanceOf(ZipBusyError)
    await vi.advanceTimersByTimeAsync(ZIP_WAIT_MS)
    await outcome
    expect(ZIP_BUSY_MESSAGE).toBe('OttoTester is busy with other imports. Try again in a minute.')
    // The freed turn goes to a newcomer, not to the one that gave up.
    a()
    expect(await settled(take())).toEqual([true])
  })

  it('drops a waiter whose client leaves', async () => {
    await take(); const b = await take()
    const client = new AbortController()
    const leaving = takeZipTurn(client.signal)
    const outcome = expect(leaving).rejects.toBeInstanceOf(ZipRequestGoneError)
    client.abort()
    await outcome
    b()
    expect(await settled(take())).toEqual([true])
  })

  it('answers busy at once when the line is full', async () => {
    await take(); await take()
    const waiting = Array.from({ length: ZIP_MAX_WAITING }, () => takeZipTurn())
    waiting.forEach(w => w.catch(() => undefined))
    await expect(takeZipTurn()).rejects.toBeInstanceOf(ZipBusyError)
    await vi.advanceTimersByTimeAsync(ZIP_WAIT_MS)
  })

  it('counts a turn given back twice only once', async () => {
    const a = await take(); await take()
    a(); a()
    await take()
    // Two held: a third still waits.
    const fourth = takeZipTurn()
    fourth.catch(() => undefined)
    expect(await settled(fourth)).toEqual([false])
    await vi.advanceTimersByTimeAsync(ZIP_WAIT_MS)
  })
})
