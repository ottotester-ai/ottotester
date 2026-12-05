/**
 * The name a proposed test made from a team's existing test gets, so no two
 * proposed tests in an app share one.
 */
import { describe, it, expect } from 'vitest'
import { uniqueSourceTestName } from '../candidateTestRepository.js'

const taken = (...names: string[]) => new Set(names.map(n => n.trim().toLowerCase()))
const page = { file: 'e2e/docs/roadmap.spec.ts', title: 'shows the roadmap heading' }

describe('uniqueSourceTestName', () => {
  it('keeps a name no other proposed test has', () => {
    expect(uniqueSourceTestName('Page has the correct title', page, taken('Sorts by date'))).toBe('Page has the correct title')
  })

  it("adds the file's name in brackets when the name is taken, ignoring case", () => {
    expect(uniqueSourceTestName('Page has the correct title', page, taken('page has the CORRECT title ')))
      .toBe('Page has the correct title (roadmap.spec.ts)')
  })

  it("adds the block's title too when the file's name doesn't make it unique", () => {
    expect(uniqueSourceTestName('Page has the correct title', page, taken('Page has the correct title', 'Page has the correct title (roadmap.spec.ts)')))
      .toBe('Page has the correct title (roadmap.spec.ts, shows the roadmap heading)')
  })

  it("doesn't repeat a block title the name already is, and numbers the rest", () => {
    const same = { file: 'e2e/a.spec.ts', title: 'Signs in' }
    expect(uniqueSourceTestName('Signs in', same, taken('Signs in', 'Signs in (a.spec.ts)'))).toBe('Signs in (a.spec.ts) (2)')
    expect(uniqueSourceTestName('Signs in', same, taken('Signs in', 'Signs in (a.spec.ts)', 'Signs in (a.spec.ts) (2)'))).toBe('Signs in (a.spec.ts) (3)')
  })

  it('works for a file at the top of the suite, with no title', () => {
    expect(uniqueSourceTestName('Login works', { file: 'login.spec.ts' }, taken('Login works'))).toBe('Login works (login.spec.ts)')
  })
})
