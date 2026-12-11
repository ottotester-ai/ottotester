/**
 * Generator auditor prompt — golden snapshot tests.
 *
 * The locked rubric in `generator.prompt.ts` is reviewed
 * character-for-character against the issue body; any drift here is a
 * load-bearing change to the auditor's behavior and must be caught in
 * PR review.
 *
 * Two layers:
 *   - System-prompt: asserts the rubric string starts and ends with
 *     stable anchors and contains the locked dimension headers + the
 *     output-format example. A full snapshot of the rubric is held
 *     against `inlineSnapshot` (the issue's locked content) so any
 *     paraphrase or condensation fails loudly.
 *   - User-prompt: golden snapshot of the template against a known
 *     two-test input — covers the per-test `### {testName}` split and
 *     the fallback path when no `test(...)` blocks are found.
 */
import { describe, it, expect } from 'vitest'

import {
  DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT,
  buildGeneratorJudgeSystemPrompt,
  buildGeneratorJudgeUserPrompt,
  extractTestBlocks,
} from '@server/application/agents/auditor/stages/generator.prompt.js'
import { withoutUntrustedRule } from '../../prompts/__tests__/_untrustedRule.js'

describe('DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT — TQI rubric', () => {
  it('starts with the new opening sentence verbatim', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT.startsWith(
      'You are a strict reviewer of generated Playwright test scripts.',
    )).toBe(true)
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain(
      'score five quality dimensions on a uniform 0–4 scale',
    )
  })

  it('ends with the strict-JSON output schema block referencing the new dimensions', () => {
    // The output-format block is the contract between the judge and
    // the parser. Pin the closing brace + new key names.
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('"behaviorCorrectness": 0-4')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('"maintainability":     0-4')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT.trimEnd().endsWith('}')).toBe(true)
  })

  it('declares each of the five new dimension headers in order, V&V-tagged', () => {
    for (const header of [
      '## 1. behaviorCorrectness — integer 0–4. *(Validation: right thing?)* Does the assertion validate the action the test name claims?',
      '## 2. assertionQuality — integer 0–4. *(Verification: deep enough reach?)* How deep into the system does the strongest assertion reach?',
      '## 3. flakeResistance — integer 0–4. *(Verification: timing-robust?)* How resistant is the test to timing and state nondeterminism? Higher is better.',
      '## 4. locatorStrategy — integer 0–4. *(Verification: DOM-robust?)* Does the test use resilient Playwright locators?',
      '## 5. maintainability — integer 0–4. *(Verification: debug-friendly?)* Will a new engineer be able to diagnose a future failure of this test without re-running it?',
    ]) {
      expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain(header)
    }
  })

  it('declares the six evidence-section fields in the Evidence header', () => {
    for (const field of [
      'actionPerformed',
      'strongestAssertion',
      'behaviorEvidence',
      'flakeEvidence',
      'locatorEvidence',
      'maintainabilityEvidence',
    ]) {
      expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain(field)
    }
  })

  it('explicitly instructs the model NOT to emit TQI (computed server-side)', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('you do NOT score TQI directly')
  })

  it('explicitly references the pre-scan caps for the three anti-pattern flags', () => {
    for (const flag of ['emptyAssertion', 'urlRegexOr', 'silentSkipGuard']) {
      expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain(flag)
    }
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('assertionQuality is 0')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('behaviorCorrectness cannot exceed 1')
  })

  it('includes the strict-scoring discipline section with the current wording (no temporal anchor)', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('# Scoring discipline')
    // Current phrasing — anchors on the rubric anchors themselves,
    // not on "current generator output." Removing this guidance would
    // silently widen the score distribution.
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain(
      'Anchor your scoring on the dimension anchors above, not on what feels like a reasonable average.',
    )
    // The old phrasing must NOT survive — that one anchored on
    // "most generator output today should land at 1–2," which biases
    // the model toward whatever the generator looked like at
    // prompt-write time and ages badly.
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain('Most generator output today')
  })

  it('grades a selection frozen from a runtime observation via provenance, not a literal ban', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('Selection frozen from a runtime observation')
    // it must reference the plan-steps block it needs to judge intent
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('Plan steps (planner intent)')
    // and must NOT ban planner-intended literals (the over-aggression guard)
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('Do NOT penalize a planner-INTENDED literal')
  })

  it('does NOT cite "magic literals" as a maintainability code-smell; defers parameterization to behaviorCorrectness', () => {
    // A hardcoded literal is NOT a maintainability concern — whether a
    // value SHOULD have been parameterized is graded under
    // behaviorCorrectness (the Test data parameterization rule). The
    // earlier rubric mentioned "magic literals" twice, which led the
    // judge to ding tests for inline values; both mentions were removed.
    // The carve-out was later reframed: maintainability explicitly defers
    // the parameterization question to behaviorCorrectness so a future
    // paraphrase doesn't drift back to penalizing inline literals here.
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain('magic literals')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain(
      'Do NOT treat a hardcoded literal as a maintainability concern',
    )
  })

  it('buildGeneratorJudgeSystemPrompt returns the rubric body unchanged (fallback path)', async () => {
    // Async: the body is fetched from
    // promptRepo.getActive('auditor.generator.system'). With Mongo
    // disconnected in unit tests, the repo serves the registered
    // code-bundled fallback — which must equal the constant verbatim.
    const out = await buildGeneratorJudgeSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT)
    expect(out.name).toBe('auditor.generator.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })
})

