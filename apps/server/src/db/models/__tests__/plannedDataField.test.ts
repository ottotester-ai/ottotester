/**
 * plannedDataField — the semantic data-field shape + key-validity
 * oracle.
 *
 * Two contracts pinned here:
 *
 *   1. **`isValidDataFieldKey` is the single naming oracle** — it
 *      accepts semantic identifier-safe keys and REJECTS the banned
 *      `field_N` placeholder shape, leading digits, dots/spaces, empty,
 *      and over-long keys. This is the oracle the provisioning hard-fail
 *      guard uses, so "what counts as nameable" is pinned in one place.
 *   2. **`plannedDataFieldSchema` rejects at the boundary** — the
 *      planner `done`-tool validates against this, so an unnameable key
 *      or a bad `source` never reaches persistence.
 */
import { describe, it, expect } from 'vitest'
import {
  isValidDataFieldKey,
  plannedDataFieldSchema,
  PLANNED_DATA_FIELD_SOURCES,
  identityCore,
  findSplitIdentityFields,
  mergeSplitIdentityFields,
  sanitizePlannedClasses,
  type IPlannedDataField,
} from '@server/db/models/plannedDataField.js'

describe('isValidDataFieldKey', () => {
  it('accepts semantic camelCase / snake_case identifier keys', () => {
    for (const key of [
      'organizationName',
      'confirmationNumber',
      'searchKeyword',
      'email',
      'search_keyword',
      'field', // bare word — only `field_<digits>` is banned, not `field`
      'a',
      'x'.repeat(64),
    ]) {
      expect(isValidDataFieldKey(key)).toBe(true)
    }
  })

  it('rejects the banned field_N placeholder shape', () => {
    for (const key of ['field_1', 'field_2', 'field_27', 'field_0']) {
      expect(isValidDataFieldKey(key)).toBe(false)
    }
  })

  it('rejects keys that are not identifier-safe or violate the lowercase-leading convention', () => {
    for (const key of [
      '',
      '1email', // leading digit
      'first name', // space
      'order.total', // dot (Mongo-unsafe)
      'price$', // symbol
      'x'.repeat(65), // too long
      'OrganizationName', // uppercase-leading — breaks the lowercase camelCase contract
      'Email', // uppercase-leading
    ]) {
      expect(isValidDataFieldKey(key)).toBe(false)
    }
  })
})

describe('plannedDataFieldSchema', () => {
  it('parses a well-formed field (value optional)', () => {
    expect(
      plannedDataFieldSchema.parse({ key: 'organizationName', value: 'Acme', source: 'fill' }),
    ).toEqual({ key: 'organizationName', value: 'Acme', source: 'fill' })
    expect(
      plannedDataFieldSchema.parse({ key: 'confirmationNumber', source: 'assertion' }),
    ).toEqual({ key: 'confirmationNumber', source: 'assertion' })
  })

  it('accepts freshPerRun and keeps it (the primary seam)', () => {
    // The schema is `.strict()`, so if freshPerRun weren't declared the
    // planner emitting it would HARD-FAIL the done tool. This pins that it
    // is a known, preserved key.
    expect(
      plannedDataFieldSchema.parse({ key: 'newUsername', value: 'testuser', source: 'fill', freshPerRun: true }),
    ).toEqual({ key: 'newUsername', value: 'testuser', source: 'fill', freshPerRun: true })
    // Still optional — absent parses clean.
    expect(plannedDataFieldSchema.parse({ key: 'plan', source: 'fill' })).toEqual({ key: 'plan', source: 'fill' })
  })

  it('rejects an unnameable key (field_N) at the boundary', () => {
    expect(() => plannedDataFieldSchema.parse({ key: 'field_1', source: 'fill' })).toThrow()
  })

  it('rejects an invalid source', () => {
    expect(() =>
      plannedDataFieldSchema.parse({ key: 'email', source: 'expected' }),
    ).toThrow()
  })

  it('rejects unknown fields (strict)', () => {
    expect(() =>
      plannedDataFieldSchema.parse({ key: 'email', source: 'fill', role: 'admin' }),
    ).toThrow()
  })

  it('exposes the three sources, handOn included', () => {
    expect([...PLANNED_DATA_FIELD_SOURCES]).toEqual(['fill', 'assertion', 'handOn'])
  })
})

