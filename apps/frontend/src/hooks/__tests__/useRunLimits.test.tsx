/**
 * `useRunLimits` — the run ceiling, asked of the server.
 *
 * Three things, and the first is the whole reason this hook exists.
 *
 * **It never guesses.** The ceiling used to be a constant in the bundle
 * and a second constant on the server, so changing it meant editing
 * both. A fallback here would be that second copy under another name,
 * and on a server set to something other than 5 the screen would state
 * one limit and then swap. Callers get the number or `null`.
 *
 * **`null` covers both "not yet" and "the request failed".** Both want
 * the same thing on screen: no number at all.
 *
 * **One request, shared.** Several parts of the screen mount at once and
 * must not each fire their own.
 */
import { render, screen, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = vi.hoisted(() => ({ get: vi.fn() }))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, runLimitsAPI: { get: api.get } }
})

const { useMaxTestCasesPerRun, invalidateRunLimits } = await import('@/hooks/useRunLimits')

/** Renders the hook's value, or "unknown" while it is null. */
function Probe({ label = 'a' }: { label?: string }) {
  const limit = useMaxTestCasesPerRun()
  return <span data-testid={label}>{limit === null ? 'unknown' : String(limit)}</span>
}

beforeEach(() => {
  invalidateRunLimits()
  api.get.mockReset()
})

describe('what it reports', () => {
  it('reports nothing until the server answers', async () => {
    let release: (v: { maxTestCasesPerRun: number }) => void = () => {}
    api.get.mockReturnValue(new Promise(res => { release = res }))

    render(<Probe />)
    // The point: no number is shown, rather than a placeholder 5 that
    // would later change on a server set to anything else.
    expect(screen.getByTestId('a')).toHaveTextContent('unknown')

    release({ maxTestCasesPerRun: 12 })
    await waitFor(() => expect(screen.getByTestId('a')).toHaveTextContent('12'))
  })

  it('reports what the server says, not a built-in', async () => {
    api.get.mockResolvedValue({ maxTestCasesPerRun: 12 })
    render(<Probe />)
    await waitFor(() => expect(screen.getByTestId('a')).toHaveTextContent('12'))
  })

  it('stays unknown when the request fails', async () => {
    // Not 5. A failed read is "we do not know", and a caller that
    // guesses 5 here is the duplicate this hook removed.
    api.get.mockRejectedValue(new Error('offline'))
    render(<Probe />)
    await waitFor(() => expect(api.get).toHaveBeenCalled())
    expect(screen.getByTestId('a')).toHaveTextContent('unknown')
  })
})

describe('how often it asks', () => {
  it('makes one request for several callers mounting at once', async () => {
    api.get.mockResolvedValue({ maxTestCasesPerRun: 7 })
    render(<><Probe label="a" /><Probe label="b" /><Probe label="c" /></>)

    await waitFor(() => expect(screen.getByTestId('c')).toHaveTextContent('7'))
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('retries after a failure rather than reusing the rejection', async () => {
    // A dropped connection on the first mount must not leave every later
    // caller stuck on the same failed promise for the session.
    api.get.mockRejectedValueOnce(new Error('offline'))
    render(<Probe label="a" />)
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))

    api.get.mockResolvedValue({ maxTestCasesPerRun: 7 })
    render(<Probe label="b" />)
    await waitFor(() => expect(screen.getByTestId('b')).toHaveTextContent('7'))
  })
})