describe('buildGeneratorJudgeUserPrompt — template golden snapshot', () => {
  it('renders the per-test section template when test blocks parse cleanly', () => {
    const scriptCode = [
      "import { test, expect } from '@playwright/test'",
      "",
      "test('user can transfer funds', async ({ page }) => {",
      "  await page.goto('/transfer')",
      "  await page.getByLabel('Amount').fill('100')",
      "  await page.getByRole('button', { name: 'Submit' }).click()",
      "  await expect(page.getByTestId('balance')).toHaveText('$900.00')",
      "})",
      "",
      "test('user sees error on invalid amount', async ({ page }) => {",
      "  await page.goto('/transfer')",
      "  await page.getByLabel('Amount').fill('abc')",
      "  await page.getByRole('button', { name: 'Submit' }).click()",
      "  await expect(page.getByText('Invalid amount')).toBeVisible()",
      "})",
    ].join('\n')

    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'transfers.spec.ts',
      scriptCode,
    })

    // Header.
    expect(out.startsWith('# TestScript: transfers.spec.ts')).toBe(true)
    // Per-test sections.
    expect(out).toContain('### user can transfer funds')
    expect(out).toContain('### user sees error on invalid amount')
    // Both blocks are fenced TypeScript.
    expect(out.match(/```typescript/g)?.length).toBe(2)
    // Body of the first test appears verbatim inside the first fence.
    expect(out).toContain(
      "await expect(page.getByTestId('balance')).toHaveText('$900.00')",
    )
  })

  it('falls back to a single fenced block when no test(...) calls parse', () => {
    // An empty / non-test file should still produce a valid prompt so
    // the auditor degrades cleanly when the generator emits an exotic
    // shape rather than skipping the script silently.
    const scriptCode = "// no tests here, just a comment"
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'empty.spec.ts',
      scriptCode,
    })

    expect(out).toContain('# TestScript: empty.spec.ts')
    expect(out).toContain('## Tests')
    expect(out.match(/```typescript/g)?.length).toBe(1)
    expect(out).toContain('// no tests here, just a comment')
  })

  it('omits the System pre-scan section when no scan is supplied', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode: "test('x', async () => {})",
    })
    expect(out).not.toContain('System pre-scan')
  })

  it('renders a per-test System pre-scan section directly under each matched test (caps stay test-scoped)', () => {
    // Two tests in one script; each gets ITS OWN pre-scan section
    // immediately under its body. A flag in test A must not appear
    // under test B's body, so caps
    // can't bleed across tests in the LLM's reading.
    const scriptCode = [
      "test('a', async () => { await expect(page).toBeVisible() })",
      "",
      "test('b', async () => { await page.click('x') })",
    ].join('\n')
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode,
      scansByTest: new Map([
        ['a', {
          emptyAssertion: { matched: true, locations: [{ line: 1, snippet: "await expect(page).toBeVisible()" }] },
          urlRegexOr: { matched: false, locations: [] },
          silentSkipGuard: { matched: false, locations: [] },
          wholePageVisible: { matched: false, locations: [] },
          cantFail: { matched: false, locations: [] },
          caughtCheck: { matched: false, locations: [] },
          signInPageCheck: { matched: false, locations: [] },
          yesNoCheck: { matched: false, locations: [] },
        }],
        ['b', {
          emptyAssertion: { matched: false, locations: [] },
          urlRegexOr: { matched: false, locations: [] },
          silentSkipGuard: { matched: false, locations: [] },
          wholePageVisible: { matched: false, locations: [] },
          cantFail: { matched: false, locations: [] },
          caughtCheck: { matched: false, locations: [] },
          signInPageCheck: { matched: false, locations: [] },
          yesNoCheck: { matched: false, locations: [] },
        }],
      ]),
    })

    // Two pre-scan blocks present, one per test.
    const preScanCount = (out.match(/## System pre-scan/g) ?? []).length
    expect(preScanCount).toBe(2)
    // The matched flag appears in the FIRST pre-scan block (under test
    // a), and the SECOND block (under test b) is all-clean.
    const aIdx = out.indexOf('### a')
    const bIdx = out.indexOf('### b')
    const aBlock = out.slice(aIdx, bIdx)
    const bBlock = out.slice(bIdx)
    expect(aBlock).toContain('- emptyAssertion: true')
    expect(bBlock).toContain('- emptyAssertion: false')
  })

  it('renders the fallbackScan once under the unstructured script body when extractTestBlocks fails', () => {
    // Non-test source — extractTestBlocks returns []. The fallbackScan
    // is used (single section under the whole-script fence).
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'empty.spec.ts',
      scriptCode: "// no tests here",
      fallbackScan: {
        emptyAssertion: { matched: false, locations: [] },
        urlRegexOr: { matched: true, locations: [{ line: 1, snippet: '// no tests here' }] },
        silentSkipGuard: { matched: false, locations: [] },
        wholePageVisible: { matched: false, locations: [] },
        cantFail: { matched: false, locations: [] },
        caughtCheck: { matched: false, locations: [] },
        signInPageCheck: { matched: false, locations: [] },
        yesNoCheck: { matched: false, locations: [] },
      },
    })
    expect(out).toContain('## System pre-scan')
    expect(out).toContain('- urlRegexOr: true')
  })

  it('renders the plan-steps block per test when planStepsByTest is supplied', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode: "test('a', async () => { await page.click('x') })",
      planStepsByTest: new Map([['a', ['Type the employee name', 'Select the first suggestion']]]),
    })
    expect(out).toContain('## Plan steps (planner intent)')
    expect(out).toContain('1. Type the employee name')
    expect(out).toContain('2. Select the first suggestion')
  })

  it('omits the plan-steps block when no steps are supplied for a test', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode: "test('a', async () => { await page.click('x') })",
    })
    expect(out).not.toContain('## Plan steps')
  })

  it('cites the line number AND source snippet for each matched anti-pattern within a test', () => {
    const scriptCode = "test('only', async () => {\n  await expect(page.getByRole('heading'));\n})"
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode,
      scansByTest: new Map([
        ['only', {
          emptyAssertion: {
            matched: true,
            locations: [{ line: 2, snippet: 'await expect(page.getByRole(\'heading\'));' }],
          },
          urlRegexOr: { matched: false, locations: [] },
          silentSkipGuard: {
            matched: true,
            locations: [
              { line: 7, snippet: 'if (await page.getByLabel(\'Amount\').count()) {' },
              { line: 21, snippet: 'if (await x.count()) {' },
            ],
          },
          wholePageVisible: {
            matched: true,
            locations: [{ line: 3, snippet: "await expect(page.locator('body')).toBeVisible()" }],
          },
          cantFail: { matched: false, locations: [] },
          caughtCheck: { matched: false, locations: [] },
          signInPageCheck: { matched: false, locations: [] },
          yesNoCheck: { matched: false, locations: [] },
        }],
      ]),
    })
    expect(out).toContain("- emptyAssertion: true (line 2: `await expect(page.getByRole('heading'));`)")
    expect(out).toContain("- silentSkipGuard: true (line 7: `if (await page.getByLabel('Amount').count()) {`; line 21: `if (await x.count()) {`)")
    expect(out).toContain('- urlRegexOr: false')
    expect(out).toContain("- wholePageVisible: true (line 3: `await expect(page.locator('body')).toBeVisible()`)")
  })
})

