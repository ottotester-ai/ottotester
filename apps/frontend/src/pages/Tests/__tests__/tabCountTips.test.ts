/**
 * The words of the hover tips on the Tests page's two tab counts, for
 * each case the approved mockup lists: singular and plural, and no tip
 * when there is nothing to explain.
 */
import { describe, it, expect } from 'vitest'
import { activeCountTip, proposedCountTip } from '../tabCountTips'

const FIXTURE = 'A fixture signs in or gets things ready before the tests run.'

describe('the Active count tip', () => {
  it('says how many fixtures the number leaves out', () => {
    expect(activeCountTip(10, 1)).toBe(`10 tests, not counting 1 fixture. ${FIXTURE}`)
  })

  it('uses the singular for one test and the plural for several fixtures', () => {
    expect(activeCountTip(1, 3)).toBe(`1 test, not counting 3 fixtures. ${FIXTURE}`)
  })

  it('has no tip when there are no fixtures, since the number then matches the list', () => {
    expect(activeCountTip(7, 0)).toBeNull()
  })

  it('has no tip when there are no tests, since the number is not shown', () => {
    expect(activeCountTip(0, 2)).toBeNull()
  })
})

describe('the Proposed count tip', () => {
  it('says what the number counts and how many already have tests', () => {
    expect(proposedCountTip(4, 8, 'Staging')).toBe(
      "4 proposed tests don't have a test script yet in Staging. The other 8 already have tests on the Active tab.",
    )
  })

  it('uses the singular for one waiting and one with a test', () => {
    expect(proposedCountTip(1, 1, 'Staging')).toBe(
      "1 proposed test doesn't have a test script yet in Staging. The other one already has a test on the Active tab.",
    )
  })

  it('says only what is waiting when none has a test yet', () => {
    expect(proposedCountTip(3, 0, 'Staging')).toBe("3 proposed tests don't have a test script yet in Staging.")
  })

  it('has no tip when nothing is waiting, since the number is not shown', () => {
    expect(proposedCountTip(0, 5, 'Staging')).toBeNull()
  })
})
