import { describe, it, expect } from 'vitest'

import {
  parseSharedSetFileKey,
  assertSafeSha256Hex,
  sharedSetFileKey,
} from '../sharedSetFileKey.js'

const ORG = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const SET = 'e593b467-64de-4362-9627-fde53c662a8e'
const COL = 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f'
const SHA = 'a'.repeat(64)

describe('sharedSetFileKey', () => {
  it('produces the canonical orgId-led layout', () => {
    expect(sharedSetFileKey(ORG, SET, COL, SHA)).toBe(
      `sharedSets/${ORG}/${SET}/${COL}/${SHA}`,
    )
  })

  it('rejects a non-UUID-shaped orgId (path traversal defense)', () => {
    expect(() => sharedSetFileKey('../etc/passwd', SET, COL, SHA)).toThrow(
      /Invalid orgId/,
    )
  })

  it('rejects a non-UUID-shaped setId', () => {
    expect(() => sharedSetFileKey(ORG, 'bad set', COL, SHA)).toThrow(
      /Invalid setId/,
    )
  })

  it('rejects a non-UUID-shaped columnId', () => {
    expect(() => sharedSetFileKey(ORG, SET, 'bad..col', SHA)).toThrow(
      /Invalid columnId/,
    )
  })

  it('rejects a non-hex sha', () => {
    expect(() => sharedSetFileKey(ORG, SET, COL, 'ZZZZ')).toThrow(
      /Invalid sha256/,
    )
  })

  it('rejects an uppercase sha (lowercase hex is the contract)', () => {
    expect(() =>
      sharedSetFileKey(ORG, SET, COL, 'A'.repeat(64)),
    ).toThrow(/Invalid sha256/)
  })

  it('rejects a sha that is the wrong length', () => {
    expect(() => sharedSetFileKey(ORG, SET, COL, 'a'.repeat(63))).toThrow(
      /Invalid sha256/,
    )
    expect(() => sharedSetFileKey(ORG, SET, COL, 'a'.repeat(65))).toThrow(
      /Invalid sha256/,
    )
  })
})

describe('assertSafeSha256Hex', () => {
  it('accepts a valid lowercase hex digest', () => {
    expect(() => assertSafeSha256Hex(SHA)).not.toThrow()
  })

  it('throws on non-string input', () => {
    // @ts-expect-error — exercising the runtime guard
    expect(() => assertSafeSha256Hex(42)).toThrow()
  })

  it('throws on a sha with non-hex chars', () => {
    expect(() => assertSafeSha256Hex('g'.repeat(64))).toThrow()
  })
})

describe('parseSharedSetFileKey', () => {
  it('reads a stored file key back into its parts', () => {
    expect(parseSharedSetFileKey(sharedSetFileKey(ORG, SET, COL, SHA))).toEqual({
      orgId: ORG,
      setId: SET,
      columnId: COL,
      sha: SHA,
    })
  })

  it.each([
    ['a run file key', `runs/${ORG}/${SET}/${COL}/${SHA}`],
    ['too few parts', `sharedSets/${ORG}/${SET}/${SHA}`],
    ['a bad fingerprint', `sharedSets/${ORG}/${SET}/${COL}/not-a-sha`],
    ['a traversal', `sharedSets/${ORG}/../${COL}/${SHA}`],
  ])('returns null for %s', (_label, key) => {
    expect(parseSharedSetFileKey(key)).toBeNull()
  })
})