describe('extractTestBlocks — Playwright spec parser', () => {
  it('extracts a single test block', () => {
    const blocks = extractTestBlocks(
      "test('alpha', async ({ page }) => {\n  await page.goto('/')\n})",
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0].testName).toBe('alpha')
    expect(blocks[0].body).toContain("await page.goto('/')")
  })

  it('extracts multiple test blocks from the same file', () => {
    const blocks = extractTestBlocks(
      [
        "test('first', async ({ page }) => {",
        "  await page.goto('/a')",
        "})",
        "",
        "test('second', async ({ page }) => {",
        "  await page.goto('/b')",
        "})",
      ].join('\n'),
    )
    expect(blocks).toHaveLength(2)
    expect(blocks[0].testName).toBe('first')
    expect(blocks[1].testName).toBe('second')
  })

  it('returns [] when no test calls appear', () => {
    expect(extractTestBlocks('// just a comment')).toEqual([])
  })

  it('balances braces inside the test body', () => {
    const blocks = extractTestBlocks(
      "test('nested', async ({ page }) => {\n  if (true) { await page.goto('/') }\n})",
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0].body).toContain('if (true) {')
  })

  it('extracts a test using a double-quoted name', () => {
    const blocks = extractTestBlocks(
      `test("double-quoted", async ({ page }) => { await page.goto('/') })`,
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0].testName).toBe('double-quoted')
  })

  // Imported files write tests in more ways than OttoTester does. Each
  // form below was dropped by the old pattern match, with no scores.
  const IMPORT = "import { test, expect } from '@playwright/test'\n"

  it('finds a test with an options argument, such as a tag', () => {
    const blocks = extractTestBlocks(`${IMPORT}test('tagged', { tag: '@smoke' }, async ({ page }) => {\n  await page.goto('/t')\n})`)
    expect(blocks.map(b => b.testName)).toEqual(['tagged'])
    expect(blocks[0].body).toContain("await page.goto('/t')")
  })

  it('finds a test written as an async function', () => {
    const blocks = extractTestBlocks(`${IMPORT}test('as function', async function ({ page }) {\n  await page.goto('/f')\n})`)
    expect(blocks.map(b => b.testName)).toEqual(['as function'])
    expect(blocks[0].body).toContain("await page.goto('/f')")
  })

  it('finds test.skip, test.only and test.fixme with a name and a body', () => {
    const blocks = extractTestBlocks([
      IMPORT,
      "test.skip('skipped', async ({ page }) => { await page.goto('/s') })",
      "test.only('only', async ({ page }) => { await page.goto('/o') })",
      "test.fixme('to fix', async ({ page }) => { await page.goto('/x') })",
    ].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(['skipped', 'only', 'to fix'])
    expect(blocks[2].body).toContain("await page.goto('/x')")
  })

  it('finds the tests in a describe, and not its beforeEach', () => {
    const blocks = extractTestBlocks([
      IMPORT,
      "test.describe('group', () => {",
      "  test.beforeEach(async ({ page }) => { await page.goto('/login') })",
      "  test('one', async ({ page }) => { await expect(page).toHaveURL('/a') })",
      "  test('two', async ({ page }) => { await expect(page).toHaveURL('/b') })",
      "})",
    ].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(['one', 'two'])
    expect(blocks.some(b => b.body.includes('/login'))).toBe(false)
  })

  it('keeps each title exactly as written, so two that differ only in spacing stay two tests', () => {
    const blocks = extractTestBlocks([
      IMPORT,
      "test('a  b', async ({ page }) => { await page.goto('/two') })",
      "test('a b', async ({ page }) => { await page.goto('/one') })",
      "test('  padded  ', async ({ page }) => { await page.goto('/p') })",
    ].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(['a  b', 'a b', '  padded  '])
  })

  it('finds a test whose body is a function the file names, beside an inline one', () => {
    const blocks = extractTestBlocks([
      IMPORT,
      "async function check({ page }) { await page.goto('/named') }",
      "const arrow = async ({ page }) => { await page.goto('/arrow') }",
      "test('inline', async ({ page }) => { await page.goto('/inline') })",
      "test('named', check)",
      "test('named arrow', arrow)",
    ].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(['inline', 'named', 'named arrow'])
    expect(blocks[1].body).toContain("await page.goto('/named')")
    expect(blocks[2].body).toContain("await page.goto('/arrow')")
  })

  it("reads a test kit's own test beside Playwright's imported under another name", () => {
    const blocks = extractTestBlocks([
      "import { test as base } from '@playwright/test'",
      "import { test } from '@acme/test-kit'",
      "base('from playwright', async ({ page }) => { await page.goto('/p') })",
      "test('from the kit', async ({ page }) => { await page.goto('/k') })",
    ].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(['from playwright', 'from the kit'])
  })

  it("doesn't read another test tool's test as Playwright's", () => {
    const blocks = extractTestBlocks([
      "import { test as base } from '@playwright/test'",
      "import { test } from 'vitest'",
      "base('from playwright', async ({ page }) => { await page.goto('/p') })",
      "test('a unit test', () => { expect(1).toBe(1) })",
    ].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(['from playwright'])
  })

  it('keeps a file of mixed forms in the order written, all twelve', () => {
    const forms = (n: number) =>
      n % 4 === 0 ? `test('t${n}', { tag: '@smoke' }, async ({ page }) => { await page.goto('/${n}') })`
        : n % 4 === 1 ? `test('t${n}', async function ({ page }) { await page.goto('/${n}') })`
          : n % 4 === 2 ? `test.skip('t${n}', async ({ page }) => { await page.goto('/${n}') })`
            : `test('t${n}', async ({ page }) => { await page.goto('/${n}') })`
    const blocks = extractTestBlocks([IMPORT, ...Array.from({ length: 12 }, (_, n) => forms(n))].join('\n'))
    expect(blocks.map(b => b.testName)).toEqual(Array.from({ length: 12 }, (_, n) => `t${n}`))
  })
})

// Unified Test data parameterization rubric. Replaces the retired
// Assertion-data coupling + Input parameterization sections after
// specs moved onto the single readData / data.<key> contract.
describe('DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT — Test data parameterization', () => {
  it('includes the unified "Test data parameterization" rubric section', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('# Test data parameterization')
  })

  it('frames the single readData / data.<key> contract', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain("readData('<testCaseId>')")
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('data.<key>')
  })

  it('names the two parameterization caps on behaviorCorrectness', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('behaviorCorrectness cannot exceed 1')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('behaviorCorrectness cannot exceed 2')
  })

  it('keeps the 2-character verbatim threshold so coincidental matches are not flagged', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toMatch(/at least 2 characters/)
  })

  it('names the credential / triviality / comment carve-outs', () => {
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('Credential values')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('Single-character literals')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('code comment justifying why')
  })

  it('declares the retired helpers forbidden and drops every legacy coupling section', () => {
    // The retired helper names survive ONLY inside the "these are
    // retired" sentence — never as a parameterization shape to emit.
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).toContain('are RETIRED')
    // The retired helper names survive only in the "are RETIRED"
    // sentence — never as a section header or a parameterization shape
    // the spec is told to emit.
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain('# Assertion-data coupling')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain('# Input parameterization on form-fill calls')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain("source='input'")
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain("source='expected-values'")
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain('expected.<columnOrName>')
    expect(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT).not.toContain('inputs.<name>')
  })
})

