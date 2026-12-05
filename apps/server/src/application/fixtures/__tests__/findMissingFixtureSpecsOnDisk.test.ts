/**
 * Preflight unit test for `findMissingFixtureSpecsOnDisk`. The
 * function is pure — it takes test cases + the
 * available-fixtures menu + a runDir and reports which dependencies
 * aren't materialized as spec files. Catches the bug class where the
 * orchestrator's `materializeFixtureSpecs` runs in the wrong order
 * (or doesn't run at all) for a regular test's fixture dependency.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

import { findMissingFixtureSpecsOnDisk } from '../service.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

let runDir: string

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'))
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const SUBSCRIBER_FIXTURE = {
  id: 'fixture-login-subscriber',
  file: 'tests/_fixtures/login-as-subscriber.spec.ts',
}
const ADMIN_FIXTURE = {
  id: 'fixture-login-admin',
  file: 'tests/_fixtures/login-as-admin.spec.ts',
}

function makeRegularTest(overrides: Partial<TestCaseRow> & { _id: string; name: string }): TestCaseRow {
  return {
    type: 'test',
    role: 'subscriber',
    dependencies: [],
    ...overrides,
  } as TestCaseRow
}

function writeSpecAt(relativePath: string) {
  const abs = path.resolve(runDir, relativePath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, '// fixture spec stub')
}

describe('findMissingFixtureSpecsOnDisk', () => {
  it('returns empty when every dependency is on disk', () => {
    writeSpecAt(SUBSCRIBER_FIXTURE.file)
    const tc = makeRegularTest({
      _id: 'tc-filter',
      name: 'Subscriber can filter Health articles',
      dependencies: [SUBSCRIBER_FIXTURE.id],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [SUBSCRIBER_FIXTURE])
    expect(missing).toEqual([])
  })

  it('reports a test case whose dep fixture spec is missing from disk', () => {
    // The regression scenario: subscriber fixture is in the menu
    // (so it was scripted), but its spec file isn't materialized to
    // this runDir — the failure mode that prompted this preflight.
    const tc = makeRegularTest({
      _id: 'tc-filter',
      name: 'Subscriber can filter Health articles',
      dependencies: [SUBSCRIBER_FIXTURE.id],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [SUBSCRIBER_FIXTURE])
    expect(missing).toHaveLength(1)
    expect(missing[0].testCaseId).toBe('tc-filter')
    expect(missing[0].testCaseName).toBe('Subscriber can filter Health articles')
    expect(missing[0].missingDeps).toEqual([
      expect.objectContaining({
        fixtureId: SUBSCRIBER_FIXTURE.id,
        file: SUBSCRIBER_FIXTURE.file,
        expectedPath: path.resolve(runDir, SUBSCRIBER_FIXTURE.file),
      }),
    ])
  })

  it('reports a test case whose declared dep is not in availableFixtures (never scripted)', () => {
    // The dep id points at something that wasn't in the menu —
    // either the fixture was never scripted or it was filtered out
    // (e.g. missing role/file). Surface this as missing too; the
    // generator agent shouldn't be asked to seed against a fixture
    // that doesn't have a file.
    const tc = makeRegularTest({
      _id: 'tc-filter',
      name: 'Subscriber can filter Health articles',
      dependencies: ['fixture-not-in-menu'],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [SUBSCRIBER_FIXTURE])
    expect(missing).toHaveLength(1)
    expect(missing[0].missingDeps[0].fixtureId).toBe('fixture-not-in-menu')
    expect(missing[0].missingDeps[0].file).toBe('<unknown>')
  })

  // A dep that isn't in the scripted menu but IS on disk
  // (a fixture stuck at status='planned' whose passing spec was
  // materialized this run) must NOT block the dependent test. The
  // all-status file map lets the preflight fall back to the disk.
  it('does not report a not-in-menu dep whose spec is on disk (planned-but-materialized)', () => {
    writeSpecAt(ADMIN_FIXTURE.file)
    const tc = makeRegularTest({
      _id: 'tc-admin',
      name: 'Admin can search for a user',
      role: 'admin',
      dependencies: [ADMIN_FIXTURE.id],
    })
    // Menu is empty (fixture is 'planned', so not scripted) but the
    // all-status map resolves its file and the spec exists on disk.
    const allById = new Map([[ADMIN_FIXTURE.id, ADMIN_FIXTURE.file]])
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [], allById)
    expect(missing).toEqual([])
  })

  it('still reports a not-in-menu dep when the all-status map has it but the spec is NOT on disk', () => {
    const tc = makeRegularTest({
      _id: 'tc-admin',
      name: 'Admin can search for a user',
      role: 'admin',
      dependencies: [ADMIN_FIXTURE.id],
    })
    const allById = new Map([[ADMIN_FIXTURE.id, ADMIN_FIXTURE.file]])
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [], allById)
    expect(missing).toHaveLength(1)
    expect(missing[0].missingDeps[0].fixtureId).toBe(ADMIN_FIXTURE.id)
    expect(missing[0].missingDeps[0].file).toBe('<unknown>')
  })

  it('still rejects a not-in-menu dep whose fallback file escapes tests/_fixtures (path safety)', () => {
    // Even with a disk hit, a fallback path that escapes the fixtures
    // root is treated as missing — same path-safety invariant the menu
    // branch enforces.
    writeSpecAt('escape.spec.ts')
    const tc = makeRegularTest({
      _id: 'tc-evil',
      name: 'Test with traversal fallback path',
      dependencies: ['fixture-traversal'],
    })
    const allById = new Map([['fixture-traversal', 'tests/_fixtures/../../escape.spec.ts']])
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [], allById)
    expect(missing).toHaveLength(1)
    expect(missing[0].missingDeps[0].fixtureId).toBe('fixture-traversal')
  })

  it('reports a multi-dep test case with mixed missing / present deps as missing', () => {
    writeSpecAt(SUBSCRIBER_FIXTURE.file) // subscriber on disk, admin not
    const tc = makeRegularTest({
      _id: 'tc-cross-role',
      name: 'Admin posts; subscriber sees',
      dependencies: [SUBSCRIBER_FIXTURE.id, ADMIN_FIXTURE.id],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [SUBSCRIBER_FIXTURE, ADMIN_FIXTURE])
    expect(missing).toHaveLength(1)
    // Only the admin dep is missing — subscriber is on disk.
    expect(missing[0].missingDeps).toEqual([
      expect.objectContaining({ fixtureId: ADMIN_FIXTURE.id, file: ADMIN_FIXTURE.file }),
    ])
  })

  it('skips fixture-typed test cases entirely', () => {
    // Fixtures themselves don't have fixture dependencies; the
    // preflight only applies to regular tests. Defensive: even if a
    // fixture row somehow had `dependencies` set, we never check it.
    const fixtureTc = {
      _id: 'fixture-self',
      name: 'Login as Subscriber',
      type: 'fixture',
      role: 'subscriber',
      dependencies: ['fixture-not-in-menu'],
    } as TestCaseRow
    const missing = findMissingFixtureSpecsOnDisk(runDir, [fixtureTc], [])
    expect(missing).toEqual([])
  })

  it('returns empty when no test case has dependencies', () => {
    const tc = makeRegularTest({
      _id: 'tc-public',
      name: 'Public landing renders',
      dependencies: [],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [SUBSCRIBER_FIXTURE])
    expect(missing).toEqual([])
  })

  it('returns empty when availableFixtures is empty and no test case has deps', () => {
    const tc = makeRegularTest({
      _id: 'tc-public',
      name: 'Public landing renders',
      dependencies: [],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [])
    expect(missing).toEqual([])
  })

  // Path-safety symmetry with `materializeFixtureSpecs`.
  // A malformed `file` value that escapes `tests/_fixtures/` within runDir must be
  // treated as missing — otherwise the preflight could pass on a path that
  // happens to exist outside the worktree, only for the generator to fail when
  // its setup helper can't find the spec at the expected location.

  it('treats a fixture with an absolute file path as missing (escapes runDir)', () => {
    const evilFixture = {
      id: 'fixture-evil-abs',
      // Absolute path → `path.resolve(runDir, file)` returns the absolute
      // path unchanged, escaping runDir.
      file: path.resolve(os.tmpdir(), 'somewhere-else.spec.ts'),
    }
    // Make the absolute path actually exist on disk so we know the
    // existsSync alone would say "present" — only the path-safety check
    // can flag this as missing.
    fs.mkdirSync(path.dirname(evilFixture.file), { recursive: true })
    fs.writeFileSync(evilFixture.file, '// outside runDir')
    try {
      const tc = makeRegularTest({
        _id: 'tc-evil',
        name: 'Test with absolute fixture path',
        dependencies: [evilFixture.id],
      })
      const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [evilFixture])
      expect(missing).toHaveLength(1)
      expect(missing[0].missingDeps[0].fixtureId).toBe(evilFixture.id)
    } finally {
      try { fs.unlinkSync(evilFixture.file) } catch { /* best effort */ }
    }
  })

  it('treats a fixture with a `..` traversal in file as missing (escapes _fixtures)', () => {
    // `tests/_fixtures/../../escape.spec.ts` collapses to `<runDir>/escape.spec.ts`,
    // which is inside runDir but NOT under tests/_fixtures/. Still a violation:
    // fixtures must live strictly under the fixtures root.
    const traversalFixture = {
      id: 'fixture-traversal',
      file: 'tests/_fixtures/../../escape.spec.ts',
    }
    // Materialize the collapsed-target on disk so existsSync would say true.
    writeSpecAt('escape.spec.ts')
    const tc = makeRegularTest({
      _id: 'tc-traversal',
      name: 'Test with traversal fixture path',
      dependencies: [traversalFixture.id],
    })
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [traversalFixture])
    expect(missing).toHaveLength(1)
    expect(missing[0].missingDeps[0].fixtureId).toBe(traversalFixture.id)
  })

  it('accepts a needed prerequisite test, whose spec lives under tests/ with the other tests', () => {
    // A prerequisite test is a normal test (ADR 0041): "Terminate an employee"
    // needs "Make the employee active", whose spec is tests/<name>.spec.ts.
    writeSpecAt('tests/make-the-employee-active.spec.ts')
    const tc = makeRegularTest({ _id: 'tc-terminate', name: 'Terminate an employee', dependencies: ['tc-active'] })
    const allById = new Map([['tc-active', 'tests/make-the-employee-active.spec.ts']])
    expect(findMissingFixtureSpecsOnDisk(runDir, [tc], [], allById)).toEqual([])
  })

  it('reports a needed prerequisite test whose spec is not on disk', () => {
    const tc = makeRegularTest({ _id: 'tc-terminate', name: 'Terminate an employee', dependencies: ['tc-active'] })
    const allById = new Map([['tc-active', 'tests/make-the-employee-active.spec.ts']])
    const missing = findMissingFixtureSpecsOnDisk(runDir, [tc], [], allById)
    expect(missing[0]?.missingDeps.map(d => d.fixtureId)).toEqual(['tc-active'])
  })
})
