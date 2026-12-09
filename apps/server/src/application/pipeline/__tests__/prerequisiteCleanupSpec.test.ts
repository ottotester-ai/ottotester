/**
 * The copy of a script the cleanup step runs for a test other tests need:
 * every `test(...)` call replaced by one that takes over the records the
 * test noted, and everything else kept, its cleanup hook first of all.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { CLEANUP_COPY_MARKER, prerequisiteCleanupSpec, writePrerequisiteCleanupSpecs } from '../runArtifacts.js'

const script = `// Provenance header
import { test, expect } from '@playwright/test'
import { noteCreateAttempt, cleanUpAfterTest } from './cleanup'
import { readData } from './shared-set'

test.use({ storageState: '.auth/admin.json' })
const LIST = 'https://app.test/employees'

test.afterEach(async ({ page }) => {
  await cleanUpAfterTest({
    exists: async (name) => { await page.goto(LIST); return (await page.getByText(name).count()) > 0 },
    remove: async (name) => { await page.getByRole('button', { name: 'Delete ' + name }).click() },
  })
})

test('Create an employee', async ({ page }) => {
  const data = await readData('tc-1')
  noteCreateAttempt(data.name)
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved (1)')).toBeVisible()
})
`

describe('prerequisiteCleanupSpec', () => {
  it('replaces the test with one that takes over its records, and keeps the hook and everything around it', () => {
    const copy = prerequisiteCleanupSpec(script, 'Create an employee', 'tests/_cleanup-001-create-employee.spec.ts')!
    expect(copy.startsWith(CLEANUP_COPY_MARKER + '\n')).toBe(true)
    expect(copy).toContain("import { takeOverCleanup } from './cleanup'")
    expect(copy).toContain('test("Clean up after Create an employee", async () => {\n  takeOverCleanup("Create an employee")\n})')
    for (const kept of [
      "import { noteCreateAttempt, cleanUpAfterTest } from './cleanup'",
      "test.use({ storageState: '.auth/admin.json' })",
      "const LIST = 'https://app.test/employees'",
      "test.afterEach(async ({ page }) => {\n  await cleanUpAfterTest({",
      "remove: async (name) => { await page.getByRole('button', { name: 'Delete ' + name }).click() },",
    ]) expect(copy).toContain(kept)
    // None of the test's own steps.
    expect(copy).not.toContain('noteCreateAttempt(data.name)')
    expect(copy).not.toContain("getByRole('button', { name: 'Save' })")
    expect(copy).not.toContain("'Create an employee', async ({ page })")
  })

  it('keeps one test for a file of several, inside the describe they sat in', () => {
    const bundle = `import { test } from '@playwright/test'
test.describe('Employees', () => {
  test.afterEach(async () => { await cleanUpAfterTest(HOW) })
  test('Create an employee', async () => { /* ) not a bracket */ })
  test('Make the employee active', async () => {})
})
`
    const copy = prerequisiteCleanupSpec(bundle, 'Create an employee', 'tests/_cleanup-001-employees.spec.ts')!
    expect(copy.match(/\btest\(/g)).toHaveLength(1)
    expect(copy).toContain("test.describe('Employees', () => {\n  test.afterEach(async () => { await cleanUpAfterTest(HOW) })\n  test(\"Clean up after Create an employee\"")
    expect(copy).not.toContain('Make the employee active')
  })

  it('drops every hook but the cleanup one, so nothing else the script does runs', () => {
    const withHooks = script
      .replace("test.afterEach(async ({ page }) => {", `test.beforeAll(async () => { makeSeedEmployee() })
test.beforeEach(async ({ page }) => { await page.goto(START) })
test.afterEach(async ({ page }) => { await page.screenshot() })
test.afterAll(async () => { closeTheBooks() })
test.afterEach(async ({ page }) => {`)
    const copy = prerequisiteCleanupSpec(withHooks, 'Create an employee', 'tests/_cleanup-001-create-employee.spec.ts')!
    for (const gone of ['makeSeedEmployee()', 'page.goto(START)', 'page.screenshot()', 'closeTheBooks()']) expect(copy).not.toContain(gone)
    expect(copy).toContain("test.afterEach(async ({ page }) => {\n  await cleanUpAfterTest({")
    expect(copy).toContain('takeOverCleanup("Create an employee")')
  })

  it('imports the helper from where the copy sits, for a script in a folder under tests/', () => {
    const nested = script.replace("from './cleanup'", "from '../cleanup'")
    const copy = prerequisiteCleanupSpec(nested, 'Create an employee', 'tests/admin/_cleanup-001-create-employee.spec.ts')!
    expect(copy).toContain("import { takeOverCleanup } from '../cleanup'")
    expect(copy).toContain("import { noteCreateAttempt, cleanUpAfterTest } from '../cleanup'")
  })

  it('writes nothing for a script with no test in it', () => {
    expect(prerequisiteCleanupSpec("import { test } from '@playwright/test'\n// test('commented out', () => {})\n", 'X', 'tests/_cleanup-001-x.spec.ts')).toBeUndefined()
  })
})

describe('writePrerequisiteCleanupSpecs, with links in the run folder', () => {
  let root: string
  let runDir: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-copy-'))
    runDir = path.join(root, 'run')
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    // The script's sign-in from this run, which a copy needs.
    fs.mkdirSync(path.join(runDir, '.auth'))
    fs.writeFileSync(path.join(runDir, '.auth/admin.json'), '{}')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('writes the copy beside its script', () => {
    fs.writeFileSync(path.join(runDir, 'tests/create.spec.ts'), script)
    expect(writePrerequisiteCleanupSpecs(runDir, [{ name: 'Create an employee', file: 'tests/create.spec.ts' }] as never, () => undefined))
      .toEqual(['tests/_cleanup-001-create.spec.ts'])
    expect(fs.readFileSync(path.join(runDir, 'tests/_cleanup-001-create.spec.ts'), 'utf8').startsWith(CLEANUP_COPY_MARKER)).toBe(true)
  })

  it('reads and writes nothing through a folder on the way that is a link', () => {
    const elsewhere = path.join(root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    fs.writeFileSync(path.join(elsewhere, 'create.spec.ts'), script)
    fs.symlinkSync(elsewhere, path.join(runDir, 'tests/admin'))
    const logged: string[] = []
    expect(writePrerequisiteCleanupSpecs(runDir, [{ name: 'Create an employee', file: 'tests/admin/create.spec.ts' }] as never, (level, m) => logged.push(`${level} ${m}`))).toEqual([])
    expect(fs.readdirSync(elsewhere)).toEqual(['create.spec.ts'])
    expect(logged).toEqual(["warn run · error · test: Create an employee · couldn't remove what it made: its script isn't in this run's folder · if it's still in the app, delete it by hand"])
  })
})
