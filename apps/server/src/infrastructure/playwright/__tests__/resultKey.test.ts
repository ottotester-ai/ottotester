/**
 * A result's key in a run: its run-relative file and its title, and the
 * lookup that finds a result's script by that key.
 */
import { describe, expect, it } from 'vitest'
import * as path from 'node:path'
import { resultKeyOf, runRelativeFile, scriptIdForResult, titleOfResultKey } from '../resultKey.js'

describe('runRelativeFile', () => {
  const runDir = path.resolve('/runs/r1')

  it('gives the same file, with forward slashes, from a full path or one already relative', () => {
    expect(runRelativeFile(runDir, path.join(runDir, 'tests', 'a', 'b.spec.ts'))).toBe('tests/a/b.spec.ts')
    expect(runRelativeFile(runDir, 'tests/a/b.spec.ts')).toBe('tests/a/b.spec.ts')
    expect(runRelativeFile(runDir, 'tests\\a\\b.spec.ts')).toBe('tests/a/b.spec.ts')
  })
})

describe('resultKeyOf', () => {
  it('keeps two files with one title apart, and gives the title back', () => {
    expect(resultKeyOf('tests/a.spec.ts', 'Search')).not.toBe(resultKeyOf('tests/b.spec.ts', 'Search'))
    expect(titleOfResultKey(resultKeyOf('tests/a.spec.ts', 'Search: by name'))).toBe('Search: by name')
  })
})

describe('scriptIdForResult', () => {
  const byKey = new Map([
    [resultKeyOf('tests/search.spec.ts', 'Search'), 'sc-search'],
  ])

  it('finds a test by its file and title', () => {
    expect(scriptIdForResult(byKey, 'tests/search.spec.ts', 'Search')).toBe('sc-search')
    expect(scriptIdForResult(byKey, 'tests/other.spec.ts', 'Search')).toBeUndefined()
  })

  it('reads a manifest as a plain object the same way, and never a name the object has by default', () => {
    const manifest = Object.fromEntries(byKey)
    expect(scriptIdForResult(manifest, 'tests/search.spec.ts', 'Search')).toBe('sc-search')
    expect(scriptIdForResult(manifest, 'constructor', 'x')).toBeUndefined()
  })
})
