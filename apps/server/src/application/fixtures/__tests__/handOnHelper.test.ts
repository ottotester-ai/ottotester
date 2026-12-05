/**
 * The hand-on helpers generated specs import from `tests/fixture-output.ts`
 * (ADR 0041), tested as emitted: `FIXTURE_OUTPUT_HELPER_SOURCE` is written
 * to a file and imported, as the `readData` helper's test does.
 *
 * What this pins: a second write adds its keys instead of replacing the
 * first; a heal check pass writes under its own name, so it never reads the
 * first pass's values; a test in its own copy of a chain writes under the
 * copy its project names; the errors are plain; and the server's reader
 * (`readHandedOnValues`) finds what the helper wrote, so the two halves of
 * the layout can't drift.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The test the helper runs in: none (outside a test) unless a case sets a
// project, as Playwright does for a run group.
const playwright = vi.hoisted(() => ({ project: null as null | { metadata: Record<string, unknown> } }))
vi.mock('@playwright/test', () => ({
  test: {
    info: () => {
      if (!playwright.project) throw new Error('test.info() can only be called while a test is running')
      return { project: playwright.project }
    },
  },
}))
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FIXTURE_OUTPUT_HELPER_SOURCE, readHandedOnValues, RUN_PASS_ENV } from '../runtime.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const generatedPath = path.join(here, '__generated_fixture_output_helper.ts')

/** A run id in the shape real runs use: a UUID. */
const RUN_ID = '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17'

let helper: {
  writeFixtureOutput(stateId: string, values: Record<string, unknown>): Promise<void>
}
let runDir: string
const startDir = process.cwd()
const saved: Record<string, string | undefined> = {}

beforeAll(async () => {
  fs.writeFileSync(generatedPath, FIXTURE_OUTPUT_HELPER_SOURCE, 'utf-8')
  helper = await import(pathToFileURL(generatedPath).href)
})
afterAll(() => {
  fs.rmSync(generatedPath, { force: true })
})
beforeEach(() => {
  for (const k of ['OTTOTESTER_RUN_ID', RUN_PASS_ENV]) saved[k] = process.env[k]
  process.env.OTTOTESTER_RUN_ID = RUN_ID
  delete process.env[RUN_PASS_ENV]
  // The helpers write under the folder the spec runs in, the run folder.
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hand-on-helper-'))
  process.chdir(runDir)
})
afterEach(() => {
  playwright.project = null
  process.chdir(startDir)
  fs.rmSync(runDir, { recursive: true, force: true })
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('writeFixtureOutput', () => {
  it('keeps the keys of every write, and the server reads what it wrote', async () => {
    await helper.writeFixtureOutput('employee:exists', { employeeId: 'E-7' })
    await helper.writeFixtureOutput('employee:exists', { employeeBadge: 'B-1' })

    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists')).toEqual({ employeeId: 'E-7', employeeBadge: 'B-1' })
  })

  it('keeps both writes made at once, and leaves no side file behind', async () => {
    await Promise.all([
      helper.writeFixtureOutput('employee:exists', { employeeId: 'E-7' }),
      helper.writeFixtureOutput('employee:exists', { employeeBadge: 'B-1' }),
    ])

    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists')).toEqual({ employeeId: 'E-7', employeeBadge: 'B-1' })
    const folder = path.join(runOutputDir(runDir), '.artifacts', 'state', RUN_ID, 'first', 'employee')
    expect(fs.readdirSync(folder)).toEqual(['exists.json'])
  })

  it('writes a heal check pass under its own name, apart from the first pass', async () => {
    await helper.writeFixtureOutput('employee:exists', { employeeId: 'E-7' })
    process.env[RUN_PASS_ENV] = 'heal-1'
    await helper.writeFixtureOutput('employee:exists', { employeeId: 'E-8' })

    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists')).toEqual({ employeeId: 'E-7' })
    expect(readHandedOnValues(runDir, RUN_ID, 'heal-1', 'employee:exists')).toEqual({ employeeId: 'E-8' })
    expect(readHandedOnValues(runDir, RUN_ID, 'heal-2', 'employee:exists')).toBeNull()
  })

  it('writes a test in its own copy of a chain under that copy, apart from the shared run', async () => {
    const copy = '7d4c2a10-0b6e-4f3a-8c21-5e9f1d3b7a64'
    await helper.writeFixtureOutput('employee:exists', { employeeId: 'E-shared' })
    playwright.project = { metadata: { copy, copyFor: 'Terminate an employee' } }
    await helper.writeFixtureOutput('employee:exists', { employeeId: 'E-copy' })
    playwright.project = { metadata: {} }
    await helper.writeFixtureOutput('employee:exists', { employeeBadge: 'B-1' })

    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists')).toEqual({ employeeId: 'E-shared', employeeBadge: 'B-1' })
    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists', copy)).toEqual({ employeeId: 'E-copy' })
    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists', 'another-copy')).toBeNull()
  })

  it('refuses a copy id that could point outside the run folder', async () => {
    playwright.project = { metadata: { copy: '../x' } }
    await expect(helper.writeFixtureOutput('employee:exists', { employeeId: 'E-7' })).rejects.toThrow(
      'This run has a run id, pass name or copy that values can not be handed on under.')
    expect(readHandedOnValues(runDir, RUN_ID, undefined, 'employee:exists', '../x')).toBeNull()
  })

  it('says in plain words what is wrong', async () => {
    await expect(helper.writeFixtureOutput('employee', { employeeId: 'E-7' })).rejects.toThrow(
      '"employee" is not a Provides label. Use the entity:state form, like employee:exists.')
    await expect(helper.writeFixtureOutput('employee:exists', 'E-7' as never)).rejects.toThrow(
      'writeFixtureOutput needs the values to hand on as an object, like { employeeId: "123" }.')
    delete process.env.OTTOTESTER_RUN_ID
    await expect(helper.writeFixtureOutput('employee:exists', { employeeId: 'E-7' })).rejects.toThrow(
      'Values can only be handed on inside an OttoTester run')
  })
})

describe('the helper file', () => {
  it('has no way to read values back: a script reads them through readData', () => {
    expect(Object.keys(helper)).toEqual(['writeFixtureOutput'])
  })
})

describe('readHandedOnValues', () => {
  it('reads nothing for a label or pass the helpers would never write', () => {
    expect(readHandedOnValues(runDir, RUN_ID, undefined, '../employee:exists')).toBeNull()
    expect(readHandedOnValues(runDir, RUN_ID, '../../x', 'employee:exists')).toBeNull()
  })
})
