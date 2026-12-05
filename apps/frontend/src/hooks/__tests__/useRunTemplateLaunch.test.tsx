/**
 * The run a run-settings dialog starts, and whether its
 * Save settings box is offered.
 *
 * Four rules, each of which fails quietly if it breaks:
 *
 *   - Run without Save settings does not save. If it did, the operator's
 *     one-off would become what every future run does — the exact drift
 *     that removing per-call settings was meant to stop.
 *   - Run with Save settings does not run when the save failed. Otherwise
 *     the run uses the old saved values while the screen shows the new
 *     ones, and nothing on screen says which it used.
 *   - A second click does not start a second run. React has not applied
 *     the busy flag when the second click lands, so a state-based guard
 *     reads false and lets it through.
 *   - The box is offered only once something differs from how the dialog
 *     opened, and a trim the dialog makes by itself after opening (to the
 *     per-run limit) is not a change, before or after an edit.
 */
import { renderHook, act, waitFor } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'

import { useRunTemplateLaunch } from '../useRunTemplateLaunch'

function setup(overrides: Partial<Parameters<typeof useRunTemplateLaunch>[0]> = {}) {
  const buildSettings = vi.fn(() => ({ playwrightTimeout: 45_000 }))
  const save = vi.fn(async () => true)
  const launch = vi.fn(async () => {})
  const hook = renderHook(() =>
    useRunTemplateLaunch({ buildSettings, save, launch, ...overrides }),
  )
  return { hook, buildSettings, save, launch }
}

type Extra = { savedOnly?: unknown; normalize?: (s: Record<string, unknown>) => Record<string, unknown> }

/** Max test cases trimmed to a limit, as the Create and Resume dialogs do;
 * `null` while the limit is not known yet. */
const trimTo = (limit: number | null) => (s: Record<string, unknown>) =>
  limit !== null && typeof s.maxTestCases === 'number' && s.maxTestCases > limit
    ? { ...s, maxTestCases: limit }
    : s

/** A dialog whose values the test can change between renders. */
function dialog(initial: Record<string, unknown>, extra: Extra = {}) {
  let values = initial
  const hook = renderHook(
    (props: Extra) => useRunTemplateLaunch({
      buildSettings: () => values,
      save: async () => true,
      launch: async () => {},
      ...props,
    }),
    { initialProps: extra },
  )
  return {
    hook,
    set(next: Record<string, unknown>, props = extra) {
      values = next
      hook.rerender(props)
    },
  }
}

describe('useRunTemplateLaunch', () => {
  it('runs with what is on screen and saves nothing', async () => {
    const { hook, save, launch } = setup()

    await act(() => hook.result.current.run(false))

    expect(save).not.toHaveBeenCalled()
    expect(launch).toHaveBeenCalledWith({ playwrightTimeout: 45_000 })
  })

  it('saves first, then runs with no override', async () => {
    const { hook, save, launch } = setup()

    await act(() => hook.result.current.run(true))

    expect(save).toHaveBeenCalled()
    // No override: the saved values ARE the template now, and a second copy
    // of them on the request is the one that could go stale.
    expect(launch).toHaveBeenCalledWith()
  })

  it('does not run when the save failed', async () => {
    const save = vi.fn(async () => false)
    const { hook, launch } = setup({ save })

    await act(() => hook.result.current.run(true))

    expect(save).toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
  })

  it('starts one run on a double click', async () => {
    // Both clicks land before React applies the busy flag, which is why the
    // guard is a ref. Reading state here would let the second through.
    let release: () => void = () => {}
    const launch = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const { hook } = setup({ launch })

    act(() => {
      void hook.result.current.run(false)
      void hook.result.current.run(false)
    })
    await waitFor(() => expect(launch).toHaveBeenCalled())
    expect(launch).toHaveBeenCalledTimes(1)

    await act(async () => { release() })
  })

  it('clears busy even when the run throws', async () => {
    const launch = vi.fn(async () => { throw new Error('server said no') })
    const { hook } = setup({ launch })

    await act(async () => {
      await hook.result.current.run(false).catch(() => {})
    })

    // A stuck busy flag leaves the footer disabled with no way back other
    // than closing the dialog.
    expect(hook.result.current.busy).toBe(false)
  })
})

describe('useRunTemplateLaunch — whether anything changed', () => {
  it('reports nothing changed when the dialog has just opened', () => {
    const { hook } = dialog({ playwrightTimeout: 10_000 })
    expect(hook.result.current.changed).toBe(false)
  })

  it('reports a change, and none once the value is put back', () => {
    const d = dialog({ playwrightTimeout: 10_000 })
    d.set({ playwrightTimeout: 30_000 })
    expect(d.hook.result.current.changed).toBe(true)
    d.set({ playwrightTimeout: 10_000 })
    expect(d.hook.result.current.changed).toBe(false)
  })

  it('counts a saved-only value, such as Set as default, as a change', () => {
    const d = dialog({ playwrightTimeout: 10_000 }, { savedOnly: false })
    d.set({ playwrightTimeout: 10_000 }, { savedOnly: true })
    expect(d.hook.result.current.changed).toBe(true)
  })

  it('does not count the trim to the per-run limit as a change', () => {
    // Max test cases drops from the 8 picked to the limit of 5 once the
    // limit arrives. Nobody changed it.
    const d = dialog({ maxTestCases: 8 }, { normalize: trimTo(null) })
    d.set({ maxTestCases: 8 }, { normalize: trimTo(5) })
    expect(d.hook.result.current.changed).toBe(false)
    d.set({ maxTestCases: 5 }, { normalize: trimTo(5) })
    expect(d.hook.result.current.changed).toBe(false)
    // A change after that still counts.
    d.set({ maxTestCases: 3 }, { normalize: trimTo(5) })
    expect(d.hook.result.current.changed).toBe(true)
  })

  it('keeps a change made before the limit arrived, and drops it once it is undone', () => {
    // Opened at 8, timeout changed, then the limit trims 8 to 5, then the
    // timeout is put back. Nothing the operator made is left, so the box
    // must go (Codex review).
    const d = dialog({ maxTestCases: 8, playwrightTimeout: 10_000 }, { normalize: trimTo(null) })
    d.set({ maxTestCases: 8, playwrightTimeout: 30_000 }, { normalize: trimTo(null) })
    d.set({ maxTestCases: 5, playwrightTimeout: 30_000 }, { normalize: trimTo(5) })
    expect(d.hook.result.current.changed).toBe(true)
    d.set({ maxTestCases: 5, playwrightTimeout: 10_000 }, { normalize: trimTo(5) })
    expect(d.hook.result.current.changed).toBe(false)
  })
})
