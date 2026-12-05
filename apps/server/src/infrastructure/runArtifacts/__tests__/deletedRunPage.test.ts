/**
 * The answer a file route gives for a run whose files the daily cleanup
 * deleted. The report's own page gets a plain page; other files get JSON.
 */
import { describe, expect, it } from 'vitest'

import {
  deletedRunAnswer,
  deletedRunPage,
  runAgeDays,
} from '@server/infrastructure/runArtifacts/deletedRunPage.js'

describe('runAgeDays', () => {
  it('counts whole days since the run started', () => {
    const now = new Date('2026-10-29T12:00:00Z')
    expect(runAgeDays(new Date('2026-07-17T13:00:00Z'), now)).toBe(103)
    expect(runAgeDays(new Date('2026-07-17T11:00:00Z'), now)).toBe(104)
  })

  it('is null without a start time and never negative', () => {
    const now = new Date('2026-10-29T12:00:00Z')
    expect(runAgeDays(undefined, now)).toBeNull()
    expect(runAgeDays(new Date('2026-11-01T00:00:00Z'), now)).toBe(0)
  })
})

describe('deletedRunPage', () => {
  it('says how old the run is and that the cleanup removed its files', () => {
    const html = deletedRunPage(104)
    expect(html).toContain('This run’s files were deleted')
    expect(html).toContain('This run is 104 days old. The automatic cleanup removed its report, screenshots, videos and traces.')
    expect(html).toContain('Its results are still in your run history.')
  })

  it('names no retention number, since the setting may have changed', () => {
    const html = deletedRunPage(104)
    expect(html).not.toMatch(/kept for/i)
    expect(html).not.toMatch(/\b90\b/)
  })

  it('reads well without a start time and for a one-day-old run', () => {
    expect(deletedRunPage(null)).toContain('The automatic cleanup removed this run’s report, screenshots, videos and traces.')
    expect(deletedRunPage(1)).toContain('This run is 1 day old.')
  })

  it('loads nothing from outside, because the run files are gone', () => {
    const html = deletedRunPage(5)
    expect(html).not.toMatch(/<script|<link|src=/i)
  })
})

describe('deletedRunAnswer', () => {
  it('gives the plain page for the report page', () => {
    const answer = deletedRunAnswer(104, true)
    expect(answer.kind).toBe('html')
    expect(answer.body).toContain('This run’s files were deleted')
  })

  it('gives JSON for any other file', () => {
    expect(deletedRunAnswer(104, false)).toEqual({
      kind: 'json',
      body: { error: 'Run files deleted', ageDays: 104 },
    })
    expect(deletedRunAnswer(null, false)).toEqual({
      kind: 'json',
      body: { error: 'Run files deleted' },
    })
  })
})
