/**
 * The browser tool list loader: loads once in the background, gives up
 * after a minute by stopping the attempt, and tries again on the next
 * start once a failed attempt has stopped. The
 * loader is a stand-in; starting the real tool server is the agent
 * instructions checker's test.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BROWSER_TOOL_LIST_TIMEOUT_MS, browserToolsIfReady, setBrowserToolLoaderForTests, startLoadingBrowserTools,
} from '../browserToolList.js'

const TOOLS = [{ type: 'function' as const, function: { name: 'browser_snapshot', parameters: {} } }]
const settle = () => new Promise(r => setTimeout(r, 0))

afterEach(() => {
  vi.useRealTimers()
  setBrowserToolLoaderForTests(null)
})

describe('browserToolList', () => {
  it('is not started until something asks for it', () => {
    setBrowserToolLoaderForTests(async () => TOOLS)
    expect(browserToolsIfReady()).toEqual({ status: 'not ready', reason: 'not started' })
  })

  it('loads once, however often it is started', async () => {
    const load = vi.fn(async () => TOOLS)
    setBrowserToolLoaderForTests(load)
    startLoadingBrowserTools()
    expect(browserToolsIfReady()).toEqual({ status: 'not ready', reason: 'loading' })
    startLoadingBrowserTools()
    await settle()
    startLoadingBrowserTools()
    expect(browserToolsIfReady()).toEqual({ status: 'ready', tools: TOOLS })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('gives up after a minute by stopping the attempt, and fails once it has stopped', async () => {
    vi.useFakeTimers()
    let stopped: AbortSignal | undefined
    // Never answers on its own; rejects once told to stop, as the real
    // loader does after closing its server.
    setBrowserToolLoaderForTests((signal) => new Promise((_, reject) => {
      stopped = signal
      signal.addEventListener('abort', () => reject(new Error('stopped')))
    }))
    startLoadingBrowserTools()
    await vi.advanceTimersByTimeAsync(BROWSER_TOOL_LIST_TIMEOUT_MS - 1)
    expect(stopped?.aborted).toBe(false)
    expect(browserToolsIfReady()).toEqual({ status: 'not ready', reason: 'loading' })
    await vi.advanceTimersByTimeAsync(1)
    expect(stopped?.aborted).toBe(true)
    expect(browserToolsIfReady()).toEqual({ status: 'not ready', reason: 'failed' })
  })

  it('tries again on the next start after a failure', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('could not start'))
      .mockResolvedValueOnce(TOOLS)
    setBrowserToolLoaderForTests(load)
    startLoadingBrowserTools()
    await settle()
    expect(browserToolsIfReady()).toEqual({ status: 'not ready', reason: 'failed' })
    startLoadingBrowserTools()
    await settle()
    expect(browserToolsIfReady()).toEqual({ status: 'ready', tools: TOOLS })
  })
})
