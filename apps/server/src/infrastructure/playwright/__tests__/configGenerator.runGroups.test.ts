/**
 * The config text for a run with chains (ADR 0041) and sign-in steps.
 * `chainOrder.realRun` and `signInOnlyWhenNeeded.realRun` prove Playwright
 * honors it; this pins what is written: one project per sign-in step and
 * per group, files matched by exact path, the grouped files left out of the
 * main project, and a main project that waits for nothing.
 */
import { describe, it, expect } from 'vitest'
import { BROWSER_TO_PROJECT_NAME, browserGroupProjectName, COPY_OF_PROJECT_METADATA_JS, copyOfProjectMetadata, generatePlaywrightConfig, isSignInProjectMetadata, specFileMatcherSource } from '../configGenerator.js'
import { STREAMING_REPORTER_CODE } from '../executor.js'

const signIns = [
  { name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] },
  { name: "Sign in as Bob's\nMember", file: 'tests/_fixtures/member.spec.ts', dependsOn: ['Sign in as Admin'] },
]
const groups = [
  { name: 'Provides employee:active', files: ['tests/make-active.spec.ts'], dependsOn: ['Sign in as Admin'] },
  { name: 'Requires employee:active', files: ['tests/terminate.spec.ts'], dependsOn: ['Provides employee:active'] },
  { name: 'Provides leave:pending', files: ['tests/_fixtures/leave-pending.spec.ts'], dependsOn: [] },
]

describe('generatePlaywrightConfig with run groups', () => {
  it('matches one spec file by its exact path, with either separator', () => {
    const re = eval(specFileMatcherSource('tests/sub/make-active.spec.ts')) as RegExp
    expect(re.test('/app/tmp/runs/r1/tests/sub/make-active.spec.ts')).toBe(true)
    expect(re.test('C:\\runs\\r1\\tests\\sub\\make-active.spec.ts')).toBe(true)
    expect(re.test('/app/tmp/runs/r1/tests/sub/make-active.spec.tsx')).toBe(false)
    expect(re.test('/app/tmp/runs/r1/tests/sub/xmake-active.spec.ts')).toBe(false)
  })

  /** One project's block in the config, by its name as written. */
  const blockOf = (config: string, name: string) => {
    const at = config.indexOf(`name: '${name}'`)
    expect(at, name).toBeGreaterThan(-1)
    return config.slice(at, config.indexOf('\n    },', at))
  }

  it('writes a project per group that depends on the projects it names, and nothing else', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', signIns, runGroups: groups })
    expect(config).toContain(`name: 'Chromium · Requires employee:active',
      testMatch: [${specFileMatcherSource('tests/terminate.spec.ts')}],
      testIgnore: [/[\\\\/]_(?:cases|shared)[\\\\/]/],
      dependencies: ['Chromium · Provides employee:active'],`)
    expect(blockOf(config, 'Chromium · Provides employee:active')).toContain(`dependencies: ['Chromium · Sign in as Admin'],`)
    expect(blockOf(config, 'Chromium · Provides leave:pending')).not.toContain('dependencies:')
  })

  it('writes a project per sign-in step, matched by its exact file and marked in its metadata', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', signIns, runGroups: groups })
    const admin = blockOf(config, 'Chromium · Sign in as Admin')
    expect(admin).toContain(`testMatch: [${specFileMatcherSource('tests/_fixtures/admin.spec.ts')}],`)
    expect(admin).toContain('metadata: { signIn: true },')
    expect(admin).not.toContain('dependencies:')
    // A role's quote is escaped, and its line break is a space.
    const member = blockOf(config, "Chromium · Sign in as Bob\\'s Member")
    expect(member).toContain(`dependencies: ['Chromium · Sign in as Admin'],`)
  })

  it('has the one reader say which projects are sign-in steps', () => {
    expect(isSignInProjectMetadata({ signIn: true })).toBe(true)
    expect(isSignInProjectMetadata({ copy: 'tc-1', copyFor: 'Sign in as Admin' })).toBe(false)
    expect(isSignInProjectMetadata(undefined)).toBe(false)
  })

  it('leaves the grouped files and every setup step out of the main project, which waits for nothing', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', signIns, runGroups: groups })
    const ignored = groups.flatMap(g => g.files).map(specFileMatcherSource).join(', ')
    const main = blockOf(config, 'Chromium')
    expect(main).toContain(`testIgnore: [/[\\\\/]_(?:fixtures|cases|shared)[\\\\/]/, /[\\\\/]_cleanup-[^\\\\/]*\\.spec\\.ts$/, ${ignored}],`)
    expect(main).not.toContain('dependencies:')
  })

  it('gives each sign-in step and each data setup group its own time limit and full video, screenshot and trace, and a test group neither', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', signIns, runGroups: groups, timeout: 20000, fixturesTimeout: 90000, video: 'off', trace: 'off', screenshot: 'off' })
    for (const name of ['Chromium · Sign in as Admin', "Chromium · Sign in as Bob\\'s Member", 'Chromium · Provides leave:pending']) {
      const block = blockOf(config, name)
      expect(block, name).toContain('timeout: 90000,')
      for (const kept of ["video: 'on'", "screenshot: 'on'", "trace: 'on'"]) expect(block, name).toContain(kept)
    }
    for (const name of ['Chromium · Provides employee:active', 'Chromium · Requires employee:active', 'Chromium']) {
      expect(blockOf(config, name), name).not.toMatch(/timeout:|video:|screenshot:|trace:/)
    }
  })

  it('keeps every sign-in step and data setup file out of the run when no project names it', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test' })
    expect(config.match(/name: '/g)).toHaveLength(1)
    expect(blockOf(config, 'Chromium')).toContain('_(?:fixtures|cases|shared)')
  })

  it('puts the run\'s browser in every group\'s and sign-in step\'s name, and in every dependency, and leaves the main project the browser alone', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', browser: 'webkit', signIns, runGroups: groups })
    expect(blockOf(config, 'WebKit · Requires employee:active')).toContain(`dependencies: ['WebKit · Provides employee:active'],`)
    expect(blockOf(config, 'WebKit · Provides employee:active')).toContain(`dependencies: ['WebKit · Sign in as Admin'],`)
    expect(blockOf(config, "WebKit · Sign in as Bob\\'s Member")).toContain('metadata: { signIn: true },')
    expect(blockOf(config, 'WebKit')).not.toContain('dependencies:')
    // Every project's name and every dependency names the browser.
    const names = [...config.matchAll(/name: '([^']*)'/g)].map(m => m[1])
    expect(names.filter(n => n !== 'WebKit').every(n => n.startsWith('WebKit · '))).toBe(true)
    const deps = [...config.matchAll(/dependencies: \[([^\]]*)\]/g)].flatMap(m => m[1]!.split(', '))
    expect(deps.length).toBeGreaterThan(0)
    expect(deps.every(d => d.startsWith("'WebKit · "))).toBe(true)
  })

  // A browser added to the map is named on its badges with no other change.
  it.each(Object.keys(BROWSER_TO_PROJECT_NAME) as Array<keyof typeof BROWSER_TO_PROJECT_NAME>)('names %s in a group\'s project name', (browser) => {
    const name = BROWSER_TO_PROJECT_NAME[browser]
    expect(name).toMatch(/\S/)
    expect(browserGroupProjectName(browser, 'Sign in as Applicant')).toBe(`${name} · Sign in as Applicant`)
  })

  it('leaves out a group with no files', () => {
    expect(generatePlaywrightConfig({ baseUrl: 'https://x.test', runGroups: [{ name: 'Empty', files: [], dependsOn: [] }] }))
      .toBe(generatePlaywrightConfig({ baseUrl: 'https://x.test' }))
  })
})