// ── Split-identity detection + repair ──────────────────────────────

const f = (over: Partial<IPlannedDataField> & { key: string; source: IPlannedDataField['source'] }): IPlannedDataField => over

describe('identityCore', () => {
  it('strips search/create/verify role affixes so one identity reduces to one core', () => {
    expect(identityCore('searchUsername')).toBe('username')
    expect(identityCore('createdUsername')).toBe('username')
    expect(identityCore('username')).toBe('username')
    expect(identityCore('newOrderNumber')).toBe('ordernumber')
    expect(identityCore('created_record_title')).toBe('recordtitle')
  })

  it('keeps genuinely-distinct nouns distinct (no false collapse)', () => {
    expect(identityCore('firstName')).not.toBe(identityCore('lastName'))
    expect(identityCore('firstName')).toBe('firstname')
  })

  it('reduces an all-affix key to empty (callers treat empty as no-match)', () => {
    expect(identityCore('created')).toBe('')
    expect(identityCore('search')).toBe('')
  })
})

describe('findSplitIdentityFields', () => {
  it('flags a fill + assertion of the same identity + equal value (app-neutral)', () => {
    for (const [fillKey, assertionKey, value] of [
      ['searchUsername', 'createdUsername', 'testuser123'],
      ['searchOrderNumber', 'createdOrderNumber', 'ORD-42'],
      ['recordTitle', 'createdRecordTitle', 'Quarterly Report'],
    ] as const) {
      const pairs = findSplitIdentityFields([
        f({ key: fillKey, source: 'fill', value }),
        f({ key: assertionKey, source: 'assertion', value }),
      ])
      expect(pairs).toEqual([{ fillKey, assertionKey, value }])
    }
  })

  it('does NOT flag two distinct fields that merely share a literal value (false-positive guard)', () => {
    // firstName (fill) and lastName (assertion) both "Test" — same value,
    // different identity cores → must NOT be treated as one identity.
    expect(findSplitIdentityFields([
      f({ key: 'firstName', source: 'fill', value: 'Test' }),
      f({ key: 'lastName', source: 'assertion', value: 'Test' }),
    ])).toEqual([])
  })

  it('does NOT flag when values differ, or when both are fills, or value is empty', () => {
    expect(findSplitIdentityFields([
      f({ key: 'searchUsername', source: 'fill', value: 'a' }),
      f({ key: 'createdUsername', source: 'assertion', value: 'b' }),
    ])).toEqual([]) // different values — the merge stays high-precision
    expect(findSplitIdentityFields([
      f({ key: 'searchUsername', source: 'fill', value: 'x' }),
      f({ key: 'createdUsername', source: 'fill', value: 'x' }),
    ])).toEqual([]) // both fills — no fill/assertion split
    expect(findSplitIdentityFields([
      f({ key: 'searchUsername', source: 'fill' }),
      f({ key: 'createdUsername', source: 'assertion' }),
    ])).toEqual([]) // no value to match on
  })
})

