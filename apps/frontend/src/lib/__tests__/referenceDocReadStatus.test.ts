import { describe, it, expect } from 'vitest'
import { failedLine, readingLabel, readProgressCount, retryingLine } from '../referenceDocReadStatus'

const now = Date.parse('2026-10-18T12:00:00Z')
const at = (ms: number) => new Date(now + ms).toISOString()

describe('retryingLine', () => {
  it('says why and in how many minutes, rounding up', () => {
    expect(retryingLine({ extractionFailureKind: 'no-response', extractionRetryAt: at(110_000) }, now))
      .toBe('No response from model, retrying in 2 mins')
    expect(retryingLine({ extractionFailureKind: 'busy', extractionRetryAt: at(30_000) }, now))
      .toBe('Model provider busy, retrying in 1 min')
  })

  it('says retrying now once the time has passed', () => {
    expect(retryingLine({ extractionFailureKind: 'connection', extractionRetryAt: at(-5_000) }, now))
      .toBe('Connection dropped, retrying now')
  })

  it('uses the general line with no kind', () => {
    expect(retryingLine({ extractionRetryAt: at(60_000) }, now)).toBe('Reading this document failed, retrying in 1 min')
  })
})

const progress = (done: number, total: number, roundSize = 6) =>
  ({ partIds: Array.from({ length: total }, (_, i) => `p${i}`), partsDone: done, roundSize })

describe('reading progress', () => {
  it('counts only a read that takes more than one round, in the word the document uses', () => {
    expect(readProgressCount({ readProgress: progress(40, 120) })).toBe('40 of 120 requirements')
    expect(readProgressCount({ readProgress: progress(2, 5), effectiveKind: 'defects' })).toBeNull()
    expect(readProgressCount({ readProgress: progress(6, 12), effectiveKind: 'defects' })).toBe('6 of 12 defects')
    expect(readingLabel({ readProgress: progress(0, 0) })).toBe('Finding requirements…')
    expect(readingLabel({})).toBeNull()
  })

  it('keeps the parts already read in the retrying line', () => {
    expect(retryingLine({ extractionFailureKind: 'busy', extractionRetryAt: at(110_000), readProgress: progress(40, 120) }, now))
      .toBe('Model provider busy, retrying in 2 mins. The 40 requirements already read are kept.')
  })
})

describe('failedLine', () => {
  it('names the tries when there was more than one', () => {
    expect(failedLine({ extractionFailureKind: 'no-response', extractionTries: 2 })).toBe('No response from model after 2 tries.')
  })

  it('leaves the count out after one try, and uses the general line with no kind', () => {
    expect(failedLine({ extractionFailureKind: 'out-of-credits', extractionTries: 1 })).toBe('Out of AI credits.')
    expect(failedLine({})).toBe('Reading this document failed.')
  })

  it('says why the AI account refused, by reason', () => {
    expect(failedLine({ extractionFailureKind: 'unverified', extractionTries: 1 })).toBe("Your OttoCloud email isn't confirmed.")
    expect(failedLine({ extractionFailureKind: 'unpaid', extractionTries: 1 })).toBe("OttoCloud payment isn't set up.")
    expect(failedLine({ extractionFailureKind: 'spending-limit', extractionTries: 1 })).toBe('OttoCloud spending limit reached.')
    expect(failedLine({ extractionFailureKind: 'account-refused', extractionTries: 1 })).toBe("OttoCloud account can't use AI right now.")
  })
})

describe('a refusal that is retried', () => {
  it('reads as one sentence with the retry time', () => {
    expect(retryingLine({ extractionFailureKind: 'unverified', extractionRetryAt: at(290_000) }, now))
      .toBe("Your OttoCloud email isn't confirmed, retrying in 5 mins")
  })
})
