/**
 * The cleanup step's config, and the run's own config leaving its files
 * out. The step runs once a pass's tests are done, for the tests other
 * tests need: only the cleanup copies, on the pass's own settings, with no
 * sign-in and none of the reporters the run reads. A real Playwright run
 * of it is in `prerequisiteCleanup.realRun.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { CLEANUP_COPY_PREFIX, cleanupConfigSource, generatePlaywrightConfig } from '../configGenerator.js'
import { RUN_OUTPUT_FOLDER } from '../runFolderNames.js'

/** The cleanup-copy pattern as the configs write it, rebuilt as a RegExp. */
const COPY = new RegExp(`[\\\\/]${CLEANUP_COPY_PREFIX}[^\\\\/]*\\.spec\\.ts$`)

describe('the cleanup step\'s config', () => {
  // A leave request in a folder, then the employee it was made for at the root.
  const copies = ['tests/hr/_cleanup-001-create-leave.spec.ts', 'tests/_cleanup-002-create-employee.spec.ts']
  const config = cleanupConfigSource('playwright.config.ts', 'Chromium', copies)

  it('builds on the pass\'s own config and its main project\'s browser settings', () => {
    expect(config).toContain("import base from './playwright.config';")
    expect(config).toContain("const main = (base.projects ?? []).find((p) => p.name === 'Chromium');")
    expect(config).toContain('...base,')
    expect(config).toContain('use: { ...(main?.use ?? {}) },')
  })

  it('runs each copy in its own project, each waiting for the one before, on one worker, with no sign-in project', () => {
    expect(config).toContain("name: 'Cleanup 1',\n      testMatch: [/(?:^|[\\\\/])tests[\\\\/]hr[\\\\/]_cleanup-001-create-leave\\.spec\\.ts$/],")
    expect(config).toContain("name: 'Cleanup 2',\n      testMatch: [/(?:^|[\\\\/])tests[\\\\/]_cleanup-002-create-employee\\.spec\\.ts$/],")
    expect(config).toContain("dependencies: ['Cleanup 1'],")
    expect(config.match(/name: '/g)).toHaveLength(2)
    expect(config.match(/dependencies:/g)).toHaveLength(1)
    expect(config).toContain('workers: 1,')
    expect(config).not.toContain('fixtures')
  })

  it('matches each copy exactly, with either path separator, and no other file', () => {
    const match = (file: string) => {
      const literal = cleanupConfigSource('playwright.config.ts', 'Chromium', [file]).match(/testMatch: \[\/(.*)\/\],/)![1]!
      return new RegExp(literal)
    }
    const leave = match('tests/hr/_cleanup-001-create-leave.spec.ts')
    expect(leave.test('/run/tests/hr/_cleanup-001-create-leave.spec.ts')).toBe(true)
    expect(leave.test('C:\\run\\tests\\hr\\_cleanup-001-create-leave.spec.ts')).toBe(true)
    expect(leave.test('/run/tests/hr/_cleanup-001-create-leaveXspec.ts')).toBe(false)
    expect(leave.test('/run/tests/_cleanup-001-create-leave.spec.ts')).toBe(false)
  })

  it('refuses a copy path that isn\'t a plain file in the run folder', () => {
    expect(() => cleanupConfigSource('playwright.config.ts', 'Chromium', ['../x.spec.ts'])).toThrow()
    expect(() => cleanupConfigSource('playwright.config.ts', 'Chromium', ['tests/a*b.spec.ts'])).toThrow()
  })

  it('reads none of the run\'s reporters, and keeps its output apart from the pass\'s traces', () => {
    expect(config).toContain("reporter: [['list']],")
    expect(config).not.toMatch(/streaming-reporter|results-reporter|results\.json|html-report/)
    expect(config).toContain(`outputDir: '${RUN_OUTPUT_FOLDER}/cleanup-results/',`)
  })

  it('refuses a config file that isn\'t a plain file in the run folder', () => {
    expect(() => cleanupConfigSource('../x.ts', 'Chromium', copies)).toThrow()
    expect(() => cleanupConfigSource('playwright.config.js', 'Chromium', copies)).toThrow()
  })

  it('matches a copy in any folder, and no planned spec', () => {
    expect(COPY.test('tests/_cleanup-001-create-employee.spec.ts')).toBe(true)
    expect(COPY.test('tests\\admin\\_cleanup-002-x.spec.ts')).toBe(true)
    expect(COPY.test('tests/create-employee.spec.ts')).toBe(false)
    expect(COPY.test('tests/_cleanup-notes.ts')).toBe(false)
  })
})

describe('the run\'s own config', () => {
  it.each([
    ['with no sign-in steps', {}],
    ['with sign-in steps', { signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }] }],
    ['with chains', { signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }], runGroups: [{ name: 'Provides employee:exists', files: ['tests/c.spec.ts'], dependsOn: [] }] }],
  ])('leaves the cleanup copies out of its main project, %s', (_case, options) => {
    const config = generatePlaywrightConfig({ baseUrl: 'https://x.test', ...options })
    const main = config.slice(config.lastIndexOf("name: 'Chromium'"))
    expect(main).toContain("/[\\\\/]_cleanup-[^\\\\/]*\\.spec\\.ts$/")
  })
})
