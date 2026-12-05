/**
 * `effectiveDocumentKind`: the one rule for what a reference document
 * counts as. The user's choice wins, then the proposer's suggestion, then
 * Reference with nobody having said.
 */
import { describe, it, expect } from 'vitest'
import { effectiveDocumentKind } from '@server/domain/applications/applicationRepository.js'

describe('effectiveDocumentKind', () => {
  it('uses the user\'s choice over a suggestion', () => {
    expect(effectiveDocumentKind({ kind: 'defects', suggestedKind: 'requirements' }))
      .toEqual({ kind: 'defects', source: 'user' })
  })

  it('uses the suggestion when the user has not chosen', () => {
    expect(effectiveDocumentKind({ suggestedKind: 'requirements' }))
      .toEqual({ kind: 'requirements', source: 'suggested' })
  })

  it('falls back to Reference, decided by nobody', () => {
    expect(effectiveDocumentKind({})).toEqual({ kind: 'reference', source: 'none' })
  })

  it('ignores a stored value outside the three kinds', () => {
    expect(effectiveDocumentKind({ kind: 'sideways', suggestedKind: 'defects' }))
      .toEqual({ kind: 'defects', source: 'suggested' })
    expect(effectiveDocumentKind({ suggestedKind: 'sideways' }))
      .toEqual({ kind: 'reference', source: 'none' })
  })
})
