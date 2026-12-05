/**
 * Tests for the testIgnore pattern in the generated Playwright config.
 *
 * Background: spec files are written to two paths during a run —
 *   - tests/<name>.spec.ts (runtime-emitted by scriptWriter.ts)
 *   - tests/_cases/<variantId>/<name>.spec.ts (canonical TestScript
 *     serialization by appRepo.ts, intended for storage only)
 *
 * Without _cases/ in testIgnore, Playwright runs both files and
 * double-reports each test. The configGenerator's project config
 * MUST exclude _cases/ from the runnable test set.
 */
import { describe, it, expect } from 'vitest'
import { generatePlaywrightConfig } from '@server/infrastructure/playwright/configGenerator.js'

const signIns = [{ name: 'Sign in as Grantee', file: 'tests/_fixtures/login-as-grantee.spec.ts', dependsOn: [] }]

/**
 * One project's matcher: whether it runs a path. Read from the emitted
 * config and evaluated against real paths, so these describe behavior
 * rather than wording. Rebuilds each RegExp from its source and flags
 * rather than evaluating the literal.
 */
function runs(cfg: string, project: string): (p: string) => boolean {
  const at = cfg.indexOf(`name: '${project}'`)
  expect(at, project).toBeGreaterThan(-1)
  const block = cfg.slice(at, cfg.indexOf('\n    },', at))
  const patterns = (key: 'testMatch' | 'testIgnore'): RegExp[] | null => {
    const value = block.match(new RegExp(`${key}:\\s*(\\[[^\\n]*\\])[,\\s]`))?.[1]
    if (!value) return null
    return (value.match(/\/[^\n]*?\/[dgimsuvy]*(?=, |\]$|$)/g) ?? []).map(literal => {
      const lastSlash = literal.lastIndexOf('/')
      return new RegExp(literal.slice(1, lastSlash), literal.slice(lastSlash + 1))
    })
  }
  const match = patterns('testMatch')
  const ignore = patterns('testIgnore') ?? []
  // Playwright matches a file by its full path.
  return p => {
    const full = `/app/runs/r1/${p}`
    return (match === null || match.some(re => re.test(full))) && !ignore.some(re => re.test(full))
  }
}

describe('generatePlaywrightConfig — the saved mirrors never run', () => {
  const RUNTIME_SPEC = 'tests/_fixtures/login-as-grantee.spec.ts'
  // A setup step's saved copy still contains `/_fixtures/`, and its file
  // ends the same way: it once ran as a second sign-in.
  const CANONICAL_COPY = 'tests/_cases/a4f5bc64-1111-2222-3333-444455556666/_fixtures/login-as-grantee.spec.ts'
  const cfg = generatePlaywrightConfig({ baseUrl: 'https://example.com', signIns })

  it('a run with no sign-in runs its tests and no saved copy of one', () => {
    const main = runs(generatePlaywrightConfig({ baseUrl: 'https://example.com' }), 'Chromium')
    expect(main('tests/search.spec.ts')).toBe(true)
    expect(main('tests/_cases/v1/search.spec.ts')).toBe(false)
    expect(main(CANONICAL_COPY)).toBe(false)
  })

  it('exactly one project runs a sign-in step, and neither runs its saved copy', () => {
    const signIn = runs(cfg, 'Chromium · Sign in as Grantee')
    const main = runs(cfg, 'Chromium')
    expect([signIn(RUNTIME_SPEC), main(RUNTIME_SPEC)]).toEqual([true, false])
    expect(signIn(CANONICAL_COPY)).toBe(false)
    expect(main(CANONICAL_COPY)).toBe(false)
  })

  it('a sign-in step\'s project runs no other setup step, and no test', () => {
    const signIn = runs(cfg, 'Chromium · Sign in as Grantee')
    expect(signIn('tests/_fixtures/login-as-admin.spec.ts')).toBe(false)
    expect(signIn('tests/login-as-grantee.spec.ts')).toBe(false)
  })

  // A repository copy made while OttoTester ran imported tests may still
  // hold a team's files under `_shared`, until its next sync removes them.
  it('never runs a file left in the repository copy under tests/_shared', () => {
    const leftover = 'tests/_shared/a4f5bc64-1111-2222-3333-444455556666/team-tests/e2e/greet.spec.ts'
    expect(runs(cfg, 'Chromium')(leftover)).toBe(false)
    expect(runs(cfg, 'Chromium · Sign in as Grantee')(leftover)).toBe(false)
  })
})
