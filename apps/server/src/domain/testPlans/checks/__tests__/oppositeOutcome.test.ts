/** The fixed lists behind the opposite-outcome check (`oppositeOutcome`). */
import { describe, expect, it } from 'vitest'
import { oppositeOutcome, outcomeOfSentence } from '../oppositeOutcome.js'

describe('the stated outcome of a sentence', () => {
  it.each([
    ['No Records Found', 'empty'],
    ['no results found for that name', 'empty'],
    ['Shows 0 results', 'empty'],
    ['The matching results show', 'shown'],
    ['The employee rows are listed', 'shown'],
    ['Records are returned', 'shown'],
    ['No Records Found is not visible', undefined],
    ['No results is hidden', undefined],
    ["No matches doesn't show", undefined],
    ['No results no longer shows', undefined],
    ['The results do not show', undefined],
    ['No rows are listed', undefined],
    ['The page title reads Employees', undefined],
    ['nodata appears', undefined],
    ["doesn't show No Records Found", undefined],
    ['It never shows No Records Found', undefined],
    ['Nothing found, but the records show', undefined],
    ['The results show, or No Records Found when none match', undefined],
    // The explicit result nouns "list" and "employees".
    ['The employee list shows', 'shown'],
    ['Employees are listed', 'shown'],
    ["The list doesn't show", undefined],
    ['The employee list shows, or No Records Found when none match', undefined],
    // Any other plural stays unjudged.
    ['Errors are shown', undefined],
    ['The filter options are shown', undefined],
  ])('"%s" states %s', (sentence, outcome) => {
    expect(outcomeOfSentence(sentence)).toBe(outcome)
  })
})

describe('opposite outcomes', () => {
  it('is opposite only when the source states one outcome and the check the other', () => {
    expect(oppositeOutcome(['The matching results show'], 'empty')).toBe(true)
    expect(oppositeOutcome(['No Records Found'], 'shown')).toBe(true)
    expect(oppositeOutcome(['The matching results show'], 'shown')).toBe(false)
    expect(oppositeOutcome(['The results show.', 'No Records Found when none match'], 'empty')).toBe(false)
    expect(oppositeOutcome(['The title reads Employees'], 'empty')).toBe(false)
    expect(oppositeOutcome(['The matching results show'], undefined)).toBe(false)
    // A source sentence that states both, in either direction.
    expect(oppositeOutcome(['The results show, or No Records Found when none match'], 'shown')).toBe(false)
    expect(oppositeOutcome(['The results show, or No Records Found when none match'], 'empty')).toBe(false)
    expect(oppositeOutcome(['The employee list shows'], 'empty')).toBe(true)
    expect(oppositeOutcome(['Employees are listed'], 'empty')).toBe(true)
    expect(oppositeOutcome(['Errors are shown'], 'empty')).toBe(false)
  })
})
