/**
 * isFixtureTestFile — recognizes the `_fixtures/` directory segment
 * every setup step's spec is written under.
 */
import { describe, it, expect } from 'vitest'
import * as path from 'path'
import { isFixtureTestFile, isSetupTestFile, FIXTURE_PATH_REGEX } from '../fixtureFilter.js'
import { SEED_SPEC_FILE } from '@server/db/models/reservedSpecFile.js'

describe('isFixtureTestFile', () => {
  it('matches Linux-style paths under _fixtures/', () => {
    expect(isFixtureTestFile('/runs/r1/tests/_fixtures/login.spec.ts')).toBe(true)
    expect(isFixtureTestFile('/_fixtures/auth.spec.ts')).toBe(true)
  })

  it('matches Windows-style paths under _fixtures\\', () => {
    expect(isFixtureTestFile('C:\\runs\\r1\\tests\\_fixtures\\login.spec.ts')).toBe(true)
  })

  it('does not match non-fixture paths', () => {
    expect(isFixtureTestFile('/runs/r1/tests/checkout.spec.ts')).toBe(false)
    expect(isFixtureTestFile('C:\\runs\\r1\\tests\\cart.spec.ts')).toBe(false)
  })

  it('does not match a directory that merely contains "_fixtures" as a substring', () => {
    // Anchored to separators on both sides, so "foo_fixtures" and
    // "_fixturesbar" don't accidentally match.
    expect(isFixtureTestFile('/foo_fixtures/test.spec.ts')).toBe(false)
    expect(isFixtureTestFile('/runs/_fixturesextra/test.spec.ts')).toBe(false)
  })

  it('returns false for empty/undefined/null', () => {
    expect(isFixtureTestFile(undefined)).toBe(false)
    expect(isFixtureTestFile(null)).toBe(false)
    expect(isFixtureTestFile('')).toBe(false)
  })

  it('FIXTURE_PATH_REGEX is exported for direct Mongo $not usage', () => {
    expect(FIXTURE_PATH_REGEX.test('/runs/_fixtures/login.spec.ts')).toBe(true)
    expect(FIXTURE_PATH_REGEX.test('/runs/normal/test.spec.ts')).toBe(false)
  })
})

describe('isSetupTestFile', () => {
  // Built with `path`, so the cases hold with the host's own separator.
  const runDir = path.join(path.sep, 'app', 'runs', 'r1')
  const inRun = (...parts: string[]) => path.join(runDir, ...parts)

  it('counts sign-in helpers and the run’s own seed file as setup steps', () => {
    expect(isSetupTestFile(inRun('tests', '_fixtures', 'admin.spec.ts'), runDir)).toBe(true)
    // Where the run folder holds it, until the run step.
    expect(isSetupTestFile(inRun('tests', SEED_SPEC_FILE), runDir)).toBe(true)
  })

  it('leaves every other spec a test, whatever it is called', () => {
    expect(isSetupTestFile(inRun('tests', 'checkout.spec.ts'), runDir)).toBe(false)
    expect(isSetupTestFile(inRun('tests', 'seed.spec.ts'), runDir)).toBe(false)
    expect(isSetupTestFile(inRun('tests', 'seed-list-search.spec.ts'), runDir)).toBe(false)
    // A person's own nested folder named tests: only the run's seed counts.
    expect(isSetupTestFile(inRun('tests', 'admin', 'tests', SEED_SPEC_FILE), runDir)).toBe(false)
    expect(isSetupTestFile(inRun('tests', 'myseed.spec.ts'), runDir)).toBe(false)
    // Another run's seed file is not this run's.
    expect(isSetupTestFile(path.join(path.sep, 'app', 'runs', 'r2', 'tests', SEED_SPEC_FILE), runDir)).toBe(false)
  })

  it('counts a result with no file as a test', () => {
    expect(isSetupTestFile(undefined, runDir)).toBe(false)
    expect(isSetupTestFile(null, runDir)).toBe(false)
    expect(isSetupTestFile('', runDir)).toBe(false)
  })
})
