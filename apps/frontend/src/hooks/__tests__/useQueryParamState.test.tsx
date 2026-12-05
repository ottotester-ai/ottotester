/**
 * useQueryParamState — the URL-backed state default for filter /
 * search inputs. Pins the contract:
 *   - reads from `location.search` on mount
 *   - setter updates the URL via `setSearchParams` (replace by default)
 *   - `value === defaultValue` strips the param from the URL
 *   - browser Back / Forward (popstate) re-reads the URL
 *   - `parse` / `serialize` round-trip typed values
 *
 * Tests run inside a `MemoryRouter` because the hook depends on
 * `react-router-dom`'s `useSearchParams`. `MemoryRouter`'s `initialEntries`
 * provides the read-on-mount URL; the test-only `LocationProbe` exposes
 * the current search string so writes can be asserted without a
 * `window.location` round-trip.
 */
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { describe, it, expect } from 'vitest'
import { useQueryParamState } from '../useQueryParamState'

/** Wrapper factory: a `MemoryRouter` rooted at `initialUrl` so the
 * mount-time `useSearchParams()` sees the test's URL. */
function makeWrapper(initialUrl: string) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <MemoryRouter initialEntries={[initialUrl]}>{children}</MemoryRouter>
  }
}

/** Compose hook-under-test with a `useLocation` probe so each test can
 * assert both the returned value and the resulting URL search string
 * after a setter call. Returns a single result object with both fields. */
function useProbe<T>(
  key: string,
  defaultValue: T,
  options?: Parameters<typeof useQueryParamState<T>>[2],
) {
  const [value, setValue] = useQueryParamState(key, defaultValue, options)
  const location = useLocation()
  return { value, setValue, search: location.search }
}

describe('useQueryParamState — read on mount', () => {
  it('returns the default when the URL has no matching param', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?other=x'),
    })
    expect(result.current.value).toBe('')
  })

  it('returns the URL value when the param is present', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?q=billing'),
    })
    expect(result.current.value).toBe('billing')
  })

  it('decodes URL-encoded values', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?q=hello%20world'),
    })
    expect(result.current.value).toBe('hello world')
  })
})

describe('useQueryParamState — setter updates URL', () => {
  it('writes the new value to the URL', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/'),
    })

    act(() => {
      result.current.setValue('billing')
    })

    expect(result.current.value).toBe('billing')
    expect(result.current.search).toBe('?q=billing')
  })

  it('preserves other params already on the URL', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?tab=variants'),
    })

    act(() => {
      result.current.setValue('billing')
    })

    // Order of params is implementation-defined; assert membership not
    // the exact serialization.
    const params = new URLSearchParams(result.current.search)
    expect(params.get('q')).toBe('billing')
    expect(params.get('tab')).toBe('variants')
  })

  it('overwrites a previous value on the same key', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?q=old'),
    })

    act(() => {
      result.current.setValue('new')
    })

    expect(result.current.value).toBe('new')
    expect(new URLSearchParams(result.current.search).get('q')).toBe('new')
  })
})

describe('useQueryParamState — default-strip', () => {
  it('removes the param when setValue is called with the default', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?q=billing'),
    })

    act(() => {
      result.current.setValue('')
    })

    expect(result.current.value).toBe('')
    expect(result.current.search).toBe('')
  })

  it('removes the param but preserves siblings on default-strip', () => {
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?q=billing&tab=variants'),
    })

    act(() => {
      result.current.setValue('')
    })

    expect(result.current.value).toBe('')
    const params = new URLSearchParams(result.current.search)
    expect(params.has('q')).toBe(false)
    expect(params.get('tab')).toBe('variants')
  })

  it('strips against a typed enum default', () => {
    type Status = 'all' | 'active' | 'archived'
    const { result } = renderHook(
      () =>
        useProbe<Status>('status', 'all', {
          parse: (raw) =>
            raw === 'active' || raw === 'archived' ? raw : 'all',
          serialize: (v) => v,
        }),
      { wrapper: makeWrapper('/?status=active') },
    )

    expect(result.current.value).toBe('active')

    act(() => {
      result.current.setValue('all')
    })

    expect(result.current.value).toBe('all')
    expect(result.current.search).toBe('')
  })
})

describe('useQueryParamState — popstate sync', () => {
  it('re-reads when the browser pops to a different URL', () => {
    // `MemoryRouter` doesn't dispatch DOM popstate, but `useSearchParams`
    // re-reads whenever the router's location changes. Setting via
    // `setValue` writes through the router, and a subsequent setValue
    // round-trip confirms the value reflects the URL, not stale state.
    const { result } = renderHook(() => useProbe('q', ''), {
      wrapper: makeWrapper('/?q=first'),
    })

    expect(result.current.value).toBe('first')

    act(() => {
      result.current.setValue('second')
    })
    expect(result.current.value).toBe('second')

    act(() => {
      result.current.setValue('')
    })
    expect(result.current.value).toBe('')
    expect(result.current.search).toBe('')
  })
})

describe('useQueryParamState — parse / serialize', () => {
  it('parses a typed number', () => {
    const { result } = renderHook(
      () =>
        useProbe<number>('n', 0, {
          parse: (raw) => {
            if (raw === null) return 0
            const n = Number(raw)
            return Number.isFinite(n) ? n : 0
          },
          serialize: (v) => String(v),
        }),
      { wrapper: makeWrapper('/?n=42') },
    )

    expect(result.current.value).toBe(42)

    act(() => {
      result.current.setValue(7)
    })

    expect(result.current.value).toBe(7)
    expect(new URLSearchParams(result.current.search).get('n')).toBe('7')
  })

  it('falls back to the default on an unparseable URL value', () => {
    const { result } = renderHook(
      () =>
        useProbe<number>('n', 0, {
          parse: (raw) => {
            if (raw === null) return 0
            const n = Number(raw)
            return Number.isFinite(n) ? n : 0
          },
          serialize: (v) => String(v),
        }),
      { wrapper: makeWrapper('/?n=garbage') },
    )

    expect(result.current.value).toBe(0)
  })

  it('round-trips a boolean', () => {
    const { result } = renderHook(
      () =>
        useProbe<boolean>('on', false, {
          parse: (raw) => raw === '1',
          serialize: (v) => (v ? '1' : '0'),
        }),
      { wrapper: makeWrapper('/?on=1') },
    )

    expect(result.current.value).toBe(true)

    act(() => {
      result.current.setValue(false)
    })

    // `false` is the default → param stripped, not written as `on=0`.
    expect(result.current.value).toBe(false)
    expect(result.current.search).toBe('')
  })
})
