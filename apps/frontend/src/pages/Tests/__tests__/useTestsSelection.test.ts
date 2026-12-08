/**
 * URL state machine for the unified Tests page.
 *
 * The hook itself wraps `useSearchParams`; testing through the
 * hook needs a router context + DOM. The parse/serialize helpers
 * are pure, so we test the round-trip + edge cases directly.
 * Same pattern as `pages/__tests__/Applications.test.tsx` —
 * pin the load-bearing logic without standing up the full page.
 *
 * Coverage:
 *   - `selected` param: round-trip for test + suite, null/empty/
 *     malformed reject paths
 *   - `group` param: every valid value + default fallback
 *   - `sort` param: every valid value + default fallback
 */
import { describe, it, expect } from 'vitest'
import { parseStepParam, testsPageHref } from '../useTestsSelection'
import {
  DEFAULT_GROUP_BY,
  DEFAULT_SORT_BY,
  parseGroupBy,
  parseSelection,
  parseSortBy,
  parseStage,
  serializeSelection,
} from '../useTestsSelection'
import type { Selection } from '../types'

describe('parseSelection', () => {
  it('parses a test selection', () => {
    expect(parseSelection('test-abc123')).toEqual({ kind: 'test', id: 'abc123' })
  })

  it('parses a suite selection', () => {
    expect(parseSelection('suite-xyz789')).toEqual({ kind: 'suite', id: 'xyz789' })
  })

  it('returns null for an empty param', () => {
    expect(parseSelection(null)).toBeNull()
    expect(parseSelection('')).toBeNull()
  })

  it('returns null for a malformed value (no recognized prefix)', () => {
    // Belt-and-suspenders against a hand-edited URL.
    expect(parseSelection('garbage')).toBeNull()
    expect(parseSelection('xyz-abc')).toBeNull()
  })

  it('returns null when the kind prefix is present but the id is empty', () => {
    // `?selected=test-` is a parse-error edge case — without this
    // guard the page would try to render TestDetail for an empty id.
    expect(parseSelection('test-')).toBeNull()
    expect(parseSelection('suite-')).toBeNull()
  })

  it('preserves ObjectId-style hex ids verbatim', () => {
    const oid = '6695fddd739b270d0b42c24c'
    expect(parseSelection(`test-${oid}`)).toEqual({ kind: 'test', id: oid })
  })
})

describe('serializeSelection', () => {
  it('serializes a test selection', () => {
    expect(serializeSelection({ kind: 'test', id: 'abc' })).toBe('test-abc')
  })

  it('serializes a suite selection', () => {
    expect(serializeSelection({ kind: 'suite', id: 'xyz' })).toBe('suite-xyz')
  })

  it('returns null for a null selection', () => {
    expect(serializeSelection(null)).toBeNull()
  })

  it('round-trips test selection', () => {
    const sel: Selection = { kind: 'test', id: 'aaa-bbb-ccc' }
    expect(parseSelection(serializeSelection(sel))).toEqual(sel)
  })

  it('round-trips suite selection', () => {
    const sel: Selection = { kind: 'suite', id: 'suite-id-with-dashes' }
    expect(parseSelection(serializeSelection(sel))).toEqual(sel)
  })
})

describe('parseGroupBy', () => {
  it('accepts the four valid values', () => {
    expect(parseGroupBy('suite')).toBe('suite')
    expect(parseGroupBy('none')).toBe('none')
    expect(parseGroupBy('status')).toBe('status')
    expect(parseGroupBy('intent')).toBe('intent')
  })

  it('falls back to the default for null / empty / unknown values', () => {
    expect(parseGroupBy(null)).toBe(DEFAULT_GROUP_BY)
    expect(parseGroupBy('')).toBe(DEFAULT_GROUP_BY)
    expect(parseGroupBy('garbage')).toBe(DEFAULT_GROUP_BY)
    expect(parseGroupBy('SUITE')).toBe(DEFAULT_GROUP_BY) // case-sensitive on purpose
  })

  it('the default is "suite"', () => {
    expect(DEFAULT_GROUP_BY).toBe('suite')
  })
})

describe('parseSortBy', () => {
  it('accepts the four valid values', () => {
    expect(parseSortBy('priority')).toBe('priority')
    expect(parseSortBy('status')).toBe('status')
    expect(parseSortBy('name')).toBe('name')
    expect(parseSortBy('newest')).toBe('newest')
  })

  it('falls back to the default for null / empty / unknown values', () => {
    expect(parseSortBy(null)).toBe(DEFAULT_SORT_BY)
    expect(parseSortBy('')).toBe(DEFAULT_SORT_BY)
    expect(parseSortBy('priority-desc')).toBe(DEFAULT_SORT_BY)
  })

  it('the default is "priority"', () => {
    expect(DEFAULT_SORT_BY).toBe('priority')
  })
})

describe('parseStage', () => {
  it('parses the two known stages', () => {
    expect(parseStage('proposed')).toBe('proposed')
    expect(parseStage('active')).toBe('active')
  })

  it('defaults to "active" for null / empty / unknown values', () => {
    // The authored browser is the landing view; a stale bookmark from
    // a future stage name must not break the page.
    expect(parseStage(null)).toBe('active')
    expect(parseStage('')).toBe('active')
    expect(parseStage('garbage')).toBe('active')
    expect(parseStage('Proposed')).toBe('active') // case-sensitive on purpose
  })
})

describe('a link that opens a test at a step', () => {
  it('reads the step only as a whole number from 1', () => {
    expect(parseStepParam('3')).toBe(3)
    for (const bad of [null, '', '0', '-1', '1.5', '2a', ' 2']) expect(parseStepParam(bad)).toBeUndefined()
  })

  it('opens a written test on the Active tab, at its step, in its app and variant', () => {
    const href = testsPageHref({ kind: 'test', id: 'tc-1', step: 2, appId: 'app-1', variantId: 'v-1' })
    const params = new URL(href, 'http://x').searchParams
    expect(href.startsWith('/tests?')).toBe(true)
    expect(params.get('selected')).toBe('test-tc-1')
    expect(params.get('stage')).toBeNull()
    expect(params.get('step')).toBe('2')
    expect(params.get('appId')).toBe('app-1')
    expect(params.get('variantId')).toBe('v-1')
  })

  it("opens a proposed test on the Proposed tab, by the address its Suggestion chip uses", () => {
    const params = new URL(testsPageHref({ kind: 'proposed', id: 'cand-1' }), 'http://x').searchParams
    expect(params.get('stage')).toBe('proposed')
    expect(params.get('suggestion')).toBe('cand-1')
    expect(params.get('step')).toBeNull()
  })

  it('sends a variant only with its app', () => {
    const params = new URL(testsPageHref({ kind: 'test', id: 'tc-1', variantId: 'v-1' }), 'http://x').searchParams
    expect(params.get('variantId')).toBeNull()
  })
})