describe('buildGeneratorJudgeUserPrompt — dataFieldsByTest rendering', () => {
  it('renders the Test data fields block under a test when supplied', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'checkout.spec.ts',
      scriptCode:
        "test('checkout', async ({ page }) => { const data = await readData('tc-1'); await page.getByLabel('Quantity').fill(data.quantity); await expect(page.getByTestId('total')).toHaveText(data.total) })",
      dataFieldsByTest: new Map([
        [
          'checkout',
          {
            plannedDataFields: [
              { key: 'quantity', value: '5', source: 'fill' },
              { key: 'total', value: '$50', source: 'assertion' },
            ],
          },
        ],
      ]),
    })
    expect(out).toContain('## Test data fields')
    expect(out).toContain('`data.quantity`')
    expect(out).toContain('typed into the page (fill)')
    expect(out).toContain('`data.total`')
    expect(out).toContain('checked against the page (assertion)')
    expect(out).toContain('seed "$50"')
  })

  it('renders a file field as data.<key>.path (exempt from the literal match)', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'upload.spec.ts',
      scriptCode: "test('upload', async ({ page }) => {})",
      dataFieldsByTest: new Map([
        ['upload', { plannedDataFields: [{ key: 'doc', source: 'fill', kind: 'file' }] }],
      ]),
    })
    expect(out).toContain('`data.doc.path`')
    expect(out).toContain('a file to upload')
  })

  it('omits the Test data fields block when none is supplied', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode: "test('x', async () => {})",
    })
    expect(out).not.toContain('Test data fields')
  })

  it('renders a field with no recorded seed value without a seed clause', () => {
    const out = buildGeneratorJudgeUserPrompt({
      scriptName: 'x.spec.ts',
      scriptCode: "test('x', async () => {})",
      dataFieldsByTest: new Map([
        ['x', { plannedDataFields: [{ key: 'city', source: 'fill' }] }],
      ]),
    })
    expect(out).toContain('`data.city`')
    expect(out).not.toContain('seed ')
  })
})
