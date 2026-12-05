/**
 * The generator's contract gate for a check that expects the opposite of
 * its plan step (`scriptOutcomeFindings`, gate `outcome`), through
 * `evaluateSpecContract`, the one verdict the generator's attempt loop and
 * its save both ask.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluateSpecContract } from '../validation.js'

let dir = ''
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }) })

const steps = [
  { perform: 'Search for the employee', expect: [{ kind: 'freeform', text: 'The search runs' }] },
  { perform: 'The results show', expect: [{ kind: 'freeform', text: 'The matching employee results show' }] },
]
function contract(check: string, title = 'The results show', planSteps: ReadonlyArray<{ perform?: string; expect?: unknown }> = steps) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-gate-'))
  const file = path.join(dir, 'a.spec.ts')
  fs.writeFileSync(file, `import { test, expect } from '@playwright/test'

test('Searches employees', async ({ page }) => {
  await test.step('Search for the employee', async () => {
    await page.getByRole('textbox', { name: 'Name' }).fill('Zz')
    await page.getByRole('button', { name: 'Search' }).click()
  })
  await test.step('${title}', async () => {
    ${check}
  })
})
`)
  return evaluateSpecContract(file, { planSteps })
}

describe('the outcome gate', () => {
  it('sends back a check for an empty-results message on a "results show" step, with a safe summary', () => {
    const r = contract("await expect(page.getByText('No Records Found')).toBeVisible()")
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain('outcome: the step "The results show" checks')
    // What logs, checkpoints and hints get: fixed words, no check text.
    expect(r.summary).toBe('The script failed its checks: a check expects the opposite of its plan step')
    expect(r.summary).not.toContain('No Records Found')
  })

  it.each([
    ['The employee list shows', true],
    ['Employees are listed', true],
    ['Errors are shown', false],
    ["The list doesn't show", false],
    ['The employee list shows, or No Records Found when none match', false],
  ])('judges a step whose plan says "%s" against the empty-results message', (said, opposite) => {
    const planSteps = [steps[0], { perform: 'The results show', expect: [{ kind: 'freeform', text: said }] }]
    expect(contract("await expect(page.getByText('No Records Found')).toBeVisible()", 'The results show', planSteps).ok).toBe(!opposite)
  })

  it('sends back toContainText of the message too', () => {
    expect(contract("await expect(page.locator('#msg')).toContainText('No Records Found')").ok).toBe(false)
  })

  it.each([
    "await expect(page.getByText(/No Records Found/)).toBeVisible()",
    "await expect(page.locator('#msg')).toHaveText(/No\\s+Records\\s+Found/i)",
  ])('reads a pattern too: %s', (check) => {
    expect(contract(check).ok).toBe(false)
  })

  it('leaves a title two plan steps share, saying different things, unjudged', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-gate-'))
    const file = path.join(dir, 'a.spec.ts')
    fs.writeFileSync(file, `import { test, expect } from '@playwright/test'\ntest('t', async ({ page }) => {\n  await test.step('Check the list', async () => {\n    await page.getByRole('button', { name: 'Search' }).click()\n    await expect(page.getByText('No Records Found')).toBeVisible()\n  })\n})\n`)
    const twice = [
      { perform: 'Check the list', expect: [{ kind: 'freeform', text: 'The results show' }] },
      { perform: 'Check the list', expect: [{ kind: 'freeform', text: 'No Records Found appears' }] },
    ]
    expect(evaluateSpecContract(file, { planSteps: twice })).toEqual({ ok: true, unjudgedSteps: 1 })
  })

  it.each([
    "await expect(page.getByText('No Records Found')).toHaveCount(0)",
    "await expect(page.getByText('No Records Found')).not.toBeVisible()",
    "await expect(page.getByText('No Records Found')).toBeHidden()",
    "await expect(page.getByText('No Records Found')).not.toBeHidden()",
    "await expect(page.getByRole('row')).toHaveCount(3)",
  ])('leaves %s unjudged', (check) => {
    expect(contract(check)).toEqual({ ok: true })
  })

  it('counts a step whose title matches no plan step, and leaves it unjudged', () => {
    expect(contract("await expect(page.getByText('No Records Found')).toBeVisible()", 'Look at the list')).toEqual({ ok: true, unjudgedSteps: 1 })
  })
})

describe('the outcome gate for a test made from a team\'s own', () => {
  it("keeps the team's check as written and counts it, not refused", async () => {
    const { keptTestOfProposed } = await import('../keptChecks.js')
    const CODE = "await expect(page.getByText('No Records Found')).toBeVisible()"
    const kept = keptTestOfProposed({
      name: 'Kept search',
      steps: [{ expect: [{ description: 'No Records Found appears' }] }],
      sourceTest: { checks: [{ words: 'No Records Found appears', code: CODE, runs: 'always' }], signsIn: false } as never,
    })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-gate-'))
    const file = path.join(dir, 'a.spec.ts')
    fs.writeFileSync(file, `import { test, expect } from '@playwright/test'

test('Kept search', async ({ page }) => {
  await page.getByRole('button', { name: 'Search' }).click()
  await test.step('No Records Found appears', async () => {
    ${CODE}
  })
})
`)
    // A plan step of that title whose own words say results show.
    const planSteps = [{ perform: 'No Records Found appears', expect: [{ kind: 'freeform', text: 'The matching results show' }] }]
    expect(evaluateSpecContract(file, { planSteps, kept: { test: kept, runsSignedIn: () => false } })).toEqual({ ok: true, keptOutcomes: 1 })
  })
})
