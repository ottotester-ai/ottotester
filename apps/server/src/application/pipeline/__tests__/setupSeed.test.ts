/**
 * The run folder's side of setting a test up before it is explored (ADR
 * 0041): the run group a test is set up under, the temporary seed and the
 * sweep that keeps one from ever running as a test, and reading which
 * specs a setup run failed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  setupGroupFor,
  setupSeedBackupPath,
  writeSetupSeed,
  removeSetupSeed,
  removeLeftoverSetupSeeds,
  failedSpecFilesInSetup,
  SETUP_SEED_MARKER,
} from '../runArtifacts.js'
import { buildRunGroups } from '@server/domain/testCases/stateFixtureGraph.js'
import { browserGroupProjectName, generatePlaywrightConfig } from '@server/infrastructure/playwright/configGenerator.js'

let runDir: string
beforeEach(() => { runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-seed-')) })
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

describe('setupGroupFor', () => {
  const groups = [
    { name: 'Provides employee:exists', files: ['tests/create.spec.ts'], dependsOn: [], stateId: 'employee:exists', requires: [], signIns: [], testCaseIds: ['c'] },
    { name: 'Requires employee:exists', files: ['tests/terminate.spec.ts', 'tests/rehire.spec.ts'], dependsOn: ['Provides employee:exists'], requires: ['employee:exists'], signIns: [], testCaseIds: ['t', 'r'] },
  ]

  it('is the group holding the test\'s file when that group requires a label', () => {
    expect(setupGroupFor(groups, 'tests/rehire.spec.ts')?.name).toBe('Requires employee:exists')
  })

  it('is nothing for a test with no Requires, or in no group', () => {
    expect(setupGroupFor(groups, 'tests/create.spec.ts')).toBeUndefined()
    expect(setupGroupFor(groups, 'tests/search.spec.ts')).toBeUndefined()
  })

  it('is a project of the config written from the same groups, for a test with its own copy and one sharing the chain', () => {
    // Terminate asks for its own copy; Update shares the chain (ADR 0041).
    const { groups: written } = buildRunGroups([
      { _id: 'c', name: 'Create an employee', file: 'tests/create.spec.ts', stateId: 'employee:exists', dependencies: [] },
      { _id: 't', name: 'Terminate an employee', file: 'tests/terminate.spec.ts', dependencies: ['c'], ownCopies: [{ stateId: 'employee:exists' }] },
      { _id: 'u', name: 'Update an employee', file: 'tests/update.spec.ts', dependencies: ['c'] },
    ])
    const config = generatePlaywrightConfig({ baseUrl: 'https://app.test', runGroups: written })
    const isProject = (name: string) => config.includes(`name: '${browserGroupProjectName('chromium', name)}'`)

    const terminate = setupGroupFor(written, 'tests/terminate.spec.ts')!
    expect(terminate).toMatchObject({ name: 'Requires employee:exists (copy for Terminate an employee)', copy: 't' })
    expect(isProject(terminate.name)).toBe(true)
    // The shared group no longer holds Terminate's file.
    expect(written.find(g => g.name === 'Requires employee:exists')!.files).toEqual(['tests/update.spec.ts'])
    const update = setupGroupFor(written, 'tests/update.spec.ts')!
    expect(update).toMatchObject({ name: 'Requires employee:exists', dependsOn: ['Provides employee:exists'] })
    expect(update.copy).toBeUndefined()
    expect(isProject(update.name)).toBe(true)
  })
})

describe('the setup seed', () => {
  it('runs signed out when the test has no role', () => {
    writeSetupSeed(runDir, 'tests/search.spec.ts', { testName: 'Search' })
    const seed = fs.readFileSync(path.join(runDir, 'tests/search.spec.ts'), 'utf8')
    expect(seed.startsWith(SETUP_SEED_MARKER)).toBe(true)
    expect(seed).not.toContain('storageState')
    expect(seed).toContain("await page.goto('/');")
  })

  it('leaves a file alone that something else wrote over the seed', () => {
    const seed = writeSetupSeed(runDir, 'tests/terminate.spec.ts', { testName: 'Terminate' })
    fs.writeFileSync(seed.filepath, '// the generated test\n')
    removeSetupSeed(seed)
    expect(fs.readFileSync(seed.filepath, 'utf8')).toBe('// the generated test\n')
    expect(fs.existsSync(setupSeedBackupPath(seed.filepath))).toBe(false)
  })

  it('is swept after a setup cut short, putting back the script it replaced and its backup gone', () => {
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(runDir, 'tests/terminate.spec.ts'), '// the earlier script\n')
    // The setup stops here: the seed and its backup are left on disk.
    writeSetupSeed(runDir, 'tests/terminate.spec.ts', { testName: 'Terminate' })

    expect(removeLeftoverSetupSeeds(runDir)).toEqual(['tests/terminate.spec.ts'])
    expect(fs.readFileSync(path.join(runDir, 'tests/terminate.spec.ts'), 'utf8')).toBe('// the earlier script\n')
    expect(fs.readdirSync(path.join(runDir, 'tests'))).toEqual(['terminate.spec.ts'])
  })

  it('is swept before the run step, and a real script is not', () => {
    writeSetupSeed(runDir, 'tests/people/terminate.spec.ts', { testName: 'Terminate' })
    fs.writeFileSync(path.join(runDir, 'tests/create.spec.ts'), "import { test } from '@playwright/test'\n")

    expect(removeLeftoverSetupSeeds(runDir)).toEqual(['tests/people/terminate.spec.ts'])
    expect(fs.existsSync(path.join(runDir, 'tests/people/terminate.spec.ts'))).toBe(false)
    expect(fs.existsSync(path.join(runDir, 'tests/create.spec.ts'))).toBe(true)
  })
})

describe('failedSpecFilesInSetup', () => {
  it('reads the failed list, in either slash style, and ignores a retry that passed', () => {
    const output = [
      'Running 4 tests using 1 worker',
      '  x  1 [id=a] [project=fixtures] › tests\\_fixtures\\sign-in.spec.ts:2:5 › Sign in (10ms)',
      '  ok 2 [id=a] [project=fixtures] › tests\\_fixtures\\sign-in.spec.ts:2:5 › Sign in (retry #1) (10ms)',
      '  x  3 [id=b] [project=Provides employee:exists] › tests/create.spec.ts:4:5 › Create (10ms)',
      '  1 failed',
      '    [id=b] [project=Provides employee:exists] › tests/create.spec.ts:4:5 › Create ',
      '  1 flaky',
      '    [id=a] [project=fixtures] › tests\\_fixtures\\sign-in.spec.ts:2:5 › Sign in ',
      '  1 did not run',
    ].join('\n')
    expect(failedSpecFilesInSetup(output)).toEqual(['tests/create.spec.ts'])
  })

  it('is empty when nothing names a test', () => {
    expect(failedSpecFilesInSetup('MCP tool timed out: generator_setup_page')).toEqual([])
  })
})

describe('setup seeds and their put-back, with links on the way', () => {
  let outside: string
  beforeEach(() => {
    outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-seed-outside-')), 'server-file.txt')
    fs.writeFileSync(outside, 'keep')
  })
  afterEach(() => fs.rmSync(path.dirname(outside), { recursive: true, force: true }))

  it('writes the seed and its backup in place of a link, never through it', () => {
    fs.mkdirSync(path.join(runDir, 'tests'))
    fs.symlinkSync(outside, path.join(runDir, 'tests/rehire.spec.ts'))
    fs.symlinkSync(outside, path.join(runDir, 'tests/rehire.spec.ts.before-setup'))
    const seed = writeSetupSeed(runDir, 'tests/rehire.spec.ts', { testName: 'Rehire' })
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep')
    expect(fs.lstatSync(seed.filepath).isSymbolicLink()).toBe(false)
  })

  it('writes and removes nothing through a folder on the way swapped for a link', () => {
    fs.mkdirSync(path.join(runDir, 'tests'))
    fs.writeFileSync(path.join(runDir, 'tests/rehire.spec.ts'), '// rehire')
    const seed = writeSetupSeed(runDir, 'tests/rehire.spec.ts', { testName: 'Rehire' })
    // The folder swapped for a link to one holding a seed and a backup.
    const elsewhere = path.dirname(outside)
    fs.copyFileSync(seed.filepath, path.join(elsewhere, 'rehire.spec.ts'))
    fs.writeFileSync(path.join(elsewhere, 'rehire.spec.ts.before-setup'), 'keep')
    fs.renameSync(path.join(runDir, 'tests'), path.join(runDir, 'tests-moved'))
    fs.symlinkSync(elsewhere, path.join(runDir, 'tests'))
    removeSetupSeed(seed)
    expect(fs.readdirSync(elsewhere).sort()).toEqual(['rehire.spec.ts', 'rehire.spec.ts.before-setup', 'server-file.txt'])
    expect(fs.readFileSync(path.join(elsewhere, 'rehire.spec.ts'), 'utf8').startsWith(SETUP_SEED_MARKER)).toBe(true)
  })

  it('treats a backup that is a link as missing in the sweep, and reads nothing through it', () => {
    fs.mkdirSync(path.join(runDir, 'tests'))
    const seed = writeSetupSeed(runDir, 'tests/rehire.spec.ts', { testName: 'Rehire' })
    fs.symlinkSync(outside, setupSeedBackupPath(seed.filepath))
    expect(removeLeftoverSetupSeeds(runDir)).toEqual(['tests/rehire.spec.ts'])
    // No backup was read, so the seed is removed and nothing put in its place.
    expect(fs.existsSync(seed.filepath)).toBe(false)
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep')
  })

  it('refuses a test whose file is where test code may write', () => {
    expect(() => writeSetupSeed(runDir, 'out/rehire.spec.ts', { testName: 'Rehire' })).toThrow(/Rehire/)
    expect(fs.existsSync(path.join(runDir, 'out'))).toBe(false)
  })
})
