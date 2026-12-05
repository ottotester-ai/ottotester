/**
 * Regeneration diff service — unit tests.
 *
 * Pure function; no mocks needed. Tests pin the severity / kind /
 * ordering contracts the renderer relies on.
 */
import { describe, it, expect } from 'vitest'
import { computeBindingDiff, hasBlockingEntries } from '../bindingDiff.js'
import type { ITestDataSetColumn } from '@server/db/models/TestDataSet.js'

const col = (name: string, sensitive = false): ITestDataSetColumn => ({
  name,
  type: 'string',
  sensitive,
  system: false,
})

describe('computeBindingDiff', () => {
  it('returns null when shapes match and every mapping points at a live column', () => {
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['firstName', 'lastName'],
      nextFieldNames: ['firstName', 'lastName'],
      fieldMappings: { firstName: 'firstName', lastName: 'lastName' },
      columns: [col('firstName'), col('lastName')],
    })
    expect(out).toBeNull()
  })

  it('emits a blocking entry when a mapped field now points at a missing column', () => {
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['firstName'],
      nextFieldNames: ['firstName'],
      fieldMappings: { firstName: 'GivenName' },
      columns: [col('firstName')], // GivenName was renamed/deleted
    })
    expect(out).not.toBeNull()
    expect(out!.entries).toHaveLength(1)
    expect(out!.entries[0]).toMatchObject({
      field: 'firstName',
      severity: 'blocking',
      previousColumn: 'GivenName',
    })
    expect(hasBlockingEntries(out)).toBe(true)
  })

  it('emits a warning when a new field appears unmapped', () => {
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['firstName'],
      nextFieldNames: ['firstName', 'email'],
      fieldMappings: { firstName: 'firstName' },
      columns: [col('firstName')],
    })
    expect(out).not.toBeNull()
    expect(out!.entries).toHaveLength(1)
    expect(out!.entries[0]).toMatchObject({
      field: 'email',
      severity: 'warning',
      kind: 'add',
      nextColumn: 'email',
    })
    expect(hasBlockingEntries(out)).toBe(false)
  })

  it('emits an informational entry when a previous mapping is now unreferenced', () => {
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['firstName', 'middleName'],
      nextFieldNames: ['firstName'],
      fieldMappings: { firstName: 'firstName', middleName: 'middleName' },
      columns: [col('firstName'), col('middleName')],
    })
    expect(out).not.toBeNull()
    expect(out!.entries).toHaveLength(1)
    expect(out!.entries[0]).toMatchObject({
      field: 'middleName',
      severity: 'informational',
      kind: 'remove',
      previousColumn: 'middleName',
    })
  })

  it('orders entries: blocking → warning → informational, then by kind, then by field', () => {
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['firstName', 'middleName'],
      // adds: email, zip; removes: middleName; blocking: firstName → missing GivenName
      nextFieldNames: ['firstName', 'email', 'zip'],
      fieldMappings: {
        firstName: 'GivenName',
        middleName: 'middleName',
      },
      columns: [col('middleName')], // no GivenName, no email, no zip column
    })
    expect(out).not.toBeNull()
    const severities = out!.entries.map((e) => e.severity)
    // Severity ordering — blocking first, then warning, then informational.
    expect(severities).toEqual([
      'blocking',
      'warning',
      'warning',
      'informational',
    ])
    // Within warning (kind=add), alphabetical by field.
    const warnings = out!.entries.filter((e) => e.severity === 'warning')
    expect(warnings.map((e) => e.field)).toEqual(['email', 'zip'])
  })

  it('does not double-emit a blocking entry on the warning side when the field is newly added AND unmapped', () => {
    // A NEW field that isn't mapped IS a warning (not blocking) — the
    // mapping doesn't exist to point at a missing column. Only mapped
    // fields can be blocking.
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: [],
      nextFieldNames: ['email'],
      fieldMappings: {},
      columns: [],
    })
    expect(out).not.toBeNull()
    expect(out!.entries).toHaveLength(1)
    expect(out!.entries[0].severity).toBe('warning')
  })

  it('skips informational entry for unmapped previous fields (no mapping → no cleanup needed)', () => {
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['firstName', 'unmapped'],
      nextFieldNames: ['firstName'],
      fieldMappings: { firstName: 'firstName' }, // 'unmapped' was never mapped
      columns: [col('firstName')],
    })
    expect(out).toBeNull()
  })

  it('stamps a computedAt timestamp and snapshots the field names', () => {
    const before = Date.now()
    const out = computeBindingDiff({
      scriptId: 'script-1',
      previousFieldNames: ['b', 'a'],
      nextFieldNames: ['a', 'c'],
      fieldMappings: { a: 'a', b: 'b' },
      columns: [col('a'), col('b')],
    })
    const after = Date.now()
    expect(out).not.toBeNull()
    expect(out!.computedAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(out!.computedAt.getTime()).toBeLessThanOrEqual(after)
    // Sorted snapshots so the persisted shape is stable across re-runs
    expect(out!.previousFieldNames).toEqual(['a', 'b'])
    expect(out!.nextFieldNames).toEqual(['a', 'c'])
  })
})

describe('hasBlockingEntries', () => {
  it('returns false for null', () => {
    expect(hasBlockingEntries(null)).toBe(false)
  })

  it('returns false when no entry has blocking severity', () => {
    expect(
      hasBlockingEntries({
        scriptId: 's1',
        computedAt: new Date(),
        previousFieldNames: [],
        nextFieldNames: [],
        entries: [
          {
            field: 'x',
            kind: 'add',
            severity: 'warning',
            message: '',
          },
        ],
      }),
    ).toBe(false)
  })

  it('returns true when any entry is blocking', () => {
    expect(
      hasBlockingEntries({
        scriptId: 's1',
        computedAt: new Date(),
        previousFieldNames: [],
        nextFieldNames: [],
        entries: [
          {
            field: 'x',
            kind: 'rename',
            severity: 'blocking',
            message: '',
          },
        ],
      }),
    ).toBe(true)
  })
})