describe('mergeSplitIdentityFields', () => {
  it('drops the redundant assertion field, keeping the fill (with its freshPerRun)', () => {
    const merged = mergeSplitIdentityFields([
      f({ key: 'searchUsername', source: 'fill', value: 'testuser123', freshPerRun: true }),
      f({ key: 'userRole', source: 'fill', value: 'Admin' }),
      f({ key: 'createdUsername', source: 'assertion', value: 'testuser123' }),
    ])
    expect(merged).toEqual([
      { key: 'searchUsername', source: 'fill', value: 'testuser123', freshPerRun: true },
      { key: 'userRole', source: 'fill', value: 'Admin' },
    ])
  })

  it('drops ONLY the flagged assertion, never a non-assertion sharing its key (Copilot review)', () => {
    // Keys aren't guaranteed unique at the shred seam — a `fill` reusing
    // the flagged assertion key must survive.
    const merged = mergeSplitIdentityFields([
      f({ key: 'searchUsername', source: 'fill', value: 'testuser123' }),
      f({ key: 'createdUsername', source: 'fill', value: 'shouldSurvive' }),
      f({ key: 'createdUsername', source: 'assertion', value: 'testuser123' }),
    ])
    expect(merged).toEqual([
      { key: 'searchUsername', source: 'fill', value: 'testuser123' },
      { key: 'createdUsername', source: 'fill', value: 'shouldSurvive' },
    ])
  })

  it('is a no-op (returns the same reference) when there is no split', () => {
    const fields = [f({ key: 'searchUsername', source: 'fill', value: 'x' })]
    expect(mergeSplitIdentityFields(fields)).toBe(fields)
  })

  it('leaves distinct-but-same-value fields untouched (false-positive guard end to end)', () => {
    const fields = [
      f({ key: 'firstName', source: 'fill', value: 'Test' }),
      f({ key: 'lastName', source: 'assertion', value: 'Test' }),
    ]
    expect(mergeSplitIdentityFields(fields)).toBe(fields)
  })
})

// ── Input classes ────────────────────────────────────────────────────────
describe('plannedDataFieldSchema — classes', () => {
  const validClass = { key: 'option:express', label: 'Shipping: express', value: 'express', origin: 'dom-constraint', confidence: 'high' }

  it('accepts a fill field carrying well-formed classes', () => {
    const r = plannedDataFieldSchema.safeParse({ key: 'shippingMethod', value: 'standard', source: 'fill', classes: [validClass] })
    expect(r.success).toBe(true)
  })

  it('rejects a class with a bad origin', () => {
    const r = plannedDataFieldSchema.safeParse({ key: 'f', source: 'fill', classes: [{ ...validClass, origin: 'made-up' }] })
    expect(r.success).toBe(false)
  })

  it('rejects a class missing a required field (confidence)', () => {
    const { confidence: _omit, ...noConfidence } = validClass
    const r = plannedDataFieldSchema.safeParse({ key: 'f', source: 'fill', classes: [noConfidence] })
    expect(r.success).toBe(false)
  })
})

describe('sanitizePlannedClasses', () => {
  const good = { key: 'min', label: 'Smallest', value: '1', origin: 'dom-constraint', confidence: 'high' }

  it('returns undefined for a non-array (preserving the "absent" signal)', () => {
    expect(sanitizePlannedClasses(undefined)).toBeUndefined()
    expect(sanitizePlannedClasses(null)).toBeUndefined()
    expect(sanitizePlannedClasses('nope')).toBeUndefined()
  })

  it('returns undefined when nothing survives (never an empty array)', () => {
    expect(sanitizePlannedClasses([])).toBeUndefined()
    expect(sanitizePlannedClasses([{ key: '', label: 'x', value: 'v', origin: 'dom-constraint', confidence: 'high' }])).toBeUndefined()
    expect(sanitizePlannedClasses([{ ...good, origin: 'bogus' }])).toBeUndefined()
    expect(sanitizePlannedClasses([{ ...good, confidence: 'meh' }])).toBeUndefined()
  })

  it('keeps well-formed entries and drops malformed ones', () => {
    const out = sanitizePlannedClasses([
      good,
      { key: 'max', label: 'Largest', value: '999', origin: 'refdoc', confidence: 'low' },
      { key: 'bad', label: '', value: 'v', origin: 'dom-constraint', confidence: 'high' }, // empty label → dropped
      42, // not an object → dropped
    ])
    expect(out).toEqual([
      { key: 'min', label: 'Smallest', value: '1', origin: 'dom-constraint', confidence: 'high' },
      { key: 'max', label: 'Largest', value: '999', origin: 'refdoc', confidence: 'low' },
    ])
  })
})