describe('the copy a project names, as the reporters a run loads read it', () => {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const runtime = new Function(`${COPY_OF_PROJECT_METADATA_JS}; return copyOfProjectMetadata`)() as (meta: unknown) => unknown

  it.each([
    [{ copy: 'tc-terminate', copyFor: 'Terminate an employee' }],
    [{ copy: 'tc-terminate' }],
    [{ copy: 'tc-terminate', copyFor: '' }],
    [{ copy: '' }],
    [{ copy: 5 }],
    [{}],
    [undefined],
  ])('agrees with the TS reader for %j', (meta) => {
    expect(runtime(meta)).toEqual(copyOfProjectMetadata(meta))
  })

  // The results reporter is the TS class bundled, so it uses `copyOfProjectMetadata` itself.
  it('is the one snippet the streaming reporter pastes', () => {
    expect(STREAMING_REPORTER_CODE).toContain(COPY_OF_PROJECT_METADATA_JS)
    expect(STREAMING_REPORTER_CODE.split('function copyOfProjectMetadata(').length).toBe(2)
  })
})

describe('generatePlaywrightConfig with an own copy of a chain', () => {
  const copy = { copy: 'tc-terminate', copyFor: "Terminate Bob's employee" }
  const withCopy = [
    ...groups,
    { name: "Provides employee:active (copy for Terminate Bob's employee)", files: ['tests/make-active.spec.ts'], dependsOn: [], ...copy },
  ]

  it('writes the copy as the project\'s metadata, quoted', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', runGroups: withCopy })
    expect(config).toContain(`name: 'Chromium · Provides employee:active (copy for Terminate Bob\\'s employee)',`)
    expect(config).toContain(`metadata: { copy: 'tc-terminate', copyFor: 'Terminate Bob\\'s employee' },`)
  })

  it('writes no metadata for a shared group, and leaves a file two groups run out of the main project once', () => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', runGroups: withCopy })
    expect(config.match(/metadata:/g)).toHaveLength(1)
    const ignored = groups.flatMap(g => g.files).map(specFileMatcherSource).join(', ')
    expect(config).toContain(`testIgnore: [/[\\\\/]_(?:fixtures|cases|shared)[\\\\/]/, /[\\\\/]_cleanup-[^\\\\/]*\\.spec\\.ts$/, ${ignored}],`)
  })
})
