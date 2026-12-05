/**
 * Pure-function unit tests for the flattenTestFilePaths migration —
 * the risky transform bits (import rewrite + its refusal guard, foldered
 * detection, flatten). No Mongo, no mocks. The full migration against real
 * Mongoose lives in `flattenTestFilePaths.integration.test.ts`.
 */
import { describe, it, expect } from 'vitest'

import { flattenImports, flattenFile, isFolderedNonFixture } from '../flattenTestFilePaths.js'

describe('flatten transform helpers', () => {
  it('detects foldered non-fixture files only', () => {
    expect(isFolderedNonFixture('tests/search/foo.spec.ts')).toBe(true)
    expect(isFolderedNonFixture('tests/foo.spec.ts')).toBe(false) // already flat
    expect(isFolderedNonFixture('tests/_fixtures/login.spec.ts')).toBe(false) // fixture
    expect(isFolderedNonFixture(undefined)).toBe(false)
    expect(isFolderedNonFixture('')).toBe(false)
  })

  it('flattens a foldered file to the root, keeping the basename', () => {
    expect(flattenFile('tests/search/foo.spec.ts')).toBe('tests/foo.spec.ts')
    expect(flattenFile('tests/health/subscriber-browse.spec.ts')).toBe('tests/subscriber-browse.spec.ts')
  })

  it("rewrites the single `from '../x'` form to `from './x'`", () => {
    const src = "import { test } from '@playwright/test'\nimport { totp } from '../totp'\n"
    const { code, safe } = flattenImports(src)
    expect(safe).toBe(true)
    expect(code).toContain("from './totp'")
    expect(code).not.toContain("from '../")
  })

  it('rewrites double-quoted and multiple parent imports', () => {
    const src = 'import a from "../fixture-output"\nimport b from "../totp"\n'
    const { code, safe } = flattenImports(src)
    expect(safe).toBe(true)
    expect(code).toContain('from "./fixture-output"')
    expect(code).toContain('from "./totp"')
    expect(code).not.toContain('..')
  })

  it('leaves already-flat / no-relative imports untouched and safe', () => {
    const src = "import { test } from '@playwright/test'\nimport { x } from './helper'\n"
    const { code, safe } = flattenImports(src)
    expect(safe).toBe(true)
    expect(code).toBe(src)
  })

  it('REFUSES a deeper `../../` import (unsafe, untouched)', () => {
    const src = "import { x } from '../../root'\n"
    const { code, safe } = flattenImports(src)
    expect(safe).toBe(false)
    expect(code).toBe(src) // never half-migrated
  })

  it('REFUSES a non-`from` parent-relative import (side-effect / require / dynamic)', () => {
    for (const src of [
      "import '../setup'\n", // side-effect
      "const x = require('../totp')\n", // require
      "const m = await import('../helper')\n", // dynamic
    ]) {
      const { code, safe } = flattenImports(src)
      expect(safe).toBe(false)
      expect(code).toBe(src)
    }
  })
})
