/**
 * Unit tests for `computeDefaultExpanded` (bug sweep, item 4).
 *
 * Pure-function check on the collapsible-provider-card heuristic. The
 * runtime wiring is covered by the Integrations integration tests in
 * the sibling file.
 */
import { describe, it, expect } from 'vitest'
import { computeDefaultExpanded } from '../Integrations'

describe('computeDefaultExpanded', () => {
  it('collapses BOTH when both providers are connected', () => {
    expect(computeDefaultExpanded(true, true)).toEqual({
      github: false,
      slack: false,
    })
  })

  it('expands the unconnected one when only GitHub is connected', () => {
    expect(computeDefaultExpanded(true, false)).toEqual({
      github: false,
      slack: true,
    })
  })

  it('expands the unconnected one when only Slack is connected', () => {
    expect(computeDefaultExpanded(false, true)).toEqual({
      github: true,
      slack: false,
    })
  })

  it('expands BOTH when neither provider is connected (onboarding view)', () => {
    expect(computeDefaultExpanded(false, false)).toEqual({
      github: true,
      slack: true,
    })
  })
})
