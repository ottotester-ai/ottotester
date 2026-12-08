/**
 * The step a run log link pointed out belongs to the test it opened:
 * picking another test drops it from the address, so that test isn't
 * marked at the same step number.
 */
import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { useTestsSelection } from '../useTestsSelection'

function setup(initial: string) {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[initial]}>{children}</MemoryRouter>
  return renderHook(() => ({ sel: useTestsSelection(), loc: useLocation() }), { wrapper })
}

describe('the step a link opened a test at', () => {
  it('is dropped when another test is picked', () => {
    const { result } = setup('/tests?selected=test-a&step=2')
    expect(new URLSearchParams(result.current.loc.search).get('step')).toBe('2')
    act(() => { result.current.sel.setSelection({ kind: 'test', id: 'b' }) })
    const params = new URLSearchParams(result.current.loc.search)
    expect(params.get('selected')).toBe('test-b')
    expect(params.get('step')).toBeNull()
  })
})
