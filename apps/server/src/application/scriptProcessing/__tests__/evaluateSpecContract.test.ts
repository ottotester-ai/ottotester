/**
 * evaluateSpecContract — unit tests.
 *
 * The single source of truth for the generator's post-write contract
 * verdict: coverage first (`validateTestFileCoverage`), then the unified
 * data-contract (`findLegacyTestDataViolations`) and the rest, returning
 * every failure, each gate's on a prefixed line. Shared by the generator's in-loop
 * corrective retry and its post-loop persist decision, so the two can't
 * drift on what "a valid spec" means.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { checksIn, keptTestOfSaved, teamScriptChecks } from '@server/application/scriptProcessing/keptChecks.js'
import { countExpects, evaluateSpecContract, UNUSED_DATA_READ_REASON } from '@server/application/scriptProcessing/validation.js'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-contract-')) })
afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

function writeSpec(code: string): string {
  const p = path.join(dir, 'spec.spec.ts')
  fs.writeFileSync(p, code)
  return p
}

// Mirrors the run that motivated this verdict: planned field `searchKeyword`
// seeded with "laser".
const planned = [{ key: 'searchKeyword', value: 'laser' }]

const CLEAN = `
import { test, expect } from '@playwright/test'
test('search', async ({ page }) => {
  await page.goto('/')
  const data = await readData('tc-1')
  await page.getByLabel('Search').fill(data.searchKeyword)
  await expect(page.getByRole('list')).toBeVisible()
})
`

describe('evaluateSpecContract — code nothing waits for', () => {
  const script = (body: string) => `
import { test, expect } from '@playwright/test'
test('search', async ({ page }) => {
  await page.goto('/')
  ${body}
})
`

  it('refuses it in any script, each place once, with the other gates', () => {
    expect(evaluateSpecContract(writeSpec(script("await expect(page.getByRole('list')).toBeVisible()")))).toEqual({ ok: true })
    const check = "expect(page.getByRole('list')).toBeVisible()"
    expect(evaluateSpecContract(writeSpec(script(`${check}\n  ${check}\n  page.getByRole('button').click()`)), { plansCleanup: true })).toEqual({
      ok: false,
      summary: expect.any(String),
      error: [
        `await: starts ${check} and doesn't wait for it, so it can fail later or not at all: write await before it; starts page.getByRole('button').click() and doesn't wait for it, so it can fail later or not at all: write await before it`,
        'cleanup: plans a cleanup but never calls noteCreateAttempt(<the name it typed>) before its save; plans a cleanup but never calls cleanUpAfterTest(...) in test.afterEach',
      ].join('\n'),
    })
  })

  it("refuses the check of a team's own test written as its code was once kept", () => {
    const test = keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [{ kind: 'freeform', text: 'The list shows' }] }], sourceChecks: [{ words: 'The list shows', code: "expect(page.getByRole('list')).toBeVisible()", runs: 'always' }] })
    const kept = { test, runsSignedIn: () => false }
    const step = (body: string) => script(`await test.step('The list shows', async () => { ${body} })`)
    expect(evaluateSpecContract(writeSpec(step(test.checks[0]!.code!)), { kept })).toEqual({ ok: true })
    expect(evaluateSpecContract(writeSpec(step(test.checks[0]!.code!.replace('await ', ''))), { kept })).toEqual({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^await: starts expect\(page\.getByRole\('list'\)\)\.toBeVisible\(\)/), refusedFor: ['gate await'] })
  })
})

describe('evaluateSpecContract — a test that plans a cleanup', () => {
  const withCleanup = (body: string, hook = true) => `
import { test, expect } from '@playwright/test'
${hook ? "test.afterEach(async ({ page }) => {\n  await cleanUpAfterTest({ exists: async () => true, remove: async () => {} })\n})" : ''}
test('add', async ({ page }) => {
  await page.goto('/')
${body}
  await expect(page.getByRole('list')).toBeVisible()
})
`

  it('accepts a spec that notes the create and cleans up after the test', () => {
    expect(evaluateSpecContract(writeSpec(withCleanup("  noteCreateAttempt('Casey-1')")), { plansCleanup: true })).toEqual({ ok: true })
  })

  it('refuses one that never notes the create, which would read as nothing to clean up', () => {
    expect(evaluateSpecContract(writeSpec(withCleanup('')), { plansCleanup: true }))
      .toEqual({ ok: false, summary: expect.any(String), error: 'cleanup: plans a cleanup but never calls noteCreateAttempt(<the name it typed>) before its save' })
  })

  it('refuses one with no cleanup after the test', () => {
    expect(evaluateSpecContract(writeSpec(withCleanup("  noteCreateAttempt('Casey-1')", false)), { plansCleanup: true }))
      .toEqual({ ok: false, summary: expect.any(String), error: 'cleanup: plans a cleanup but never calls cleanUpAfterTest(...) in test.afterEach' })
  })

  it('refuses a note or a cleanup left only in a comment or a string', () => {
    expect(evaluateSpecContract(writeSpec(withCleanup("  // noteCreateAttempt('Casey-1')")), { plansCleanup: true }))
      .toEqual({ ok: false, summary: expect.any(String), error: 'cleanup: plans a cleanup but never calls noteCreateAttempt(<the name it typed>) before its save' })
    const commented = withCleanup("  noteCreateAttempt('Casey-1')").replace('  await cleanUpAfterTest(', '  // await cleanUpAfterTest(\n  await Promise.resolve(')
    expect(evaluateSpecContract(writeSpec(commented), { plansCleanup: true }))
      .toEqual({ ok: false, summary: expect.any(String), error: 'cleanup: plans a cleanup but never calls cleanUpAfterTest(...) in test.afterEach' })
  })

  it('refuses a cleanup hook that says a record was removed', () => {
    const marked = withCleanup("  noteCreateAttempt('Casey-1')").replace('  await cleanUpAfterTest(', "  noteRemoved('Casey-1')\n  await cleanUpAfterTest(")
    const verdict = evaluateSpecContract(writeSpec(marked), { plansCleanup: true })
    expect(verdict.ok).toBe(false)
    expect(verdict).toMatchObject({ error: expect.stringContaining('uses noteRemoved in its test.afterEach cleanup') })
  })

  it('asks nothing of a test that plans no cleanup', () => {
    expect(evaluateSpecContract(writeSpec(withCleanup('', false)))).toEqual({ ok: true })
  })
})

describe('evaluateSpecContract', () => {
  it('accepts a spec that honors coverage and the data-contract', () => {
    expect(evaluateSpecContract(writeSpec(CLEAN), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({ ok: true })
  })

  it('accepts a spec whose only check is a number comparison', () => {
    // `expectNumber` (tests/numbers.ts) is a check in its own right. Before
    // it counted, a test that only compares totals was thrown away here.
    const spec = `
import { test } from '@playwright/test'
test('or widens results', async ({ page }) => {
  await page.goto('/')
  const saved = savedNumbers()
  await page.getByRole('button', { name: 'Search' }).click()
  saved.save('AND total', await readNumber(page.getByText(/results/), 'shown'))
  await page.getByRole('button', { name: 'Search' }).click()
  await expectNumber(() => readNumber(page.getByText(/results/), 'shown'), 'greater_than', saved.get('AND total'))
})
`
    expect(evaluateSpecContract(writeSpec(spec))).toEqual({ ok: true })
  })

  it('accepts a spec whose only check is a sort check', () => {
    // `expectSorted` (tests/sorting.ts) is a check in its own right, as
    // `expectNumber` is.
    const spec = `
import { test } from '@playwright/test'
test('sorts by date', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Posted' }).click()
  await expectSorted(page.getByRole('row').locator('td:nth-child(2)'), { by: 'date', direction: 'descending' })
})
`
    expect(evaluateSpecContract(writeSpec(spec))).toEqual({ ok: true })
  })

  it('refuses a spec whose check only says yes or no, and says how to fix it', () => {
    const spec = `
import { test, expect } from '@playwright/test'
const isOrdered = (values: string[]) => values.every((v, i) => i === 0 || values[i - 1]! <= v)
test('sorts by date', async ({ page }) => {
  await page.goto('/')
  await expect.poll(async () => isOrdered(await page.getByRole('cell').allInnerTexts())).toBe(true)
})
`
    const out = evaluateSpecContract(writeSpec(spec))
    expect(out.ok).toBe(false)
    expect(JSON.stringify(out)).toContain('only says yes or no, so a failure prints \\"Expected: true, Received: false\\". Compare the values themselves, use expectSorted for an order')
  })

  it('still refuses a spec that only reads numbers and never compares them', () => {
    const spec = `
test('reads only', async ({ page }) => {
  await page.getByRole('button', { name: 'Search' }).click()
  savedNumbers().save('n', await readNumber(page.getByText(/results/), 'shown'))
})
`
    expect(evaluateSpecContract(writeSpec(spec))).toEqual({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^validation: /) })
  })

  it('returns a `validation:`-prefixed error for a coverage violation', () => {
    // An action but no assertion → coverage fails.
    const spec = `
      test('x', async ({ page }) => {
        const data = await readData('tc-1')
        await page.getByLabel('Search').fill(data.searchKeyword)
      })
    `
    // `toEqual` + asymmetric matcher narrows the discriminated union
    // without a non-null assertion, and pins the exact failure shape.
    expect(evaluateSpecContract(writeSpec(spec), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({
      ok: false,
      summary: expect.any(String),
      error: expect.stringMatching(/^validation: /),
    })
  })

  it('returns a `legacy-test-data:`-prefixed error when a planned value is hardcoded', () => {
    const spec = `
      test('x', async ({ page }) => {
        await page.goto('/')
        const data = await readData('tc-1')
        await page.getByLabel('Search').fill('laser')
        await expect(page.getByRole('list')).toBeVisible()
      })
    `
    expect(evaluateSpecContract(writeSpec(spec), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({
      ok: false,
      summary: expect.any(String),
      error: expect.stringMatching(/^legacy-test-data:.*searchKeyword/),
    })
  })

  it('reports the coverage failure first when both gates would fail', () => {
    // No assertion (coverage) AND a hardcoded planned value (contract) —
    // coverage is checked first, so its message wins.
    const spec = `
      test('x', async ({ page }) => {
        await page.getByLabel('Search').fill('laser')
      })
    `
    expect(evaluateSpecContract(writeSpec(spec), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({
      ok: false,
      summary: expect.any(String),
      error: expect.stringMatching(/^validation: /),
    })
  })

  it('fails when the spec file does not exist', () => {
    expect(evaluateSpecContract(path.join(dir, 'missing.spec.ts'), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({
      ok: false,
      summary: expect.any(String),
      error: expect.stringMatching(/^validation: file does not exist/),
    })
  })
})

// The write check the generator's retry and its save decision share: a
// read the script never uses, on a test with no data fields, is refused
// there, so it gets the retry and is never saved.
describe("evaluateSpecContract — a test made from a team's own", () => {
  const keptTest = (checks: Array<[string, string?]>, role?: string) => keptTestOfSaved({
    name: 'T', role,
    mcpSteps: [{ expect: checks.map(([text]) => ({ kind: 'freeform', text })) }],
    sourceChecks: checks.flatMap(([words, code]) => (code ? [{ words, code }] : [])),
  })
  const spec = (body: string, head = '') => `
import { test, expect } from '@playwright/test'
${head}
test('search', async ({ page }) => {
  await page.goto('/')
  const data = await readData('tc-1')
  await page.getByLabel('Search').fill(data.searchKeyword)
${body}
})
`
  const check = (title: string, body: string) => `  await test.step('${title}', async () => { ${body} })`
  const verdict = (code: string, test: ReturnType<typeof keptTest>, more: object = {}) =>
    evaluateSpecContract(writeSpec(code), { testCaseId: 'tc-1', plannedFields: planned, kept: { test, runsSignedIn: c => c.includes('storageState') }, ...more })

  // The team's own whole-page check is theirs to keep, so it is only
  // recorded. One the writer adds beside it is the writer's, and refused.
  it("saves the team's whole-page check as written, and refuses one the writer adds beside it", () => {
    const whole = "await expect(page.locator('body')).toBeVisible()"
    const t = keptTest([['The page shows', whole.replace('await ', '')]])
    expect(verdict(spec(check('The page shows', whole)), t)).toEqual({ ok: true })
    const added = verdict(spec(`${check('The page shows', whole)}\n  ${whole}`), t)
    expect(added.ok).toBe(false)
    expect(!added.ok && added.error).toMatch(/^script-check: line 9: `await expect\(page\.locator\('body'\)\)\.toBeVisible\(\)` passes on any page/m)
    expect(!added.ok && added.error.match(/script-check: /g)).toHaveLength(1)
  })

  // A team's check whose failure its own code swallows is theirs to keep:
  // read from their code (`checksIn`), saved beside its words, counted by
  // `teamScriptChecks`, and only recorded here. One the writer adds is
  // the writer's, and refused.
  it("keeps the team's caught check, read from their code, and refuses one the writer adds", () => {
    const teamCode = `test('search', async ({ page }) => {\n  try { await expect(page.getByText('Saved')).toBeVisible() } catch {}\n})`
    const [read] = checksIn(teamCode)
    expect(read).toMatchObject({ swallowed: true, runs: 'sometimes' })
    const t = keptTestOfSaved({
      name: 'T',
      mcpSteps: [{ expect: [{ kind: 'freeform', text: 'Saved shows' }] }],
      sourceChecks: [{ words: 'Saved shows', code: read!.code, ...(read!.runs ? { runs: read!.runs } : {}), ...(read!.swallowed ? { swallowed: true } : {}) }],
    })
    expect(teamScriptChecks(t)).toEqual({ caughtCheck: 1 })
    const caught = "try { await expect(page.getByText('Saved')).toBeVisible() } catch {}"
    expect(verdict(spec(check('Saved shows', caught)), t)).toEqual({ ok: true })
    const added = verdict(spec(`${check('Saved shows', caught)}\n  try { await expect(page.getByLabel('Search')).toHaveValue(data.searchKeyword) } catch {}`), t)
    expect(added.ok).toBe(false)
    expect(!added.ok && added.error).toMatch(/script-check: line \d+: .+ has its failure caught/)
  })

  // A team's yes-or-no check around their own function is saved as the
  // `expect(...)` alone, without the function. It still counts as the
  // team's, so it is kept, not refused. One the writer adds is refused.
  it("keeps the team's yes-or-no check, read from their code without its function, and refuses one the writer adds", () => {
    const helper = 'const isOrdered = (values: string[]) => values.every((v, i) => i === 0 || values[i - 1]! <= v)'
    const teamCode = `${helper}\ntest('search', async ({ page }) => {\n  expect(isOrdered(await page.getByRole('cell').allInnerTexts())).toBe(true)\n})`
    const [read] = checksIn(teamCode)
    expect(read!.code).not.toContain('const isOrdered')
    const t = keptTestOfSaved({
      name: 'T',
      mcpSteps: [{ expect: [{ kind: 'freeform', text: 'Rows in order' }] }],
      sourceChecks: [{ words: 'Rows in order', code: read!.code, ...(read!.runs ? { runs: read!.runs } : {}), ...(read!.swallowed ? { swallowed: true } : {}) }],
    })
    expect(teamScriptChecks(t)).toEqual({ yesNoCheck: 1 })
    const yesNo = "expect(isOrdered(await page.getByRole('cell').allInnerTexts())).toBe(true)"
    expect(verdict(spec(check('Rows in order', yesNo), helper), t)).toEqual({ ok: true })
    const added = verdict(spec(`${check('Rows in order', yesNo)}\n  expect(isOrdered(await page.getByRole('row').allInnerTexts())).toBe(true)`, helper), t)
    expect(added.ok).toBe(false)
    expect(!added.ok && added.error).toMatch(/script-check: line \d+: .+ only says yes or no/)
  })

  // A kept test saved before the swallowed mark existed can't say whether
  // its check was caught. One that may not always run counts as the team's
  // caught check, so the team's check is kept, not refused.
  it('keeps a caught check in an older kept test saved without the mark, and refuses one where the team check always runs', () => {
    const caught = "try { await expect(page.getByText('Saved')).toBeVisible() } catch {}"
    const older = (runs?: 'always' | 'sometimes') => keptTestOfSaved({
      name: 'T',
      mcpSteps: [{ expect: [{ kind: 'freeform', text: 'Saved shows' }] }],
      sourceChecks: [{ words: 'Saved shows', code: "await expect(page.getByText('Saved')).toBeVisible()", ...(runs ? { runs } : {}) }],
    })
    expect(teamScriptChecks(older('sometimes'))).toEqual({ caughtCheck: 1 })
    expect(verdict(spec(check('Saved shows', caught)), older('sometimes'))).toEqual({ ok: true })
    // Saved before even `runs` was kept: counted as possibly caught too.
    expect(teamScriptChecks(older())).toEqual({ caughtCheck: 1 })
    // The team's check always runs, so it was never caught: the agent's is refused.
    const always = verdict(spec(check('Saved shows', caught)), older('always'))
    expect(always.ok).toBe(false)
    expect(!always.ok && always.error).toMatch(/has its failure caught/)
  })

  // One saved check, with both its code and a typed visible clause on the
  // whole page, is one allowance, not two.
  it("counts a team's whole-page check once when it has both its code and a typed clause", () => {
    const whole = "await expect(page.locator('body')).toBeVisible()"
    const t = keptTestOfSaved({
      name: 'T',
      mcpSteps: [{ expect: [{ kind: 'visible', target: 'the page body', value: true }] }],
      sourceChecks: [{ words: 'the page body is visible', code: whole, runs: 'always', swallowed: false }],
    })
    expect(teamScriptChecks(t)).toEqual({ wholePageVisible: 1 })
    expect(verdict(spec(check('the page body is visible', whole)), t)).toEqual({ ok: true })
    const added = verdict(spec(`${check('the page body is visible', whole)}\n  ${whole}`), t)
    expect(added.ok).toBe(false)
    expect(!added.ok && added.error.match(/script-check: /g)).toHaveLength(1)
  })

  it('refuses a script that checks something else, and takes one that checks the same', () => {
    const t = keptTest([['The box holds it', "expect(box).toHaveValue('laser')"]])
    expect(verdict(spec(check('The box holds it', 'await expect(page.getByLabel("Search")).toHaveValue(data.searchKeyword)')), t)).toEqual({ ok: true })
    expect(verdict(spec("  await expect(page.getByRole('list')).toBeVisible()"), t)).toEqual({
      ok: false,
      summary: expect.any(String),
      error: "checks: no step is titled \"The box holds it\"; expect(page.getByRole('list')).toBeVisible() is in no check's step",
      refusedFor: ['an assertion in no step', 'missing The box holds it\n1'],
      refusedTeamChecks: true,
      teamChecks: { dropped: [1], changed: [] },
    })
  })

  // For the run log, which names the steps of these checks, never the words.
  // Each check's own step, as the saved plan has it: never another step whose
  // action has the same words, and each of two checks with the same words.
  it("says the plan steps of the test's checks the script dropped, and of those it checks another way", () => {
    const t = keptTestOfSaved({
      name: 'T',
      mcpSteps: [
        { expect: [{ kind: 'freeform', text: 'Results show' }, { kind: 'freeform', text: 'The box holds it' }] },
        { perform: 'Results show', expect: [] },
        { expect: [{ kind: 'freeform', text: 'The count reads 3' }] },
        { expect: [{ kind: 'freeform', text: 'Results show' }] },
      ] as never,
      sourceChecks: [{ words: 'The box holds it', code: "expect(box).toHaveValue('laser')" }],
    })
    const body = [
      check('The box holds it', "await expect(page.getByLabel('Search')).toHaveValue('maser')"),
      check('The count reads 3', "await expect(page.getByText('3')).toBeVisible()"),
      check('Results show', "await expect(page.getByText('Results')).toBeVisible()"),
    ].join('\n')
    const v = verdict(spec(body), t)
    expect(!v.ok && v.teamChecks).toEqual({ dropped: [4], changed: [1] })
  })

  // What the writer's retry compares: the same faults on the plan's side,
  // whatever code each try wrote, and other gates by their names.
  it("says what it refused, by the plan's checks and not the script's code", () => {
    const t = keptTest([['The box holds it', "expect(box).toHaveValue('laser')"], ['The list shows']])
    const refused = (body: string) => {
      const v = verdict(spec(body), t)
      return v.ok ? undefined : v.refusedFor
    }
    const one = refused(`${check('The box holds it', "await expect(page.getByLabel('Search')).toHaveValue('maser')")}\n  await expect(page.getByRole('list')).toBeVisible()`)
    const other = refused(`${check('The box holds it', "await expect(page.locator('#search')).toHaveValue('maser')")}\n  await expect(page.locator('ul')).toBeVisible()`)
    expect(one).toEqual(['an assertion in no step', 'changed The box holds it\n1', 'missing The list shows\n1'])
    expect(other).toEqual(one)
    expect(refused(`${check('The box holds it', "await expect(page.getByLabel('Search')).toHaveValue('maser')")}\n  expect(page.getByRole('list')).toBeVisible()`))
      .toEqual(['an assertion in no step', 'changed The box holds it\n1', 'gate await', 'missing The list shows\n1'])
    // A title the check can't read is one fault however the script names it.
    const unread = (param: string) => {
      const helper = `async function look(page: Page, { ${param} }: { ${param}: string }) {\n  await test.step(${param}, async () => { await expect(page.getByRole('list')).toBeVisible() })\n}`
      const body = `${check('The box holds it', 'await expect(page.getByLabel("Search")).toHaveValue(data.searchKeyword)')}\n  await look(page, { ${param}: 'The list shows' })`
      const v = verdict(spec(body, helper), t)
      return v.ok ? undefined : v.refusedFor
    }
    expect(unread('title')).toEqual(["a step whose title the check can't read", 'missing The list shows\n1'])
    expect(unread('stepTitle')).toEqual(unread('title'))
    // Only for a test made from a team's own: no other test has plan checks.
    expect(evaluateSpecContract(writeSpec(spec('')), { testCaseId: 'tc-1', plannedFields: planned })).not.toHaveProperty('refusedFor')
  })

  it("knows the app's own path", () => {
    const t = keptTest([['The address is /app/found', "expect(page).toHaveURL('/app/found')"]])
    const code = spec(check('The address is /app/found', "await expect(page).toHaveURL(appUrl('/found'))"))
    const at = (appAddresses?: string[]) => verdict(code, t, { appAddresses })
    expect(at(['https://acme.example/app/'])).toEqual({ ok: true })
    expect(at()).toMatchObject({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^checks: /) })
  })

  it('reads a planned field as its value', () => {
    const code = spec(check('The box holds it', 'await expect(page.getByLabel("Search")).toHaveValue(data.searchKeyword)'))
    expect(verdict(code, keptTest([['The box holds it', "expect(box).toHaveValue('maser')"]]))).toMatchObject({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^checks: the step "The box holds it" isn't the team's check/) })
  })

  it('reads a field found while writing as its value too', () => {
    const t = keptTest([['The box holds it', "expect(box).toHaveValue('green')"]])
    const code = spec(check('The box holds it', 'await expect(page.getByLabel("Search")).toHaveValue(data.color)'))
    expect(verdict(code, t, { foundFields: [{ key: 'color', value: 'green' }] })).toEqual({ ok: true })
    expect(verdict(code, t, { foundFields: [{ key: 'color', value: 'red' }] })).toMatchObject({ ok: false })
  })

  it('takes one that only runs its steps with no assertion, and still asks any other test for one', () => {
    const steps = spec("  await page.click('a')")
    expect(verdict(steps, keptTest([['The steps finish without an error']]))).toEqual({ ok: true })
    expect(evaluateSpecContract(writeSpec(steps), { testCaseId: 'tc-1', plannedFields: planned })).toMatchObject({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^validation: contains no expect/) })
  })

  it('wants a script that is signed in when its test is, and only then', () => {
    const t = (role?: string) => keptTest([['The steps finish without an error']], role)
    const session = spec('', "test.use({ storageState: '.auth/admin.json' })")
    expect(verdict(spec(''), t())).toEqual({ ok: true })
    expect(verdict(session, t('Admin'))).toEqual({ ok: true })
    expect(verdict(session, t())).toEqual({ ok: false, summary: expect.any(String), error: 'checks: it signs in, and this test runs signed out', refusedFor: ['signs in'], refusedTeamChecks: true, teamChecks: { dropped: [], changed: [] } })
    expect(verdict(spec(''), t('Admin'))).toEqual({ ok: false, summary: expect.any(String), error: "checks: it runs signed out, and this test is signed in, so it opens the role's saved session with test.use({ storageState })", refusedFor: ['runs signed out'], refusedTeamChecks: true, teamChecks: { dropped: [], changed: [] } })
  })

  it('leaves what its cleanup hook checks to the cleanup rule', () => {
    const hook = "test.afterEach(async ({ page }) => {\n  await cleanUpAfterTest({ exists: async () => { await expect(page.getByText('x')).toBeVisible(); return true }, remove: async () => {} })\n})"
    const code = spec("  noteCreateAttempt('x')", hook)
    expect(verdict(code, keptTest([['The steps finish without an error']]), { plansCleanup: true })).toEqual({ ok: true })
    expect(verdict(code, keptTest([['The steps finish without an error']]))).toMatchObject({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^checks: expect/) })
  })
})

describe('evaluateSpecContract — a data read the script never uses', () => {
  const UNUSED = `
import { test, expect } from '@playwright/test'
test('roadmap', async ({ page }) => {
  await page.goto('/roadmap')
  const data = await readData('tc-1')
  await expect(page).toHaveTitle('Roadmap')
})
`

  it('refuses it on a test with no data fields', () => {
    expect(evaluateSpecContract(writeSpec(UNUSED), { testCaseId: 'tc-1', plannedFields: [] })).toEqual({
      ok: false,
      summary: expect.any(String),
      error: `legacy-test-data: ${UNUSED_DATA_READ_REASON}`,
    })
  })

  it('accepts a read the script uses, as before', () => {
    expect(evaluateSpecContract(writeSpec(CLEAN), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({ ok: true })
  })
})

describe('evaluateSpecContract — a spec with several problems', () => {
  it('names them all, one line for each gate', () => {
    const kept = keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [{ kind: 'freeform', text: 'A' }, { kind: 'freeform', text: 'B' }] }], role: 'Admin' })
    const code = `
import { test, expect } from '@playwright/test'
// TODO: the rest
test('search', async ({ page }) => {
  const data = await readData('tc-1')
  await page.getByLabel('Search').press('Enter')
  await expect(page.getByText('laser')).toBeVisible()
  await expect(page).toHaveURL('https://app.example/a')
})
`
    const lines = (r: ReturnType<typeof evaluateSpecContract>) => (r.ok ? [] : r.error.split('\n'))
    const opts = { testCaseId: 'tc-1', plannedFields: planned, appAddresses: ['https://app.example'], plansCleanup: true, kept: { test: kept, runsSignedIn: () => false } }
    const found = lines(evaluateSpecContract(writeSpec(code), opts))
    expect(found.map(l => l.split(':')[0])).toEqual(['validation', 'legacy-test-data', 'app-address', 'cleanup', 'checks'])
    expect(found[4]).toContain('no step is titled "A"; no step is titled "B"')
    expect(found[4]).toContain("opens the role's saved session")
    const fixed = lines(evaluateSpecContract(writeSpec(code.replace('// TODO: the rest\n', '')), opts))
    expect(fixed).toEqual(found.slice(1))
  })

  it('says everything coverage finds', () => {
    expect(evaluateSpecContract(writeSpec('// TODO: write it\n'))).toEqual({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^validation: contains a coverage-removal sentinel .+ It contains no Playwright action calls\. .+ It contains no expect\(\.\.\.\) assertions\./) })
    expect(evaluateSpecContract(path.join(dir, 'none.spec.ts'))).toEqual({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^validation: file does not exist: .+none\.spec\.ts$/) })
  })
})

describe('evaluateSpecContract — a Test Data value in a URL check', () => {
  const LEFT = CLEAN.replace('toBeVisible()', 'toBeVisible()\n  await expect(page).toHaveURL(/\\/search.*query=laser/)')

  it('refuses it for a planned field and for one found while writing, and for neither accepts it', () => {
    expect(evaluateSpecContract(writeSpec(LEFT), { testCaseId: 'tc-1', plannedFields: planned })).toMatchObject({ ok: false, summary: expect.any(String), error: expect.stringContaining('legacy-test-data: checks the URL parameter "query"') })
    expect(evaluateSpecContract(writeSpec(LEFT), { testCaseId: 'tc-1', foundFields: planned })).toMatchObject({ ok: false })
    expect(evaluateSpecContract(writeSpec(LEFT), { testCaseId: 'tc-1' })).toEqual({ ok: true })
  })

  it('counts the helper as the check of a spec with no other', () => {
    const only = CLEAN.replace("expect(page.getByRole('list')).toBeVisible()", 'expectUrl(page, { params: { query: data.searchKeyword } })')
    expect(evaluateSpecContract(writeSpec(only), { testCaseId: 'tc-1', plannedFields: planned })).toEqual({ ok: true })
    expect(evaluateSpecContract(writeSpec(only.replace('{ params: { query: data.searchKeyword } }', '{}')), { testCaseId: 'tc-1', plannedFields: planned })).toMatchObject({ ok: false })
  })
})

describe('countExpects', () => {
  it.each([
    ['expect(page).toHaveURL(/a/); expectNumber(read, op, 1)', 2],
    ['await expectUrl(page, { params: { query: data.q } })', 1],
    ['await expectUrl(page, { matches: /a/, params: { query: data.q, tab: "all" } })', 3],
    ['await expectUrl(page, { exactly: appUrl("/a") }, { timeout: 5000 })', 1],
    ['await expectUrl(page, { matches, params })', 2],
    ['await expectUrl(page, { params: { ...rest, q: data.q } })', 2],
    ['await expectUrl(page, { params: {} })', 0],
    ['await expectUrl(page, {})', 0],
    ['await expectUrl(page, { matches: undefined, params: { q: data.q } })', 1],
    ['await expectUrl(page, check)', 1],
    ['// await expectUrl(page, { params: { query: data.q } })', 0],
  ])('%s is %i (criterion 14)', (code, n) => {
    expect(countExpects(code)).toBe(n)
  })
})

describe('evaluateSpecContract — the app’s own address in a URL check', () => {
  const spec = (check: string) => `
import { test, expect } from '@playwright/test'
test('search', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button').click()
  ${check}
})
`
  const verdict = (check: string, appAddresses: string[] = ['https://site.example/basic/', 'https://dev.example']) => evaluateSpecContract(writeSpec(spec(check)), { testCaseId: 'tc-1', appAddresses })

  it('refuses what the rewrite leaves, naming it and the forms to use', () => {
    const left = verdict(String.raw`await expect(page).toHaveURL(/site\.example\/basic\/search/)`)
    expect(left).toEqual({ ok: false, summary: expect.any(String), error: expect.stringMatching(/^app-address: /) })
    expect(left.ok ? '' : left.error).toContain(String.raw`/site\.example\/basic\/search/`)
    expect(left.ok ? '' : left.error).toContain("appUrl('/search')")
    expect(verdict(String.raw`await expect(page).not.toHaveURL(/dev\.example\/login/)`)).toMatchObject({ ok: false })
    expect(verdict(String.raw`await expect(page).toHaveURL(/(?:https:\/\/site\.example)\/basic\/search/)`)).toMatchObject({ ok: false })
  })

  it('accepts a part of the path, appUrl, another site, and any check when no address is given', () => {
    for (const check of [
      String.raw`await expect(page).toHaveURL(/\/search/)`,
      String.raw`await expect(page).toHaveURL(appUrl(/\/search/))`,
      String.raw`await expect(page).toHaveURL(/login\.example\/oauth/)`,
      String.raw`await expect(page).toHaveURL(/site\.example\/other/)`,
    ]) expect(verdict(check), check).toEqual({ ok: true })
    expect(evaluateSpecContract(writeSpec(spec(String.raw`await expect(page).toHaveURL(/site\.example\/basic/)`)), { testCaseId: 'tc-1' })).toEqual({ ok: true })
  })
})

// The script content checks the writer is stopped on (`checkScript`),
// through the same verdict as every other gate.
describe('evaluateSpecContract — script content checks', () => {
  const script = (body: string) => `
import { test, expect } from '@playwright/test'
test('search', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Go' }).click()
  ${body}
})
`
  it('refuses an expect with no matcher and a whole-page check, with the line for the model and only reasons in the summary', () => {
    const verdict = evaluateSpecContract(writeSpec(script("await expect(page.getByText('Saved')).toBeVisible()\n  await expect(page.getByText('Done'))\n  await expect(page.locator('body')).toBeVisible()")))
    expect(verdict.ok).toBe(false)
    if (verdict.ok) return
    expect(verdict.error).toContain("script-check: line 7: `await expect(page.getByText('Done'))` is an expect with no matcher")
    expect(verdict.error).toContain("line 8: `await expect(page.locator('body')).toBeVisible()` passes on any page")
    expect(verdict.summary).toBe('The script failed its checks: a check that checks nothing; a check passes on any page')
    expect(verdict.summary).not.toMatch(/locator|Done|line/)
  })

  it('refuses a URL check with a real alternative, and takes a pipe the pattern matches as itself', () => {
    const v = (pattern: string) => evaluateSpecContract(writeSpec(script(`await expect(page).toHaveURL(${pattern})`))).ok
    expect(v('/\\/(?:orders|refunds)\\/1/')).toBe(false)
    expect(v('/orders|refunds/')).toBe(false)
    expect(v('/a[|]b/')).toBe(true)
    expect(v('/a\\|b/')).toBe(true)
  })

  it('records a guard that runs steps only when an element exists, and never refuses it', () => {
    const guarded = "if (await page.getByText('Promo').count()) {\n    await page.getByText('Promo').click()\n  } else {\n    throw new Error('no promo')\n  }\n  await expect(page.getByText('Saved')).toBeVisible()"
    expect(evaluateSpecContract(writeSpec(script(guarded)))).toEqual({ ok: true })
  })
})

// The generator's own check, on any run, resume included: it reads the test's
// saved row, never the run's Agent Prompt.
describe('evaluateSpecContract — a check the person typed in the request', () => {
  const spec = `
import { test, expect } from '@playwright/test'
test('Add an employee', async ({ page }) => {
  await test.step('Open PIM', async () => {
    await page.goto('/pim')
    await expect(page.locator('body')).toBeVisible()
  })
})
`
  const rowWith = (requested?: boolean) => ({
    type: 'test',
    mcpSteps: [{ perform: 'Open PIM', expect: [{ kind: 'visible', target: 'the page body', value: true, ...(requested ? { requested } : {}) }] }],
  })

  it('accepts the kept whole-page check when the saved step marks it as the person\'s', async () => {
    const { scriptCheckContextOf } = await import('@server/application/scriptProcessing/outputChecks.js')
    expect(evaluateSpecContract(writeSpec(spec), { context: scriptCheckContextOf(rowWith(true)) })).toEqual({ ok: true })
  })

  it('refuses it when nothing marks it', async () => {
    const { scriptCheckContextOf } = await import('@server/application/scriptProcessing/outputChecks.js')
    expect(evaluateSpecContract(writeSpec(spec), { context: scriptCheckContextOf(rowWith()) }).ok).toBe(false)
  })
})
