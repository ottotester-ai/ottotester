/**
 * A test made from a team's own, from its proposed test to its script and a
 * heal of it (`keptChecks.ts`): the plan points at results by number, the
 * script has each as a step titled with its words, and where the team's code
 * is known its assertion is that code's.
 */
import { describe, expect, it } from 'vitest'
import type { TypedAssertion } from '@server/db/models/mcpStep.js'
import type { PlaywrightPlanTest } from '@server/domain/testPlans/types.js'
import {
  checkStepsGone, checksMadeSometimes, dataValuesOf, hasCheckSteps, healCheckProblems, inProposedSteps, keptTestOfProposed, keptTestOfSaved, keptTestProblems, keptTestProblemsMessage, proposedStepsOf, scriptCheckProblems, sourceChecksOf, withKeptChecks,
} from '../keptChecks.js'

const words = (text: string): TypedAssertion => ({ kind: 'freeform', text })
/** A saved test whose one check is these words, with the team's code. */
const kept = (...checks: Array<[text: string, code?: string]>) => keptTestOfSaved({
  name: 'T',
  mcpSteps: [{ expect: checks.map(([text]) => words(text)) }],
  sourceChecks: checks.flatMap(([text, code]) => (code === undefined ? [] : [{ words: text, code }])),
})
const step = (title: string, body: string) => `  await test.step(${JSON.stringify(title)}, async () => {\n    ${body}\n  })`
const script = (...lines: string[]) => `import { test, expect } from '@playwright/test'\ntest('T', async ({ page }) => {\n${lines.join('\n')}\n})\n`
/** What is wrong with a script whose one step checks `made`, where the
 * team's code is `team`. */
const against = (team: string, made: string, data?: Parameters<typeof dataValuesOf>[0], appAddresses?: Array<string | undefined>) =>
  scriptCheckProblems(kept(['C', team]), script(step('C', made)), { data: dataValuesOf(data), appAddresses })

describe('what a test keeps', () => {
  const proposed = {
    name: 'T',
    steps: [
      { perform: 'a', expect: [{ kind: 'freeform', description: 'the box is checked' }, { kind: 'freeform', description: ' Two chips show ' }] },
      { expect: [{ kind: 'freeform', description: 'Two chips show' }, { kind: 'freeform', description: 'Mine now' }] },
    ],
    sourceTest: {
      file: 'a.spec.ts',
      checks: [
        { words: 'the box is checked', code: 'expect(box).toBeChecked()', check: { kind: 'checked', target: 'the box', value: true } as TypedAssertion },
        { words: 'Two chips show', code: 'first' },
        { words: 'Two chips show', code: 'second' },
        { words: 'Was theirs', code: 'third' },
      ],
    },
  }

  it('is the proposed test\'s results, numbered, each with its typed check and its code, and a person\'s own words without', () => {
    expect(keptTestOfProposed(proposed)).toEqual({
      name: 'T',
      checks: [
        { key: '1', words: 'the box is checked', clause: { kind: 'checked', target: 'the box', value: true }, code: 'await expect(box).toBeChecked()' },
        { key: '2', words: 'Two chips show', clause: words('Two chips show'), code: 'first' },
        { key: '3', words: 'Two chips show', clause: words('Two chips show'), code: 'second' },
        { key: '4', words: 'Mine now', clause: words('Mine now') },
      ],
    })
    expect(keptTestOfProposed({ ...proposed, sourceTest: { signsIn: false } })).toMatchObject({ signsIn: false, checks: [{ clause: words('the box is checked') }, {}, {}, {}] })
    expect(keptTestOfProposed({ name: 'Bare' })).toEqual({ name: 'Bare', checks: [] })
  })

  it('is a saved test as it stands: a check a person changed has no code', () => {
    const saved = keptTestOfSaved({
      name: 'T', role: 'Admin',
      mcpSteps: [{ expect: [{ kind: 'text_equals', target: 'the toast', value: 'Saved' }] }, { expect: [words('The row is there, as I changed it')] }],
      sourceChecks: [{ words: 'the toast has text "Saved"', code: 'a' }, { words: 'The row is there', code: 'b' }],
    })
    expect(saved.checks.map(c => [c.key, c.words, c.code])).toEqual([['1', 'the toast has text "Saved"', 'a'], ['2', 'The row is there, as I changed it', undefined]])
    expect(saved.signsIn).toBe(true)
    expect(keptTestOfSaved({ name: 'T' })).toEqual({ name: 'T', checks: [], signsIn: false })
    expect(keptTestOfSaved({ name: 'T', role: '  ' }).signsIn).toBe(false)
  })
})

describe('the plan', () => {
  const of = keptTestOfProposed({ name: 'T', steps: [{ expect: [{ description: 'One' }, { description: 'Two' }] }], sourceTest: { checks: [{ words: 'Two', code: 'expect(two).toBeVisible()' }] } })
  const test = (steps: Array<{ checks?: unknown; expect?: unknown; perform?: string }>, extra: object = {}) => ({ name: 'T', file: 'a', steps: steps.map(s => ({ expect: [], ...s })), ...extra }) as unknown as PlaywrightPlanTest
  const problems = (t: PlaywrightPlanTest, signsIn = false, keeps = of) =>
    keptTestProblems({ suites: [{ name: 's', tests: [t] }] }, name => (name === 'T' ? keeps : undefined), () => signsIn).flatMap(p => p.problems)

  it.each([
    ['each once, in order', [{ checks: [1] }, { checks: [2] }]],
    ['in one step', [{ checks: [2, 1] }]],
    ['one on three steps, and a step with none between', [{ checks: [1] }, {}, { checks: [1] }, { checks: [] }, { checks: [1, 2] }]],
    ['numbers sent as text', [{ checks: ['1', ' 2'] }]],
    ['a step with no list of checks to write', [{ perform: 'Open', expect: undefined }, { checks: [1, 2] }]],
  ])('takes a plan with every result %s', (_, steps) => {
    expect(problems(test(steps))).toEqual([])
  })

  it.each([
    ['a result no step has', [{ checks: [1] }], ['no step checks result 2, "Two"']],
    ['a number it lacks', [{ checks: [1, 2, 3] }], ['step 1 checks result 3, and there is no such result']],
    ['a number that is no number', [{ checks: [1, 2, 'x'] }], ['step 1 checks result x, and there is no such result']],
    ['a check of its own', [{ checks: [1, 2], expect: [words('Own'), 'as text', { kind: 'odd' }] }], ['step 1 adds a check of its own, "Own"', 'step 1 adds a check of its own, "as text"', 'step 1 adds a check of its own, "{"kind":"odd"}"']],
    ['a step after the last', [{ checks: [1, 2] }, { perform: 'Log out' }, {}], ['step 2 comes after its last check, "Log out"', 'step 3 comes after its last check, ""']],
    ['nothing at all', [{ perform: 'Open' }], ['no step checks result 1, "One"', 'no step checks result 2, "Two"']],
  ])('finds %s', (_, steps, said) => {
    expect(problems(test(steps))).toEqual(said)
  })

  it('finds a cleanup, and lets be one it only says there is none of', () => {
    expect(problems(test([{ checks: [1, 2] }], { cleanupSteps: [{ perform: 'Delete' }] }))).toEqual(['it adds cleanup steps'])
    expect(problems(test([{ checks: [1, 2] }], { cleanupSteps: [], noCleanupReason: 'none' }))).toEqual([])
  })

  it('compares the sign-in only when the source says', () => {
    const right = test([{ checks: [1, 2] }])
    expect(problems(right, true, { ...of, signsIn: true })).toEqual([])
    expect(problems(right, false, { ...of, signsIn: false })).toEqual([])
    expect(problems(right, false, { ...of, signsIn: true })).toEqual(["it isn't signed in, and the test it is made from is"])
    expect(problems(right, true, { ...of, signsIn: false })).toEqual(['it signs in, and the test it is made from runs signed out'])
    expect([problems(right, true), problems(right, false)]).toEqual([[], []])
  })

  it('leaves a test that is made from none alone, and one with no results to its steps', () => {
    expect(problems({ ...test([{ expect: [words('Own')] }]), name: 'Other' })).toEqual([])
    expect(problems(test([{ perform: 'Open' }]), false, { name: 'T', checks: [] })).toEqual([])
  })

  it('reads one sent with no steps', () => {
    const none = { name: 'T', file: 'a' } as unknown as PlaywrightPlanTest
    expect(problems(none)).toEqual(['no step checks result 1, "One"', 'no step checks result 2, "Two"'])
    expect(withKeptChecks(none, { name: 'T', checks: [] })).toEqual({ test: { name: 'T', file: 'a', keepsAllChecks: true, steps: [] }, sources: [] })
  })

  it('is filled with the kept checks, and their code goes with the words they are saved with', () => {
    const filled = withKeptChecks(test([{ checks: [] }, { checks: [2, '2', 1], perform: 'p', expect: [words('gone')] }]), of)
    expect(filled.test.keepsAllChecks).toBe(true)
    expect(filled.test.steps).toEqual([{ expect: [] }, { perform: 'p', expect: [words('Two'), words('One')] }])
    expect(filled.sources).toEqual([{ code: 'await expect(two).toBeVisible()' }, undefined])
    // The save may word an address differently.
    expect(sourceChecksOf([{ expect: [] }, { expect: [words('Two, as saved'), words('One')] }], filled.sources)).toEqual([{ words: 'Two, as saved', code: 'await expect(two).toBeVisible()' }])
    expect(sourceChecksOf([{ expect: [words('One')] }], [])).toEqual([])
  })

  it("has only the data its steps type or pick: a value only a check names is the team's", () => {
    const fields = [
      { key: 'term', value: 'grants', source: 'fill' }, { key: 'status', value: 'closed', source: 'assertion' },
      { key: 'made', value: '7', source: 'assertion', from: { stateId: 's', key: 'id' } }, { key: 'id', source: 'handOn' }, { key: 'later', source: 'assertion' },
    ]
    const filled = withKeptChecks(test([{ checks: [1, 2] }], { plannedDataFields: fields }), of).test
    expect(filled.plannedDataFields?.map(f => f.key)).toEqual(['term', 'made', 'id'])
    expect(withKeptChecks(test([{ checks: [1, 2] }], { plannedDataFields: 'as text' }), of).test.plannedDataFields).toBe('as text')
    expect('plannedDataFields' in withKeptChecks(test([{ checks: [1, 2] }]), of).test).toBe(false)
  })

  it('carries whether the check always runs, from the proposed test to the plan and the saved test', () => {
    const from = keptTestOfProposed({
      name: 'T', steps: [{ expect: [{ description: 'A' }, { description: 'B' }, { description: 'C' }] }],
      sourceTest: { checks: [{ words: 'A', code: 'a', runs: 'always' }, { words: 'B', code: 'b', runs: 'sometimes' }, { words: 'C', code: 'c' }] },
    })
    expect(from.checks.map(c => c.runs)).toEqual(['always', 'sometimes', undefined])
    const filled = withKeptChecks(test([{ checks: [2, 1, 3] }]), from)
    expect(filled.sources).toEqual([{ code: 'b', runs: 'sometimes' }, { code: 'a', runs: 'always' }, { code: 'c' }])
    const sourceChecks = sourceChecksOf([{ expect: [words('B'), words('A'), words('C')] }], filled.sources)
    expect(sourceChecks).toEqual([{ words: 'B', code: 'b', runs: 'sometimes' }, { words: 'A', code: 'a', runs: 'always' }, { words: 'C', code: 'c' }])
    expect(keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [words('A'), words('C')] }], sourceChecks }).checks.map(c => c.runs)).toEqual(['always', undefined])
  })
})

describe('the script', () => {
  const visible = 'await expect(page.getByRole(\'list\')).toBeVisible()'
  const two = kept(['The list shows'], ['The count says 3'])

  it('is right with a step for each check, titled with its words, whatever else the step does', () => {
    expect(scriptCheckProblems(two, script(
      "  await test.step('Open it', async () => { await page.goto('/') })",
      step('The list  shows ', visible),
      step('Other', `await page.click('a')\n    ${step('The count says 3', visible)}`),
    ))).toEqual([])
  })

  it('reads a title however it is quoted, or named', () => {
    expect(scriptCheckProblems(kept(['Says "a" \'b\'']), script(`  const t = 'Says "a" \\'b\\''\n  await test.step(t, async () => { ${visible} })`))).toEqual([])
    expect(scriptCheckProblems(kept(['Says "a"']), script(`  await test.step(\`Says "a"\`, async () => { ${visible} })`))).toEqual([])
  })

  it.each([
    ['as it is', '"The address matches \\"/search(\\\\?|$)\\"."'],
    ['with its escape lost', "'The address matches \"/search(\\?|$)\".'"],
    ['with one escape more', "'The address matches \"/search(\\\\\\\\?|$)\".'"],
    ['in other quote marks', "'The address matches \u201c/search(\\\\?|$)\u201d.'"],
  ])('finds the step of a title written %s', (_, title) => {
    const t = kept(['The address matches "/search(\\?|$)".', 'expect(x).toBeVisible()'])
    const s = script(`  await test.step(${title}, async () => { await expect(x).toBeVisible() })`)
    expect(scriptCheckProblems(t, s)).toEqual([])
    expect(hasCheckSteps(t, s)).toBe(true)
    expect(checkStepsGone([words('The address matches "/search(\\?|$)".')], s, script())).toEqual({ had: [words('The address matches "/search(\\?|$)".')], gone: ['The address matches "/search(\\?|$)".'] })
    expect(scriptCheckProblems(t, s.replace('toBeVisible', 'toBeEnabled'))).toEqual([expect.stringContaining('the step "The address matches "/search(\\?|$)"." isn\'t the team\'s check')])
    expect(healCheckProblems(t, s, s.replace('toBeVisible', 'toBeEnabled'))).toHaveLength(1)
  })

  it('finds the step of a wait, and of a pattern, whatever the marks of its title', () => {
    const waits = kept(['The “done” page', "page.waitForURL('/done')"])
    const s = script(`  await test.step('The "done" page', async () => { await page.waitForURL('/done') })`)
    expect(scriptCheckProblems(waits, s)).toEqual([])
    expect(hasCheckSteps(waits, s)).toBe(true)
    expect(healCheckProblems(waits, s, s.replace("'/done')", "'/other')"))).toHaveLength(1)
    const looks = kept(['The “count” shows', 'expect(page.getByText(/^\\d+ Results$/)).toBeVisible()'])
    const found = script(`  await test.step('The "count" shows', async () => { await expect(page.getByText('7 Results')).toBeVisible() })`)
    expect(healCheckProblems(looks, found, found.replace('7 Results', '8 Results'))).toEqual([])
    expect(healCheckProblems(looks, found, found.replace('7 Results', 'Results'))).toHaveLength(1)
  })

  it('reads a title whose escape is a character of its own', () => {
    for (const [said, title] of [['matches \\bis required\\b', "'matches \\bis required\\b'"], ['matches \\f\\v\\0', "'matches \\f\\v\\0'"]] as const) {
      expect(scriptCheckProblems(kept([said]), script(`  await test.step(${title}, async () => { ${visible} })`))).toEqual([])
    }
  })

  it('tells titles apart by anything else, and says one as the script has it', () => {
    const at = (title: string) => scriptCheckProblems(kept(['The page 1 button']), script(`  await test.step(${title}, async () => { ${visible} })`))
    expect(at("'The page 2 button'")).toHaveLength(2)
    expect(at("'The \u201cpage\u201d \\\\d button'")).toEqual(['no step is titled "The page 1 button"', expect.stringContaining('the step "The \u201cpage\u201d \\d button" asserts')])
    // Two that differ only in those are two of the same words.
    expect(scriptCheckProblems(kept(['a "b"'], ["a 'b'"]), script(step('a "b"', visible)))).toEqual(['the step "a \'b\'" has no assertion, or the script has fewer of it than the plan'])
  })

  it('names a step by its code when its title differs each run, and says to write the words', () => {
    expect(scriptCheckProblems(kept(), script(`  await test.step(\`Find ${'${data.q}'}\`, async () => { ${visible} })`))).toEqual([
      'the check can\'t read the title of the step "`Find ${data.q}`": its title must be the check\'s words, written at the test.step call or passed straight to it',
    ])
  })

  it('refuses a check with no step, one with no assertion, and an assertion that is not a check', () => {
    expect(scriptCheckProblems(two, script(step('The list shows', "await page.click('a')"), step('Extra', visible), `  ${visible}`))).toEqual([
      'the step "The list shows" has no assertion',
      'no step is titled "The count says 3"',
      "the step \"Extra\" asserts expect(page.getByRole('list')).toBeVisible(), and no check has that title",
      "expect(page.getByRole('list')).toBeVisible() is in no check's step",
    ])
  })

  it.each([
    ['in a catch', `${visible}.catch(() => {})`],
    ['in a try', `try { ${visible} } catch {}`],
    ['with a second then', `${visible}.then(() => true, () => false)`],
    ['of the address, in a catch', "await expectUrl(page, { matches: /a/ }).catch(() => {})"],
    ['of a number, in a catch', "await expectNumber(() => read(), 'equals', 3).catch(() => {})"],
    ['of an order, in a catch', "await expectSorted(page.getByRole('cell'), { by: 'text', direction: 'ascending' }).catch(() => {})"],
    ['in Promise.allSettled', "await Promise.allSettled([expect(page.getByRole('list')).toBeVisible()])"],
    ['in Promise.any', "await Promise.any([expect(page.getByRole('list')).toBeVisible()])"],
    ['in Promise.race', "await Promise.race([expect(page.getByRole('list')).toBeVisible(), done])"],
    ['in a comment', `// ${visible}`],
    ['in a string', `console.log("expect(x).toBeVisible()")`],
    ['only a wait', "await page.getByRole('list').waitFor()"],
    ['only a throw', 'if (!ok) throw new Error()'],
  ])('takes an assertion %s for none', (_, body) => {
    expect(scriptCheckProblems(kept(['C']), script(step('C', body)))).toEqual([expect.stringMatching(/^the step "C" has no assertion(?: that fails the test)?$/)])
    // Nor for one that is added.
    expect(scriptCheckProblems(kept(), script(`  ${body}`))).toEqual([])
    expect(scriptCheckProblems(kept(), script(step('Wait for it', body)))).toEqual([])
  })

  it.each([
    ['expect', visible],
    ['expect.soft', "await expect.soft(page.getByRole('list')).toBeVisible()"],
    ['expect.poll', "await expect.poll(() => page.title()).toBe('a')"],
    ['an alias of it', "const e = expect.configure({ timeout: 1 })\n    await e(page).toHaveTitle('a')"],
    ['expectUrl', "await expectUrl(page, { matches: /a/ })"],
    ['expectNumber', "await expectNumber(() => readNumber(x, 'shown'), 'equals', 3)"],
    ['expectSorted', "await expectSorted(page.getByRole('cell'), { by: 'text', direction: 'ascending' })"],
    ['one with a then', `${visible}.then(() => true)`],
    ['one of several', "await Promise.all([expect(page.getByRole('list')).toBeVisible()])"],
    ['a check tried again', `await expect(async () => { ${visible} }).toPass()`],
    ['some code tried again', 'await expect(async () => { await x() }).toPass()'],
    ['a check of some code throwing', 'await expect(async () => { await x() }).not.toPass()'],
  ])('counts %s as one', (_, body) => {
    expect(scriptCheckProblems(kept(['C']), script(step('C', body)))).toEqual([])
    expect(scriptCheckProblems(kept(), script(`  ${body}`))).toHaveLength(1)
  })

  const inFunction = (fn: string, body: string, team?: string, extra = '') => scriptCheckProblems(kept(['C', team]), `${fn}\n${script(step('C', body), extra)}`)

  it.each([
    ['a function', `async function look(page) { ${visible} }`, 'await look(page)'],
    ['a const', `const look = async (page) => { ${visible} }`, 'await look(page)'],
    ['a function expression', `const look = async function (page) { ${visible} }`, 'await (look)(page)'],
    ['one written in the step', '', `const look = async () => { ${visible} }\n    await look()`],
    ['one that another calls', `const look = async (page) => { ${visible} }\nconst all = async (page) => { await look(page) }`, 'await all(page)'],
    ['one handed to another', `const twice = async (fn) => { await fn(); await fn() }`, `await twice(async () => { ${visible} })`],
    ['one handed to another by name', `const look = async () => { ${visible} }\nconst twice = async (fn) => { await fn() }`, 'await twice(look)'],
    ['one handed on', `const once = async (fn) => { await fn() }\nconst twice = async (fn) => { await once(fn) }`, `await twice(async () => { ${visible} })`],
    ['one polled', `const read = async (page) => { ${visible} }`, 'await expect(async () => { await read(page) }).toPass()'],
    ['one tried again', `const look = async () => { ${visible} }`, 'await expect(look).toPass()'],
    ['one in a list of them', `const look = async () => { ${visible} }`, 'await Promise.all([look(), look()])'],
    ['one done after something', `const look = async () => { ${visible} }`, 'await ready().then(look)'],
    ['one a list is handed to', `const look = async () => { ${visible} }`, "await Promise.all(['a'].map(look))"],
    ['one that calls itself', `async function look(page) { ${visible}; if (more) await look(page) }`, 'await look(page)'],
    ['one with another form of it', `function look(page): Promise<void>\nasync function look(page) { ${visible} }`, 'await look(page)'],
    ['one in brackets', `const look = (async (page) => { ${visible} }) as (page: Page) => Promise<void>`, 'await look(page)'],
    ['one written twice as a name', `async function look(page) { ${visible} }\nfunction other(look: string) { return look }`, 'await look(page)'],
  ])('counts an assertion in a function of the script, %s, in the step that uses it', (_, fn, body) => {
    expect(inFunction(fn, body, 'expect(x).toBeVisible()')).toEqual([])
    expect(inFunction(fn, body, 'expect(x).toBeEnabled()')).toEqual([expect.stringContaining("isn't the team's check")])
    // The same function outside a check's step, or nothing that uses it.
    if (fn) expect(scriptCheckProblems(kept(), `${fn}\n${script(`  ${body}`)}`).length).toBeGreaterThan(0)
  })

  it.each([
    ['await look'], ['void look'], ['const again = look'], ['run([look])'], ['run({ look })'], ['run(look)'], ['console.log(look)'], ['expect(look).toBeDefined()'],
    ['const noop = async (fn) => {}\n    await noop(look)'], ['const noop = async (fn) => { void fn }\n    await noop(look)'], ['look.name'], ['page.look()'],
  ])('takes none from a function that is only named: %s', (body) => {
    const fn = `const look = async () => { ${visible} }`
    const found = inFunction(fn, body, 'expect(x).toBeVisible()')
    expect(found).toContainEqual("expect(page.getByRole('list')).toBeVisible() is in no check's step")
    expect(healCheckProblems(kept(['C']), `${fn}\n${script(step('C', 'await look()'))}`, `${fn}\n${script(step('C', body))}`).length).toBeGreaterThan(0)
  })

  it('reads one that is polled, and takes code tried again for an assertion when it only names one', () => {
    const fn = `const look = async () => { ${visible} }`
    expect(inFunction(fn, 'await expect.poll(look).toBe(1)')).toEqual([])
    expect(inFunction(fn, 'await expect(async () => { void look; await x() }).toPass()')).toEqual([expect.stringContaining("is in no check's step")])
  })

  it('takes none from one written for a function that never calls it', () => {
    const found = inFunction('const noop = async (fn) => {}', `await noop(async () => { ${visible} })`)
    expect(found).toEqual(['the step "C" has no assertion', "expect(page.getByRole('list')).toBeVisible() is in no check's step"])
  })

  it.each([
    ['a value', 'const has = async (box, text) => { await expect(box).toHaveValue(text) }', "await has(page.getByLabel('A'), 'a')"],
    ['a value by name', 'const has = async (box, text) => { await expect(box).toHaveValue(text) }', "const a = 'a'\n    await has(page.getByLabel('A'), a)"],
    ['a value through two', 'const has = async (box, text) => { await expect(box).toHaveValue(text) }\nconst first = async (page, t) => { await has(page.locator("a"), t) }', "await first(page, 'a')"],
    ['a value it has when none is given', "const has = async (box, text = 'a') => { await expect(box).toHaveValue(text) }", "await has(page.getByLabel('A'))"],
    ['a data field', 'const has = async (box, text) => { await expect(box).toHaveValue(text) }', "await has(page.getByLabel('A'), data.a)"],
  ])('reads what the call gives the function: %s', (_, fn, body) => {
    const at = (b: string) => scriptCheckProblems(kept(['C', "expect(x).toHaveValue('a')"]), `${fn}\n${script(step('C', b))}`, { data: new Map([['a', 'a'], ['b', 'b']]) })
    expect(at(body)).toEqual([])
    if (/'a'\)|data\.a/.test(body)) expect(at(body.replace("'a')", "'b')").replace('data.a', 'data.b'))).toHaveLength(1)
  })

  it('takes nothing from a call that spreads what it gives, or leaves it out', () => {
    const rest = 'const has = async (box, ...texts) => { await expect(box).toHaveValue(texts) }'
    const fn = "const has = async (box, text) => { await expect(box).toHaveValue(text) }"
    const dflt = "const has = async (box, text = 'a') => { await expect(box).toHaveValue(text) }"
    for (const [code, body] of [[rest, "await has(x, 'a')"], [fn, 'await has(...given)'], [fn, "await has(...given, 'a')"], [fn, 'await has(x)'], [dflt, 'await has(...given)']] as const) {
      expect(inFunction(code, body, "expect(x).toHaveValue('a')")).toEqual([expect.stringContaining("isn't the team's check")])
    }
  })

  it('reads a function once for each step that uses it, as surely as the step does', () => {
    const fn = `const look = async (page) => { ${visible} }`
    const two = kept(['A', 'expect(x).toBeVisible()'], ['B', 'expect(x).toBeVisible()'])
    expect(scriptCheckProblems(two, `${fn}\n${script(step('A', 'await look(page)'), step('B', 'await look(page)'))}`)).toEqual([])
    expect(scriptCheckProblems(two, `${fn}\n${script(step('A', 'await look(page)'), step('B', 'await page.click("a")'))}`)).toEqual(['the step "B" has no assertion'])
    for (const body of ['await look(page).catch(() => {})', 'try { await look(page) } catch {}', 'await Promise.allSettled([look(page)])']) {
      expect(inFunction(fn, body)).toEqual(['the step "C" has no assertion that fails the test'])
    }
    expect(inFunction(`const look = async (page) => { try { ${visible} } catch {} }`, 'await look(page)')).toEqual(['the step "C" has no assertion that fails the test'])
  })

  it('reads a step in a function where the function is used', () => {
    const fn = `const check = async (title, body) => { await test.step(title, body) }\nconst all = async (page) => {\n${step('B', visible)}\n}`
    const s = `${fn}\n${script(`  await check('A', async () => { ${visible} })`, '  await all(page)')}`
    expect(scriptCheckProblems(kept(['A'], ['B']), s)).toEqual([])
    expect(scriptCheckProblems(kept(['A'], ['B'], ['B']), s)).toHaveLength(1)
    expect(scriptCheckProblems(kept(['A'], ['B'], ['B']), s.replace('await all(page)', 'await all(page); await all(page)'))).toEqual([])
    expect(scriptCheckProblems(kept(['A'], ['B'], ['B']), s.replace('await all(page)', 'for (const a of b) await all(page)'))).toEqual([])
    const named = `const look = async () => { ${visible} }\n${script("  await test.step('A', look)")}`
    expect(scriptCheckProblems(kept(['A']), named)).toEqual([])
  })

  it('holds a wait and a throw in one to the step that uses it', () => {
    const fn = "const gone = async (page) => { await page.waitForURL('/done') }\nconst must = (ok) => { if (!ok) throw new Error('no') }"
    for (const body of ['await gone(page)', 'must(ok)']) {
      expect(inFunction(fn, body, "page.waitForURL('/done')")).toEqual([])
      expect(inFunction(fn, body, 'expect(x).toBeVisible()')).toEqual(['the step "C" has no assertion'])
    }
  })

  it('holds a heal to what a function of the script asserts', () => {
    const s = `const look = async (page) => { ${visible} }\n${script(step('C', 'await look(page)'))}`
    const t = kept(['C', 'expect(x).toBeVisible()'])
    expect(healCheckProblems(t, s, s.replace("getByRole('list')", "getByRole('grid')"))).toEqual([])
    expect(healCheckProblems(t, s, s.replace('toBeVisible', 'toBeAttached'))).toHaveLength(1)
    expect(healCheckProblems(t, s, s.replace("    await look(page)", ''))).toHaveLength(2)
    expect(healCheckProblems(t, s, s.replace("    await look(page)", '    if (late) await look(page)'))).toHaveLength(1)
    expect(healCheckProblems(t, s, script(step('C', visible)))).toEqual([])
  })

  it('holds a heal to settings it can\'t read, as they are', () => {
    const s = script(step('C', 'await expect(x).toBeVisible(given)'))
    const t = kept(['C'])
    expect(healCheckProblems(t, s, s.replace('(x)', '(y)'))).toEqual([])
    expect(healCheckProblems(t, s, s.replace('given', 'other'))).toHaveLength(1)
    expect(healCheckProblems(t, s, s.replace('given', ''))).toHaveLength(1)
    expect(healCheckProblems(t, s.replace('given', ''), s)).toHaveLength(1)
  })

  it('counts an assertion in a function nothing uses, and in a hook, as outside the steps', () => {
    const own = (code: string) => scriptCheckProblems(kept(['C']), `${code}\n${script(step('C', visible))}`)
    expect(own(`async function look(page) { ${visible} }`)).toEqual(["expect(page.getByRole('list')).toBeVisible() is in no check's step"])
    expect(own(`const look = async (page) => { const inner = async () => { ${visible} } }`)).toHaveLength(1)
    expect(inFunction('', `const look = async () => { ${visible} }\n    ${visible}`)).toHaveLength(1)
    expect(inFunction(`let look = async () => { ${visible} }`, 'await look()')).toHaveLength(2)
    expect(own('function look(page): void')).toEqual([])
    expect(own(`test.beforeEach(async ({ page }) => { ${visible} })`)).toHaveLength(1)
    const hook = `test.afterEach(async ({ page }) => { ${visible} })\n${script(step('C', visible))}`
    expect(scriptCheckProblems(kept(['C']), hook)).toHaveLength(1)
    // Its own cleanup checks that the record is gone.
    expect(scriptCheckProblems(kept(['C']), hook, { cleanup: true })).toEqual([])
    const gone = `const gone = async ({ page }) => { await test.step('Remove it', async () => { ${visible} }); ${visible} }\n`
    for (const uses of ['test.afterEach(gone)', 'test.afterEach(async ({ page }) => { await gone({ page }) })', "test.afterEach(async ({ page }) => { await test.step('Remove it', gone) })"]) {
      const s = `${gone}${uses}\n${script(step('C', visible))}`
      expect(scriptCheckProblems(kept(['C']), s, { cleanup: true })).toEqual([])
      expect(scriptCheckProblems(kept(['C']), s).length).toBeGreaterThan(0)
      // The test's own use of it is the test's.
      expect(scriptCheckProblems(kept(['C']), s.replace("await test.step(\"C\"", 'await gone({ page })\n  await test.step("C"'), { cleanup: true }).length).toBeGreaterThan(0)
    }
  })

  it('wants a step for each check of the same words, or one in a loop', () => {
    const twice = kept(['The list shows'], ['The list shows'])
    const one = step('The list shows', visible)
    expect(scriptCheckProblems(twice, script(one, one))).toEqual([])
    expect(scriptCheckProblems(twice, script(one, one, one))).toEqual([])
    expect(scriptCheckProblems(twice, script(one))).toEqual(['the step "The list shows" has no assertion, or the script has fewer of it than the plan'])
    for (const loop of ['for (const t of tabs) {', 'for (let i = 0; i < 2; i++) {', 'while (more) {', 'do {', 'for (const i in x) {']) {
      expect(scriptCheckProblems(twice, script(loop, one, loop === 'do {' ? '} while (more)' : '}'))).toEqual([])
    }
    expect(scriptCheckProblems(twice, script('  tabs.forEach(async () => {', one, '  })'))).toEqual([])
  })

  it('wants no step for a number that is only saved, nor for "The steps finish without an error"', () => {
    const t = keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [{ kind: 'number_saved', target: 'the total', measure: 'shown', name: 'n' }, words('The steps finish without an error')] }] })
    expect(scriptCheckProblems(t, script("  await page.goto('/')"))).toEqual([])
    expect(scriptCheckProblems(t, script(step('The steps finish without an error', visible)))).toHaveLength(1)
  })

  it('takes a wait or a throw for a check whose code is one, and an assertion too', () => {
    for (const code of ["await page.waitForURL('/done')", "throw new Error('no')", 'assert(x)']) {
      for (const body of ["await page.waitForURL('/done')", "if (!x) throw new Error('no')", visible]) {
        expect(against(code, body)).toEqual([])
      }
      expect(against(code, "await page.click('a')")).toEqual(['the step "C" has no assertion'])
      expect(against(code, 'assert(ok)')).toEqual([])
      expect(against(code, 'assert.equal(a, b)')).toEqual([])
    }
    expect(against('expect(total).toBe(3)', "await page.waitForURL('/done')")).toEqual(['the step "C" has no assertion'])
  })
})

// A script that names its steps in the team's helper.
describe('the script, with a helper that names its step', () => {
  const visible = "await expect(page.getByRole('list')).toBeVisible()"
  const sorted = kept(['The first row is the lowest'])
  const sortAndCheck = (params: string, title: string) =>
    `async function sortAndCheck(page: Page, ${params}) {\n  await test.step(${title}, async () => { ${visible} })\n}\n`
  const sorting = (call: string, head = '') => sortAndCheck('options: { minTitle?: string }', 'options.minTitle!') + script(`${head}  await sortAndCheck(page, ${call})`)

  it('reads a title held in a const, or in options held in one', () => {
    expect(scriptCheckProblems(sorted, sorting("{ minTitle: 'The first row is the lowest' }"))).toEqual([])
    expect(scriptCheckProblems(sorted, sorting('options', "  const options = { minTitle: 'The first row is the lowest' }\n"))).toEqual([])
    expect(scriptCheckProblems(sorted, `const TITLE = 'The first row is the lowest'\n${sorting('options', '  const options = { minTitle: TITLE }\n')}`)).toEqual([])
    expect(scriptCheckProblems(sorted, `const TITLE = 'The first row is the lowest'\n${sortAndCheck('title: string', 'title')}${script('  await sortAndCheck(page, TITLE)')}`)).toEqual([])
  })

  it("tells a step whose title it can't read what to write, and still says which check is missing", () => {
    const unread = (said: string) => [
      'no step is titled "The first row is the lowest"',
      `the check can't read the title of the step "${said}": its title must be the check's words, written at the test.step call or passed straight to it`,
    ]
    const destructured = sortAndCheck('{ minTitle }: { minTitle?: string }', 'minTitle!') + script("  await sortAndCheck(page, { minTitle: 'The first row is the lowest' })")
    expect(scriptCheckProblems(sorted, destructured)).toEqual(unread('minTitle!'))
    const method = `class Grid {\n  constructor(private page: Page) {}\n  async sortAndCheck(options: { minTitle?: string }) {\n    await test.step(options.minTitle!, async () => { await expect(this.page.getByRole('list')).toBeVisible() })\n  }\n}\n`
    expect(scriptCheckProblems(sorted, method + script("  await new Grid(page).sortAndCheck({ minTitle: 'The first row is the lowest' })"))).toEqual(unread('options.minTitle!'))
    // The same script, its title written at the call.
    expect(scriptCheckProblems(sorted, method.replace('options.minTitle!', "'The first row is the lowest'") + script('  await new Grid(page).sortAndCheck({})'))).toEqual([])
  })

  it('reads steps the same way in a heal', () => {
    const s = sorting('options', "  const options = { minTitle: 'The first row is the lowest' }\n")
    expect(hasCheckSteps(sorted, s)).toBe(true)
    expect(healCheckProblems(sorted, s, s)).toEqual([])
    expect(healCheckProblems(sorted, s, s.replace("{ minTitle: 'The first row is the lowest' }", "{ minTitle: 'Another' }"))).toEqual([
      expect.stringMatching(/^the step "The first row is the lowest" asserts .*, and the edit takes that away$/),
      expect.stringMatching(/^the step "Another" asserts .*, which the edit adds$/),
    ])
  })
})

// A script shaped as a real run's was, from its refusals and the team's own
// code, with the app's own words left out: a helper the writer gave titles
// of its own to.
describe('the shape of a script a real run refused', () => {
  const sorted = kept(['Enough rows can be checked'], ['The address has the sort'])
  const sorting = (rowsTitle: string, urlTitle: string) => [
    'function expectRowsSorted(rows: number[], options: { minVerifiable?: number; minVerifiableStepTitle?: string } = {}) {',
    `  return test.step(${rowsTitle}, async () => {`,
    '    expect(rows.length).toBeGreaterThanOrEqual(options.minVerifiable ?? 2)',
    '  })',
    '}',
    'async function expectSortInUrl(page: Page, value: string, urlCheckStepTitle: string) {',
    `  await test.step(${urlTitle}, async () => { expect(new URL(page.url()).searchParams.get('sort')).toBe(value) })`,
    '}',
    script(
      '  const rows = await readRows(page)',
      '  await expectRowsSorted(rows, { minVerifiable: 2 })',
      '  for (const sortCase of await sortCasesOn(page)) await expectSortInUrl(page, sortCase.value, sortCase.title)',
    ),
  ].join('\n')

  it("tells a helper's step titled by a default the call leaves out, or by its own parameter, what to write", () => {
    const unread = (said: string) => `the check can't read the title of the step "${said}": its title must be the check's words, written at the test.step call or passed straight to it`
    expect(scriptCheckProblems(sorted, sorting("options.minVerifiableStepTitle ?? 'Enough rows can be checked'", 'urlCheckStepTitle'))).toEqual([
      'no step is titled "Enough rows can be checked"',
      'no step is titled "The address has the sort"',
      unread("options.minVerifiableStepTitle ?? 'Enough rows can be checked'"),
      unread('urlCheckStepTitle'),
    ])
  })

  it('passes the same script with its titles written at the call', () => {
    expect(scriptCheckProblems(sorted, sorting("'Enough rows can be checked'", "'The address has the sort'"))).toEqual([])
  })
})

describe("the script against the team's code", () => {
  it.each([
    ['the same', "expect(page.locator('#a')).toBeVisible()", "await expect(page.getByRole('button')).toBeVisible()"],
    ['another wait', 'expect(x).toBeVisible()', 'await expect(x).toBeVisible({ timeout: 9 })'],
    ['its opposite under not', 'expect(x).toBeHidden()', 'await expect(x).not.toBeVisible()'],
    ['its opposite by a setting', 'expect(x).not.toBeChecked()', 'await expect(x).toBeChecked({ checked: false })'],
    ['an opposite of an opposite', 'expect(x).not.toBeDisabled()', 'await expect(x).toBeEnabled({ enabled: true })'],
    ['twice', 'expect(x).toBeVisible()', 'await expect(x).toBeVisible()\n    await expect(x).toBeVisible()'],
    ['a title with other spaces', "expect(page).toHaveTitle('a  b')", "await expect(page).toHaveTitle(' a b')"],
    ['a list of texts with other spaces', "expect(x).toHaveText(['a  b'])", "await expect(x).toHaveText(['a b'])"],
    ['a value with the same spaces', "expect(x).toHaveValue('a  b')", "await expect(x).toHaveValue('a  b')"],
    ['a text in other quotes', "expect(x).toHaveText('a  b')", 'await expect(x).toHaveText(`a b`)'],
    ['a text by name', "expect(x).toHaveText('a')", "const t = 'a'\n    await expect(x).toHaveText(t)"],
    ['a text put together', "expect(x).toHaveText('a 3')", "const n = 3\n    await expect(x).toHaveText(`a ${n}`)"],
    ['a number', 'expect(x).toHaveCount(3)', 'await expect(x).toHaveCount(3)'],
    ['a negative number', "expect(x).toHaveCSS('a', -1)", "await expect(x).toHaveCSS('a', -1)"],
    ['a pattern', 'expect(x).toHaveText(/a\\/b/gi)', "await expect(x).toHaveText(new RegExp('a/b', 'ig'))"],
    ['two values', "expect(x).toHaveAttribute('href', /help/)", "await expect(x).toHaveAttribute('href', /help/)"],
    ['a list', "expect(x).toHaveText(['a', /b/])", "await expect(x).toHaveText(['a', /b/])"],
    ['a setting that counts', "expect(x).toHaveText('a', { ignoreCase: true, timeout: 1 })", "await expect(x).toHaveText('a', { ignoreCase: true })"],
    ["a name the script can't share", 'expect(x).toHaveText(theirs)', "await expect(x).toHaveText('whatever')"],
    ["the team's own name for expect", 'softExpect(x).toBeVisible()', 'await expect(x).toBeVisible()'],
    ['a value the code worked out', 'expect(total).toBe(3)', 'await expect(x).toHaveCount(3)'],
    ['one under an if, which the team\'s may be', 'expect(x).toBeVisible()', 'if (wide) await expect(x).toBeVisible()'],
    ['a text put together with +', "expect(x).toHaveText('ab')", "await expect(x).toHaveText('a' + 'b')"],
    ['a snapshot', 'expect(page).toHaveScreenshot()', 'await expect(x).toBeVisible()'],
    ['a value, for one with settings given by name', 'expect(x).toHaveValue(theirs, timeoutOption)', "await expect(x).toHaveValue('a')"],
    ['no value, for settings given by name', 'expect(x).toBeVisible(options)', 'await expect(x).toBeVisible()'],
    ['another wait, for settings given by name', 'expect(x).toBeHidden(this.options)', 'await expect(x).not.toBeVisible({ timeout: 9 })'],
    ['two values, for one with settings given by name', "expect(x).toHaveAttribute('a', 'b', options)", "await expect(x).toHaveAttribute('a', 'b')"],
    ['one of two values, for one with settings', "expect(x).toHaveAttribute('open', { timeout })", "await expect(x).toHaveAttribute('open')"],
    ['a value that is an object, for one with settings', "expect(x).toHaveJSProperty('a', { b: 1 }, { timeout })", "await expect(x).toHaveJSProperty('a', { b: 1 })"],
    ['what settings say beside some given by name', "expect(x).toHaveText('a', { ignoreCase: true, ...options })", "await expect(x).toHaveText('a', { ignoreCase: true })"],
    ['none, for a setting whose own name is worked out', 'expect(x).toBeVisible({ [name]: 1 })', 'await expect(x).toBeVisible()'],
    ['a setting whose value is a name', "expect(x).toHaveText('a', { ignoreCase })", "await expect(x).toHaveText('a', { ignoreCase: true })"],
    ['its own settings by name', 'expect(x).toBeVisible()', 'const o = { timeout: 5, "message": "m" }\n    await expect(x).toBeVisible(o)'],
    ['its own settings on one condition', 'expect(x).toBeVisible()', 'const o = slow ? { timeout: 5 } : undefined\n    await expect(x).toBeVisible(o)'],
    ['its own settings spread', "expect(x).toHaveText('a', { ignoreCase: true })", "const o = { ignoreCase: true }\n    await expect(x).toHaveText('a', { ...o, timeout: 5 })"],
  ])('lets be %s', (_, team, made) => {
    expect(against(team, made)).toEqual([])
  })

  it.each([
    ['another matcher', 'expect(x).toHaveText("a")', 'await expect(x).toContainText("a")'],
    ['a looser one', 'expect(x).toBeInViewport()', 'await expect(x).toBeVisible()'],
    ['not', 'expect(x).toBeVisible()', 'await expect(x).not.toBeVisible()'],
    ['its opposite', 'expect(x).toBeEnabled()', 'await expect(x).toBeDisabled()'],
    ['a setting that turns it', 'expect(x).toBeAttached()', 'await expect(x).toBeAttached({ attached: false })'],
    ['another text', 'expect(x).toHaveText("a")', 'await expect(x).toHaveText("b")'],
    ['another number', 'expect(x).toHaveCount(3)', 'await expect(x).toHaveCount(4)'],
    ['a pattern for a text', 'expect(x).toHaveText("a")', 'await expect(x).toHaveText(/a/)'],
    ['a text for a pattern', 'expect(x).toHaveText(/a/)', 'await expect(x).toHaveText("a")'],
    ['another pattern', 'expect(x).toHaveText(/a|b/)', 'await expect(x).toHaveText(/a\\|b/)'],
    ['other flags', 'expect(x).toHaveText(/a/)', 'await expect(x).toHaveText(/a/i)'],
    ['a value less', 'expect(x).toHaveAttribute("href", "/a")', 'await expect(x).toHaveAttribute("href")'],
    ['a value more', 'expect(x).toHaveAttribute("href")', 'await expect(x).toHaveAttribute("href", "/a")'],
    ['another value', 'expect(x).toHaveAttribute("href", "/a")', 'await expect(x).toHaveAttribute("src", "/a")'],
    ['a shorter list', 'expect(x).toHaveText(["a", "b"])', 'await expect(x).toHaveText(["a"])'],
    ['another list', 'expect(x).toHaveText(["a", "b"])', 'await expect(x).toHaveText(["a", "c"])'],
    ['a setting less', 'expect(x).toBeInViewport({ ratio: 1 })', 'await expect(x).toBeInViewport()'],
    ['a setting more', 'expect(x).toHaveText("a")', 'await expect(x).toHaveText("a", { ignoreCase: true })'],
    ['a value with other spaces', "expect(x).toHaveValue('a  b')", "await expect(x).toHaveValue('a b')"],
    ['a value with one more space', "expect(x).toHaveAttribute('title', 'a')", "await expect(x).toHaveAttribute('title', 'a ')"],
    ['another negative number', "expect(x).toHaveCSS('a', -1)", "await expect(x).toHaveCSS('a', -2)"],
    ['another text put together', "expect(x).toHaveText('ab')", "await expect(x).toHaveText('a' + 'c')"],
    ['its opposite, of one that is hidden', 'expect(x).toBeHidden()', 'await expect(x).toBeVisible()'],
    ['its opposite, of one that is disabled', 'expect(x).toBeDisabled()', 'await expect(x).toBeEnabled()'],
    ['one that must fail', 'expect(x).toBeVisible()', 'await expect(async () => { await expect(x).toBeVisible() }).not.toPass()'],
    ['another setting', 'expect(x).toBeInViewport({ ratio: 1 })', 'await expect(x).toBeInViewport({ ratio: 0.1 })'],
    ['what the page says now', 'expect(x).toHaveText("a")', 'await expect(x).toHaveText(await x.innerText())'],
    ['a second assertion that is not it', 'expect(x).toBeVisible()', 'await expect(x).toBeVisible()\n    await expect(y).toBeEnabled()'],
    ['a number check', 'expect(x).toHaveCount(3)', "await expectNumber(() => readNumber(x, 'elements'), 'equals', 3)"],
    ['a setting more, for some given by name', 'expect(x).toHaveText(theirs, options)', "await expect(x).toHaveText('a', { ignoreCase: true })"],
    ['settings given by a name that can be anything', 'expect(x).toBeVisible()', 'await expect(x).toBeVisible(given)'],
    ['those, for some given by name', 'expect(x).toBeVisible(options)', 'await expect(x).toBeVisible(options)'],
    ['settings spread from a name that can be anything', 'expect(x).toBeVisible()', 'await expect(x).toBeVisible({ ...given })'],
    ['settings that are looser on a condition', "expect(x).toHaveText('a')", "await expect(x).toHaveText('a', slow ? { ignoreCase: true } : {})"],
    ['settings that are looser otherwise', "expect(x).toHaveText('a')", "await expect(x).toHaveText('a', slow ? {} : { ignoreCase: true })"],
    ['settings of which one is worked out', 'expect(x).toBeVisible()', 'await expect(x).toBeVisible({ [name]: false })'],
    ['another value that is an object', "expect(x).toHaveJSProperty('a', { b: 1 }, { timeout })", "await expect(x).toHaveJSProperty('a', { b: 2 })"],
    ['a value less, for one with settings given by name', "expect(x).toHaveAttribute('a', 'b', options)", "await expect(x).toHaveAttribute('a')"],
    ['another value, for one with settings given by name', "expect(x).toHaveValue('a', options)", "await expect(x).toHaveValue('b')"],
  ])('refuses %s', (_, team, made) => {
    expect(against(team, made)).toEqual([expect.stringMatching(/^the step "C" isn't the team's check: it has .+ for .+/)])
  })

  it('names both', () => {
    expect(against('await expect(page.locator("h1"))\n  .toHaveText("a")', 'await expect(x).toContainText("a")'))
      .toEqual(['the step "C" isn\'t the team\'s check: it has expect(x).toContainText("a") for expect(page.locator("h1")) .toHaveText("a")'])
  })

  it('compares no code that was cut short', () => {
    expect(against(`expect(x).toHaveText(${JSON.stringify('a'.repeat(1000))})`.slice(0, 1000), 'await expect(x).toBeVisible()')).toEqual([])
  })

  it("reads a test's data as its planned value, and one that differs each run as anything", () => {
    const data = [
      { key: 'term', value: 'grants' }, { key: 'count', value: '3' },
      { key: 'fresh', value: 'x', freshPerRun: true }, { key: 'handed', value: 'x', source: 'handOn' }, { key: 'from', value: 'x', from: {} }, { key: 'none' },
    ]
    for (const made of ['data.term', '`${data.term}`', 'String(data.term)', "'' + data.term"]) expect(against('expect(x).toHaveValue("grants")', `await expect(x).toHaveValue(${made})`, data)).toEqual([])
    expect(against('expect(x).toHaveCount(3)', 'await expect(x).toHaveCount(Number(data.count))', data)).toEqual([])
    expect(against('expect(x).toHaveText(/^Found grants$/)', 'await expect(x).toHaveText(new RegExp(`^Found ${data.term}$`))', data)).toEqual([])
    for (const made of ['data.term', '`a ${data.term}`', 'Number(data.count)', 'new RegExp(data.term)']) expect(against('expect(x).toHaveText("laptops")', `await expect(x).toHaveText(${made})`, data)).toHaveLength(1)
    for (const made of ["data.term ?? 'x'", "(data.term as string) || 'x'", '(data as Record<string, string>).term', 'data.term!']) {
      expect(against('expect(x).toHaveValue("grants")', `await expect(x).toHaveValue(${made})`, data)).toEqual([])
      expect(against('expect(x).toHaveValue("laptops")', `await expect(x).toHaveValue(${made})`, data)).toHaveLength(1)
    }
    for (const made of ["data.term.replace('g', '')", "'US-' + data.term.trim()", 'new RegExp(data.term.split(" ").join("."))', '`a-${process.env.OTTOTESTER_RUN_ID}`', "process.env.AUTH_ADMIN_USERNAME ?? ''"]) {
      expect(against('expect(x).toHaveText("Team A")', `await expect(x).toHaveText(${made})`, data)).toEqual([])
    }
    expect(against('expect(x).toHaveText("Team A")', 'const t = data.term.trim()\n    await expect(x).toHaveText(t)', data)).toEqual([])
    expect(against('expect(x).toHaveText("Team A")', 'const t = data.term\n    await expect(x).toHaveText(t.trim())', data)).toEqual([])
    expect(against('expect(x).toHaveText("Team A")', 'const title = data.term\n    await expect(x).toHaveText(other.title)', data)).toHaveLength(1)
    expect(against('expect(x).toHaveText("grants")', "await expect(x).toHaveText('my ' + data.term)", data)).toHaveLength(1)
    for (const made of ["process.env.OTHER ?? ''", "title ?? 'Team A'", 'mydata.term', 'page.data.term']) expect(against('expect(x).toHaveText("Team A")', `await expect(x).toHaveText(${made})`, data)).toHaveLength(1)
    for (const made of ['data.fresh', 'data.handed', 'data.from', 'data.none', 'data.unplanned', '`Team ${data.fresh}`', 'new RegExp(data.fresh)']) {
      expect(against('expect(x).toHaveText("Team A")', `await expect(x).toHaveText(${made})`, data)).toEqual([])
    }
  })

  it('keeps a pattern in what the team looks at, or a text that matches it', () => {
    const team = 'expect(page.getByText(/^[1-9]\\d* Results$/)).toBeVisible()'
    for (const found of [
      'page.getByText(/^[1-9]\\d* Results$/)',
      "page.getByRole('heading', { name: '25 Results' })",
      "page.locator('main').filter({ hasText: /^[1-9]\\d* Results$/ })",
      "page.getByText(new RegExp('^[1-9]\\\\d* Results$'))",
    ]) expect(against(team, `await expect(${found}).toBeVisible()`)).toEqual([])
    const named = 'const RESULTS = /^[1-9]\\d* Results$/\n    const heading = page.getByText(RESULTS).first()\n    await expect(heading).toBeVisible()'
    expect(against(team, named)).toEqual([])
    expect(against(team, 'await expect(page.getByText(`${data.n} Results`)).toBeVisible()', [{ key: 'n', value: '7' }])).toEqual([])
    expect(against(team, 'await expect(page.getByText(`${data.fresh} Results`)).toBeVisible()', [{ key: 'fresh', freshPerRun: true, value: 'x' }])).toEqual([])
    for (const found of ["page.getByText('Results')", "page.getByTestId('count')", 'page.getByText(/Results/)', "page.getByText('0 Results')"]) {
      expect(against(team, `await expect(${found}).toBeVisible()`)).toEqual(['the step "C" isn\'t the team\'s check: what it looks at no longer says /^[1-9]\\d* Results$/'])
    }
    // A text in it is how it is found, and no more.
    expect(against("expect(page.getByText('Results')).toBeVisible()", "await expect(page.getByTestId('r')).toBeVisible()")).toEqual([])
  })

  it('takes a check once more in a loop, and another of the same words with its own code', () => {
    const t = kept(['Same', 'expect(x).toHaveCount(1)'], ['Same', 'expect(x).toHaveCount(2)'])
    const counts = (...n: number[]) => script(...n.map(i => step('Same', `await expect(x).toHaveCount(${i})`)))
    expect(scriptCheckProblems(t, counts(1, 2))).toEqual([])
    expect(scriptCheckProblems(t, counts(1, 2, 2))).toEqual([])
    expect(scriptCheckProblems(t, counts(2, 1))).toHaveLength(2)
    expect(scriptCheckProblems(t, counts(1, 2, 3))).toHaveLength(1)
  })

  it('gives five tests as the prototype did: two exact, four added, one changed', () => {
    const title = (t: string) => `await expect(page).toHaveTitle(${t})`
    const pairs: Array<[ReturnType<typeof kept>, string]> = [
      [kept(['The button says "Home page"', 'expect(page.getByTestId("home")).toHaveText("Home page")']),
        script(step('The button says "Home page"', 'await expect(home).toHaveText("Home page")'), '  await expect(home).toBeVisible()')],
      [kept(['The title is "Not here."', title('"Not here."')]), script(step('The title is "Not here."', title('"Not here."')))],
      [kept(['The title is "Plans | Acme.test"', title('"Plans | Acme.test"')]), script(step('The title is "Plans | Acme.test"', title('"Plans | Acme.test"')))],
      [kept(['The link is out of view', 'expect(page.getByRole("link", { name: /back to top/i })).not.toBeInViewport()'], ['The heading is in view', 'expect(heading).toBeInViewport()']),
        script(step('The link is out of view', 'await expect(page.getByRole("link", { name: "Back to top" })).not.toBeInViewport()'), step('The heading is in view', 'await expect(heading).toBeInViewport()\n    await expect(heading).toBeVisible()'))],
      [kept(['The title says so', title('/Plans | Acme.test/')], ['The address is the board', 'expect(newTab).toHaveURL("https://git.example/board/8")']),
        script(step('The title says so', title('/Plans \\| Acme\\.test/')), step('The address is the board', 'await expect(tab).toHaveURL("https://git.example/board/8")'), `  ${title('/Plans \\| Acme\\.test/')}`, step('Two tabs are open', 'expect(tabs).toHaveLength(2)'))],
    ]
    const found = pairs.map(([t, s]) => scriptCheckProblems(t, s))
    expect(found.map(f => f.length)).toEqual([1, 0, 0, 1, 3])
    // A second assertion in a check's own step isn't the team's check.
    const changed = found.flat().filter(f => f.includes('Acme'))
    expect(found[4]!.filter(f => f.includes("isn't the team's check"))).toEqual(['the step "The title says so" isn\'t the team\'s check: it has expect(page).toHaveTitle(/Plans \\| Acme\\.test/) for expect(page).toHaveTitle(/Plans | Acme.test/)'])
    expect(changed).toHaveLength(2)
  })
})

describe("a check of the team's that always runs", () => {
  const team = 'expect(x).toBeVisible()'
  const made = 'await expect(x).toBeVisible()'
  const of = (runs?: 'always' | 'sometimes', code = team) => keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [words('C')] }], sourceChecks: [{ words: 'C', code, ...(runs ? { runs } : {}) }] })
  const said = (body: string, runs?: 'always' | 'sometimes', code = team) => scriptCheckProblems(of(runs, code), script(step('C', body)))

  const conditions: Array<[string, string]> = [
    ['an if', `if (wide) ${made}`],
    ['an if around its step', `}) ; if (wide) await test.step('C', async () => { ${made}`],
    ['an else', `if (wide) { await x.click() } else { ${made} }`],
    ['a condition', 'wide ? await expect(x).toBeVisible() : undefined'],
    ['&&', 'wide && await expect(x).toBeVisible()'],
    ['||', 'done || await expect(x).toBeVisible()'],
    ['??', 'found ?? await expect(x).toBeVisible()'],
    ['a case', `switch (kind) { case 'a': ${made} }`],
    ['a catch block', `try { await x.click() } catch { ${made} }`],
    ['an early return', `if (!wide) return\n    ${made}`],
    ['an early return in a block', `if (!wide) { await x.click(); return }\n    ${made}`],
    ['a loop over what the page holds', `for (const row of await page.getByRole('row').all()) ${made}`],
    ['a loop over nothing', `const none: string[] = []\n    for (const a of none) { ${made} }`],
    ['a loop over a list of other lists', `for (const a of [...given]) { ${made} }`],
    ['a loop over the keys of something', `for (const a in given) { ${made} }`],
    ['a loop over entries', `for (const [a] of Object.entries(given)) { ${made} }`],
    ['a loop over what is left of a list', `for (const a of ['a'].filter(b => b === given)) { ${made} }`],
    ['a loop over a list made from another', `for (const a of given.map(b => b)) { ${made} }`],
    ['a loop over a text split by nothing', `for (const ch of ''.split('')) { ${made} }`],
    ['a loop over a text split by what may be nothing', `for (const ch of given.split(/,*/)) { ${made} }`],
    ['a loop over a text split up to a limit', `for (const ch of 'a,b'.split(',', 0)) { ${made} }`],
    ['a loop over a text split by a name', `for (const ch of 'a,b'.split(given)) { ${made} }`],
    ['a loop over a text that is not split', `for (const ch of given.split()) { ${made} }`],
    ['a loop over something made from an object', `for (const a of Object.freeze(['a'])) { ${made} }`],
    ['a continue', `for (const a of ['a']) { if (wide) continue; ${made} }`],
    ['a break', `for (const a of ['a']) { if (wide) { await x.click(); break }\n ${made} }`],
    ['a continue in a switch', `for (const a of ['a']) { switch (a) { case 'a': continue }\n ${made} }`],
    ['a loop by a count', `for (let i = 0; i < count; i++) { ${made} }`],
    ['a loop that counts to nothing', `for (let i = 0; i < 0; i++) { ${made} }`],
    ['a loop that counts down from nothing', `for (let i = 0; i > 0; i--) { ${made} }`],
    ['a loop by something else', `for (let i = 0; i !== 3; i++) { ${made} }`],
    ['a loop by another name', `for (let i = 0; n < 3; i++) { ${made} }`],
    ['a loop while something is so', `while (more) { ${made} }`],
    ['a list gone over', `await Promise.all(rows.map(async () => { ${made} }))`],
    ['a list gone over by each', `given.forEach(async () => { ${made} })`],
    ['a timer', `setTimeout(async () => { ${made} }, 1)`],
    ['what the page does', `page.on('popup', async () => { ${made} })`],
    ['what the page does once', `page.once('popup', async () => { ${made} })`],
    ['a function that a condition calls', `const look = async () => { ${made} }\n    if (wide) await look()`],
    ['a function that returns early', `const look = async () => { if (!wide) return; ${made} }\n    await look()`],
    ['a function that a list calls', `const look = async () => { ${made} }\n    await Promise.all(rows.map(look))`],
    ['a function that a loop calls', `async function look() { ${made} }\n    for (const row of rows) await look()`],
    ['a function that one called on a condition calls', `const look = async () => { ${made} }\n    const both = async () => { await look() }\n    if (wide) await both()`],
    ['a function that a function calls on a condition', `const look = async () => { ${made} }\n    const both = async () => { if (wide) await look() }\n    await both()`],
  ]

  it.each(conditions)('may not be under %s', (_, body) => {
    const found = said(body, 'always')
    expect(found).toContainEqual(expect.stringMatching(/^the step "C" isn't the team's check: expect\(x\)\.toBeVisible\(\) only runs sometimes, and the team's always runs$/))
  })

  it.each(conditions)("may be under %s when the team's is or may be", (_, body) => {
    for (const runs of ['sometimes', undefined] as const) expect(said(body, runs).filter(p => p.includes('sometimes'))).toEqual([])
  })

  it.each([
    ['a loop over a list it writes out', `for (const a of ['a', 'b']) { ${made} }`],
    ['a loop over a list with a name', `const names = ['a'] as const\n    for (const a of names) { ${made} }`],
    ['a loop over a list of lists', `const names = ['a']\n    for (const a of [...names]) { ${made} }`],
    ['a loop over a list made from one', `for (const [i, a] of ['a'].map(n => n.trim()).entries()) { ${made} }`],
    ['a loop over the keys of an object it writes out', `for (const a of Object.keys({ a: 1 })) { ${made} }\n    for (const a in { a: 1 }) { ${made} }`],
    ['a loop over the parts of a text', `for (const a of data.statuses.split(',')) { ${made} }\n    for (const a of ''.split(/,\\s*/)) { ${made} }`],
    ['a loop after one that leaves itself', `for (const a of ['a']) { for (const b of a) { if (b) break; continue }\n ${made} }`],
    ['a loop after a switch that leaves itself', `for (const a of ['a']) { switch (a) { case 'a': break }\n ${made} }`],
    ['a loop by a count it writes out', `const n = 3\n    for (let i = 0; i < n; i++) { ${made} }\n    for (let i = 1; i <= 1; i++) { ${made} }\n    for (let i = 3; i > 0; i--) { ${made} }\n    for (let i = 3; i >= 3; i--) { ${made} }`],
    ['a loop with no end', `for (;;) { ${made}; break }\n    while (true) { ${made}; break }`],
    ['a loop that runs before it asks', `do { ${made} } while (more)`],
    ['a list gone over', `await Promise.all(['a'].map(async () => { ${made} }))`],
    ['a function it calls', `const look = async () => { ${made} }\n    await look()`],
    ['a function given what it goes over', `const all = async (names: string[]) => { for (const a of names) { ${made} } }\n    await all(['a'])`],
    ['what a list comes from', `const look = async () => { ${made}; return rows }\n    const ids = (await look()).map(r => r.id)`],
    ['what it waits for in a loop', `for (const l of await page.locator('a').all()) await l.waitFor()\n    ${made}`],
  ])('may be in %s', (_, body) => {
    expect(said(body, 'always')).toEqual([])
  })

  it('is held to it by the address helper too', () => {
    const team = "expect(page).toHaveURL('/a')"
    const url = "await expectUrl(page, { exactly: appUrl('/a') })"
    expect(said(url, 'always', team)).toEqual([])
    for (const body of [`for (const row of rows) ${url}`, `if (wide) ${url}`, `const at = async () => { ${url} }\n    if (wide) await at()`]) expect(said(body, 'always', team)).toHaveLength(1)
  })

  it('is held to none a function named to a timer runs', () => {
    expect(said(`const look = async () => { ${made} }\n    setTimeout(look, 1)`, 'always')).toContain('the step "C" has no assertion')
  })

  it('may not be in a test or a step that is skipped, or is to fail', () => {
    for (const skips of ["test.skip()", "test.skip(true, 'later')", 'test.fixme()', 'test.fail()', 'test.info().skip()', 'testInfo.fail()']) {
      const found = scriptCheckProblems(of('always'), script(`  ${skips}`, step('C', made)))
      expect(found).toEqual([`${skips} keeps the test from failing`])
      expect(healCheckProblems(of('always'), script(step('C', made)), script(`  ${skips}`, step('C', made)))).toEqual(found)
      // One that was there before isn't the edit's.
      expect(healCheckProblems(of('always'), script(`  ${skips}`, step('C', made)), script(`  ${skips}`, step('C', `await x.waitFor()\n    ${made}`)))).toEqual([])
    }
    expect(scriptCheckProblems(of('always'), script(step('C', made)).replace("test('T'", "test.fixme('T'"))).toEqual([expect.stringMatching(/^test\.fixme\('T'.* keeps the test from failing$/s)])
    expect(scriptCheckProblems(of('always'), script(step('C', made)).replace('test.step(', 'test.step.skip('))).toContainEqual('no step is titled "C"')
    for (const fine of ['test.slow()', 'test.setTimeout(1)', "await page.getByText('skip').click()", 'page.skip()']) expect(scriptCheckProblems(of('always'), script(`  ${fine}`, step('C', made)))).toEqual([])
  })

  it('may not have its failure caught, and one that runs only sometimes may', () => {
    for (const body of [`${made}.catch(() => {})`, `try { ${made} } catch {}`, `try { ${made} } finally { return }`, 'await Promise.allSettled([expect(x).toBeVisible()])']) {
      expect(said(body, 'always')).toEqual(['the step "C" has no assertion that fails the test'])
      expect(said(body)).toEqual(['the step "C" has no assertion that fails the test'])
      expect(said(body, 'sometimes')).toEqual([])
      // The check it is, all the same.
      expect(said(body.replace('toBeVisible', 'toBeEnabled'), 'sometimes')).toHaveLength(1)
    }
  })

  it('may not be soft unless the team made it so', () => {
    const soft = ['await expect.soft(x).toBeVisible()', 'const s = expect.configure({ soft: true })\n    await s(x).toBeVisible()']
    for (const runs of ['always', 'sometimes', undefined] as const) {
      for (const body of soft) {
        expect(said(body, runs)).toEqual([expect.stringMatching(/^the step "C" isn't the team's check: the test goes on after .+ fails, and it stops after the team's$/)])
        for (const code of ['expect.soft(x).toBeVisible()', 'expect.configure({ soft: true })(x).toBeVisible()']) {
          expect(said(body, runs, code)).toEqual([])
          expect(said(made, runs, code)).toEqual([])
        }
      }
    }
    expect(said(soft[0]!, 'always', 'expect.extend({ soft: true })(x).toBeVisible()')).toHaveLength(1)
    // Compared by its words alone, but not made soft.
    expect(said('expect.soft(total).toBe(3)', 'always', 'expect(total).toBe(3)')).toHaveLength(1)
    expect(said('expect(total).toBe(3)', 'always', 'expect(total).toBe(3)')).toEqual([])
    expect(said('const e = expect.configure({ soft: false, timeout: 1 })\n    await e(x).toBeVisible()', 'always')).toEqual([])
    expect(said("await expect.poll(() => x.count()).toBe(1)", 'always', 'expect(total).toBe(3)')).toEqual([])
    expect(scriptCheckProblems(kept(['C']), script(step('C', soft[0]!)))).toEqual([])
  })

  it('holds a wait to it, and a throw to nothing but being there', () => {
    const wait = "await page.waitForURL('/done')"
    expect(said(wait, 'always', "page.waitForURL('/done')")).toEqual([])
    expect(said(`if (wide) ${wait}`, 'always', "page.waitForURL('/done')")).toHaveLength(1)
    expect(said(`${wait}.catch(() => {})`, 'always', "page.waitForURL('/done')")).toHaveLength(1)
    expect(said(`${wait}.catch(() => {})`, 'sometimes', "page.waitForURL('/done')")).toEqual([])
    expect(said("if (!ok) throw new Error('no')", 'always', "throw new Error('no')")).toEqual([])
    // Another wait, or an assertion, that always runs is enough.
    for (const other of [wait, "if (!ok) throw new Error('no')", made]) {
      expect(said(`if (slow) await x.waitFor()\n    ${other}`, 'always', "page.waitForURL('/done')")).toEqual([])
      expect(said(`const ready = async () => { if (slow) await x.waitFor() }\n    await ready()\n    ${other}`, 'always', "page.waitForURL('/done')")).toEqual([])
    }
    expect(said(`if (wide) ${made}\n    ${wait}`, 'always', "page.waitForURL('/done')")).toHaveLength(1)
    expect(said("try { if (!ok) throw new Error('no') } catch {}", 'always', "throw new Error('no')")).toHaveLength(1)
  })

  it('stays so in a heal, whatever is known of the team\'s', () => {
    for (const runs of ['always', undefined] as const) {
      const was = script(step('C', made))
      for (const [, body] of conditions.filter(([name]) => name !== 'an if around its step')) expect(healCheckProblems(of(runs), was, script(step('C', body)))).not.toEqual([])
      for (const body of [`${made}.catch(() => {})`, 'await expect.soft(x).toBeVisible()']) expect(healCheckProblems(of(runs), was, script(step('C', body)))).toHaveLength(1)
    }
    // One the script already had that way, as a person may have made it, may stay.
    for (const [name, body] of conditions.filter(([name]) => name !== 'an if around its step')) {
      expect([name, healCheckProblems(of('always'), script(step('C', body)), script(step('C', body.replace('expect(x)', 'expect(y)'))))]).toEqual([name, []])
    }
    const soft = script(step('C', 'await expect.soft(x).toBeVisible()'))
    expect(healCheckProblems(of('always'), soft, soft.replace('(x)', '(y)'))).toEqual([])
    expect(healCheckProblems(of('always'), soft, soft.replace('.soft', ''))).toEqual([])
    const caught = script(step('C', `${made}.catch(() => {})`))
    expect(healCheckProblems(of('sometimes'), caught, caught.replace('toBeVisible', 'toBeEnabled'))).toHaveLength(1)
    expect(healCheckProblems(of('sometimes'), script(step('C', made)), caught)).toHaveLength(1)
    expect(hasCheckSteps(of('sometimes'), caught)).toBe(true)
    expect(hasCheckSteps(of('always'), caught)).toBe(false)
  })
})

describe('the page address', () => {
  const url = (team: string, made: string, data?: Parameters<typeof dataValuesOf>[0], app?: Array<string | undefined>) => against(`expect(page).toHaveURL(${team})`, made, data, app)
  const data = [{ key: 'term', value: 'desk lamp' }, { key: 'fresh', freshPerRun: true, value: 'x' }]

  it.each([
    ["'/search?query=lamp'", "await expect(page).toHaveURL('/search?query=lamp')"],
    ["'/search?query=lamp'", "await expectUrl(page, { exactly: appUrl('/search?query=lamp') })"],
    ["'https://team.example/search?query=lamp'", "await expect(page).toHaveURL(appUrl('/search?query=lamp'))"],
    ["'https://git.example/board/8'", "await expect(page).toHaveURL('https://git.example/board/8')"],
    ["'/search'", "await expect(page).toHaveURL('https://app.example/search')"],
    ["'/'", "await expect(page).toHaveURL(appUrl('/'))"],
    ["'http://['", "await expect(page).toHaveURL('http://[')"],
    ["'/search?a=1&b=2'", "await expectUrl(page, { exactly: appUrl('/search'), params: { b: '2', a: '1' } })"],
    ["'/search?query=desk+lamp'", "await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.term } })"],
    ["'/search?query=lamp'", "await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.fresh } })"],
    ["'/search?query=lamp'", "await expectUrl(page, { exactly: appUrl('/search?query=old'), params: { query: 'lamp' } })"],
    ["'/users/7'", 'await expectUrl(page, { exactly: appUrl(`/users/${data.fresh}`) })'],
    ['/query=lamp/', 'await expect(page).toHaveURL(/query=lamp/)'],
    ['/\\/search\\?/', "await expect(page).toHaveURL(new RegExp('/search\\\\?'))"],
    ['/query=lamp/', 'await expectUrl(page, { matches: /query=lamp/ })'],
    ['/query=desk\\+lamp/', 'await expectUrl(page, { params: { query: data.term } })'],
    ['/query=lamp/', 'await expectUrl(page, { params: { query: data.fresh } })'],
    ['/\\/search\\?query=lamp/', "await expectUrl(page, { matches: /\\/search\\?/, params: { query: 'lamp' } })"],
    ['theirs', "await expect(page).toHaveURL('/a')"],
    ['url => url.searchParams.has("a")', 'await expectUrl(page, { matches: /a/ })'],
    ["'**/search*'", "await expect(page).toHaveURL('**/search*')"],
  ])('lets %s be %s', (team, made) => {
    expect(url(team, made, data)).toEqual([])
  })

  it("lets the path the app is under be there or not, and no other path", () => {
    const app = [undefined, 'admin', 'http://[', 'https://app.example/app/', 'https://app.example/form.html']
    const exactly = (path: string) => `await expect(page).toHaveURL(appUrl('${path}'))`
    for (const [team, path] of [["'/app/search'", '/search'], ["'https://team.example/app/search'", '/search'], ["'/search'", '/search'], ["'/app/'", '/'], ["'/app'", '/'], ["'/form.html'", '/']] as const) {
      expect(url(team, exactly(path), data, app)).toEqual([])
    }
    for (const [team, path] of [["'/admin/search'", '/search'], ["'/app/admin/search'", '/search'], ["'/search'", '/app/search'], ["'/apps/search'", '/s/search']] as const) {
      expect(url(team, exactly(path), data, app)).toHaveLength(1)
    }
    // With no path of its own, or none known, a path is the whole of it.
    for (const known of [undefined, [], ['https://app.example'], ['https://app.example/']]) expect(url("'/app/search'", exactly('/search'), data, known)).toHaveLength(1)
  })

  it("reads the team's code as a saved script names the app's pages", () => {
    const app = ['https://app.example/app/']
    const one = (code: string) => keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [words('C')] }], sourceChecks: [{ words: 'C', code }] }, app)
    const said = (team: string, made: string) => scriptCheckProblems(one(`expect(page).toHaveURL(${team})`), script(step('C', made)), { appAddresses: app })
    expect(one("expect(page).toHaveURL('https://app.example/app/search')").checks[0]!.code).toBe("await expect(page).toHaveURL(appUrl('/search'))")
    expect(said("'https://app.example/app/search'", "await expect(page).toHaveURL(appUrl('/search'))")).toEqual([])
    expect(said('/^https:\\/\\/app\\.example\\/app\\/search$/', 'await expect(page).toHaveURL(appUrl(/^\\/search$/))')).toEqual([])
    expect(said('/^https:\\/\\/app\\.example\\/app\\/search\\?q=a/', "await expectUrl(page, { matches: appUrl(/^\\/search\\?/), params: { q: 'a' } })")).toEqual([])
    // A part anywhere isn't one right after the app's address, nor the reverse.
    expect(said('/^https:\\/\\/app\\.example\\/app\\/search$/', 'await expect(page).toHaveURL(/^\\/search$/)')).toHaveLength(1)
    expect(said('/search$/', 'await expect(page).toHaveURL(appUrl(/search$/))')).toHaveLength(1)
    expect(said('/^https:\\/\\/app\\.example\\/app\\/search\\?q=a/', "await expectUrl(page, { matches: /^\\/search\\?/, params: { q: 'a' } })")).toHaveLength(1)
    expect(said('/^https:\\/\\/app\\.example\\/app\\/\\?q=a/', "await expectUrl(page, { params: { q: 'a' } })")).toHaveLength(1)
    // One no script may hold is held to its words.
    for (const made of ['await expect(page).toHaveURL(appUrl(/^\\/search$/))', "await expect(page).toHaveTitle('a')"]) {
      expect(said('/^https?:\\/\\/app\\.example\\/app\\/search$|^https:\\/\\/app\\.example\\/app\\/found$/', made)).toEqual([])
    }
    expect(keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [words('C')] }], sourceChecks: [{ words: 'C', code: "a('https://app.example/app/x')" }] }).checks[0]!.code).toBe("a('https://app.example/app/x')")
  })

  it.each([
    ["'/search?query=lamp'", "await expect(page).toHaveURL('/search')"],
    ["'/search?query=lamp'", "await expect(page).toHaveURL('/search?query=lamp&page=2')"],
    ["'/search?query=lamp'", "await expect(page).toHaveURL('/search?query=lamps')"],
    ["'/search'", "await expect(page).toHaveURL('/search?query=lamp')"],
    ["'/search'", "await expect(page).toHaveURL('/other')"],
    ["'/search/'", "await expect(page).toHaveURL('/')"],
    ["'https://git.example/board/8'", "await expect(page).toHaveURL('https://other.example/board/8')"],
    ["'http://['", "await expect(page).toHaveURL('/')"],
    ["'/search'", "await expect(page).toHaveURL('/a/search')"],
    ["'/search#a'", "await expect(page).toHaveURL('/search#b')"],
    ["'/search'", 'await expect(page).toHaveURL(/search/)'],
    ["'/search'", "await expectUrl(page, { exactly: appUrl('/search'), matches: /search/ })"],
    ["'/search?query=lamp'", "await expectUrl(page, { params: { query: 'lamp' } })"],
    ["'/search?query=lamp'", "await expectUrl(page, { exactly: appUrl('/search'), params: { query: 'lamps' } })"],
    ["'/search?query=lamp'", 'await expect(page).not.toHaveURL("/search?query=lamp")'],
    ['/query=lamp/', "await expect(page).toHaveURL('/search?query=lamp')"],
    ['/query=lamp/', 'await expect(page).toHaveURL(/query=/)'],
    ['/query=lamp/', "await expectUrl(page, { params: { query: 'lamps' } })"],
    ['/query=lamp/', "await expectUrl(page, { params: { query: 'lamp', page: '2' } })"],
    ['/query=lamp/', "await expectUrl(page, { matches: /\\/search\\?/, params: { query: 'lamp' } })"],
    ['/\\/search\\?query=lamp/', "await expectUrl(page, { params: { query: 'lamp' } })"],
    ['/query=lamp/', "await expectUrl(page, { exactly: appUrl('/a?query=lamp'), matches: /query=lamp/ })"],
    ['/query=lamp/', "await expectUrl(page, { matches: asked, params: { query: 'lamp' } })"],
    ["'**/search'", "await expect(page).toHaveURL('/search')"],
    ['/query=lamp/', 'await expectUrl(page, asked)'],
    ['/query=lamp/', 'await expectUrl(page, { matches: asked })'],
    ["'**/search*'", "await expect(page).toHaveURL('/search')"],
    ["'/search'", 'await expect(page).toHaveURL(page.url())'],
  ])('refuses %s as %s', (team, made) => {
    expect(url(team, made, data)).toHaveLength(1)
  })
})

describe('a heal', () => {
  const team = 'expect(page.getByText(/^[1-9]\\d* Results$/)).toBeVisible()'
  const test = kept(['The count shows', team], ['The box is checked'])
  const count = "await expect(page.getByText(/^[1-9]\\d* Results$/)).toBeVisible()"
  const box = "await expect(page.getByLabel('Box')).toBeChecked()"
  const before = script("  await page.click('a')", step('The count shows', count), step('The box is checked', box))
  const heal = (change: (s: string) => string, from = before, opts = {}) => healCheckProblems(test, from, change(from), opts)

  it('may add an await a check lacks, and the rest is compared as it was', () => {
    const bare = script(step('C', 'expect(x).toBeVisible()'))
    const right = script(step('C', 'await expect(x).toBeVisible()'))
    const test = kept(['C', 'expect(x).toBeVisible()'])
    expect(hasCheckSteps(test, bare)).toBe(true)
    expect(healCheckProblems(test, bare, right)).toEqual([])
    expect(healCheckProblems(test, bare, right.replace('expect(x).', 'expect(x).not.'))).toHaveLength(1)
    expect(healCheckProblems(test, bare, script(step('C', 'await x.waitFor()')))).toHaveLength(1)
  })

  it('may change a locator, a wait or an action', () => {
    expect(heal(s => s.replace("getByLabel('Box')", "getByRole('checkbox', { name: 'Box' })"))).toEqual([])
    expect(heal(s => s.replace('.toBeChecked()', '.toBeChecked({ timeout: 9000 })'))).toEqual([])
    expect(heal(s => s.replace("await page.click('a')", "await page.getByRole('link').click()\n  await page.getByText('x').waitFor()"))).toEqual([])
    expect(heal(s => s.replace('getByText(/^[1-9]\\d* Results$/)', "getByRole('heading', { name: /^[1-9]\\d* Results$/ })"))).toEqual([])
    expect(heal(s => s.replace("await page.click('a')", "await test.step('Open the page', async () => { await page.click('a') })"))).toEqual([])
  })

  it.each([
    ['takes a check away', (s: string) => s.replace(step('The box is checked', box), ''), ['the step "The box is checked" asserts expect(page.getByLabel(\'Box\')).toBeChecked(), and the edit takes that away']],
    ['retitles one', (s: string) => s.replace('The box is checked', 'The box is there'), [
      'the step "The box is checked" asserts expect(page.getByLabel(\'Box\')).toBeChecked(), and the edit takes that away',
      'the step "The box is there" asserts expect(page.getByLabel(\'Box\')).toBeChecked(), which the edit adds',
    ]],
    ['adds one outside the steps', (s: string) => s.replace("await page.click('a')", `await page.click('a')\n  ${box}`), ["expect(page.getByLabel('Box')).toBeChecked() is in no step, which the edit adds"]],
    ['adds one in a step', (s: string) => s.replace(box, `${box}\n    ${box}`), ['the step "The box is checked" asserts expect(page.getByLabel(\'Box\')).toBeChecked(), which the edit adds']],
    ['changes its matcher', (s: string) => s.replace('toBeChecked', 'toBeVisible'), ["in the step \"The box is checked\", it has expect(page.getByLabel('Box')).toBeVisible() for expect(page.getByLabel('Box')).toBeChecked()"]],
    ['turns it', (s: string) => s.replace('.toBeChecked', '.not.toBeChecked'), [expect.stringContaining('it has')]],
    ['catches its failure', (s: string) => s.replace(box, `${box}.catch(() => {})`), [expect.stringContaining('the edit takes that away')]],
    ['runs it only sometimes', (s: string) => s.replace(box, `if (await page.isVisible('a')) { ${box} }`), ["in the step \"The box is checked\", expect(page.getByLabel('Box')).toBeChecked() only runs sometimes now"]],
    ["loses the team's pattern", (s: string) => s.replace('getByText(/^[1-9]\\d* Results$/)', "getByText('Results')"), ['in the step "The count shows", what it looks at no longer says /^[1-9]\\d* Results$/']],
  ])('may not be an edit that %s', (_, change, said) => {
    expect(heal(change)).toEqual(said)
  })

  it("keeps the expected value, the code of one that can't be read included", () => {
    const value = (from: string, to: string) => {
      const was = script(step('The box is checked', `await expect(x).toHaveText(${from})`))
      return healCheckProblems(test, was, was.replace(from, to), { data: dataValuesOf([{ key: 'term', value: 'grants' }]) })
    }
    expect(value("'a'", "'b'")).toHaveLength(1)
    expect(value('name', 'other')).toHaveLength(1)
    expect(value('name', "'a'")).toHaveLength(1)
    expect(value("'a'", 'name')).toHaveLength(1)
    expect(value("'a  b'", "'a b'")).toEqual([])
    const held = script(step('The box is checked', "await expect(x).toHaveValue('a  b')"))
    expect(healCheckProblems(test, held, held.replace('a  b', 'a b'))).toHaveLength(1)
    expect(value('name', '(name)')).toEqual([])
    expect(value("'grants'", 'data.term')).toEqual([])
    expect(value('data.fresh', 'data.fresh ')).toEqual([])
    expect(value('/a/', '/a/i')).toHaveLength(1)
  })

  it('keeps each part of an address as it is', () => {
    const address = (from: string, to: string) => {
      const was = script(step('The box is checked', from))
      return healCheckProblems(test, was, was.replace(from, to))
    }
    expect(address('await expectUrl(page, asked)', 'await expectUrl(page, other)')).toHaveLength(1)
    const asked = "await expectUrl(page, { exactly: appUrl('/a'), matches: RE, params: { q: data.q } })"
    expect(address(asked, asked.replace('(page', '(page '))).toEqual([])
    for (const [from, to] of [["'/a'", "'/b'"], ['RE', 'OTHER'], ['data.q', 'data.p'], [', matches: RE', ''], [", params: { q: data.q }", ''], ["exactly: appUrl('/a'), ", '']] as const) {
      expect(address(asked, asked.replace(from, to))).toHaveLength(1)
    }
  })

  it("compares a value the code worked out too, since it is the script's own", () => {
    const was = script(step('The box is checked', 'expect(total).toBe(3)'))
    expect(healCheckProblems(test, was, was.replace('toBe(3)', 'toBeGreaterThan(0)'))).toHaveLength(1)
    expect(healCheckProblems(test, was, was.replace('expect(total).toBe(3)', 'await expect.poll(() => read()).toBe(3)'))).toEqual([])
  })

  it("keeps a person's changes: an assertion of their own, and a check they made another way", () => {
    const theirs = script(step('The count shows', "await expect(page.getByText('Results')).toBeVisible()"), step('Mine', box), `  ${box}`)
    expect(heal(s => s.replace("getByText('Results')", "getByTestId('r')"), theirs)).toEqual([])
    expect(heal(s => s.replace(`  ${box}\n})`, '})'), theirs)).toHaveLength(1)
    expect(heal(s => s.replace('"Mine"', '"Yours"'), theirs)).toHaveLength(2)
    // Its locator's own pattern, which the team's code doesn't have, may go.
    const own = script(step('The box is checked', "await expect(page.getByRole('button', { name: /save/i })).toBeVisible()"))
    expect(heal(s => s.replace('{ name: /save/i }', '{}'), own)).toEqual([])
  })

  it("keeps a check of the team's that is a wait or a throw", () => {
    const done = kept(['It is done', "page.waitForURL('/done')"], ['The box is checked'])
    const wait = "await page.waitForURL('/done')"
    const was = script(step('It is done', wait), step('The box is checked', box))
    expect(hasCheckSteps(done, was)).toBe(true)
    expect(hasCheckSteps(done, script(step('It is done', wait)))).toBe(true)
    expect(hasCheckSteps(kept(['It is done']), script(step('It is done', wait)))).toBe(false)
    const change = (from: string, to: string) => healCheckProblems(done, was, was.replace(from, to))
    expect(change(wait, "await page.waitForURL('/done', { timeout: 9000 })")).toEqual([])
    for (const [from, to] of [[wait, ''], ["'/done'", '/done|error/'], ['waitForURL', 'waitForLoadState'], [wait, `try { ${wait} } catch {}`], [wait, `if (late) ${wait}`]] as const) expect(change(from, to)).toHaveLength(1)
    const thrown = kept(['It is done', "throw new Error('no')"])
    const throws = script(step('It is done', "if (!ok) throw new Error('no')"))
    expect(healCheckProblems(thrown, throws, throws.replace("if (!ok) throw new Error('no')", ''))).toHaveLength(1)
    // A wait in any other step is the healer's to change.
    const waits = script(step('The box is checked', `${wait}\n    ${box}`))
    expect(healCheckProblems(done, waits, waits.replace(wait, ''))).toEqual([])
  })

  it('leaves the cleanup of a test that has one to its own rule', () => {
    const hook = `test.afterEach(async ({ page }) => { ${box} })\n${before}`
    expect(heal(s => s.replace(box, ''), hook)).toHaveLength(1)
    expect(heal(s => s.replace(box, ''), hook, { cleanup: true })).toEqual([])
  })

  it('knows a script with steps for its checks from one without', () => {
    expect(hasCheckSteps(test, before)).toBe(true)
    expect(hasCheckSteps(test, script(step('Open', box)))).toBe(false)
    expect(hasCheckSteps(test, script(step('The box is checked', "await page.click('a')")))).toBe(false)
  })

  it('names each planned check whose step is gone', () => {
    const planned: TypedAssertion[] = [words('The count shows'), { kind: 'checked', target: 'the box', value: true }, { kind: 'visible', target: 'x', value: true }]
    const was = script(step('The count shows', count), step('the box is checked', box))
    expect(checkStepsGone(planned, was, was)).toEqual({ had: planned.slice(0, 2), gone: [] })
    expect(checkStepsGone(planned, was, script(step('The count shows', "await page.click('a')"), step('the box is checked', box))).gone).toEqual(['The count shows'])
    expect(checkStepsGone(planned, was, script()).gone).toEqual(['The count shows', 'the box is checked'])
    expect(checkStepsGone(planned, script(), was)).toEqual({ had: [], gone: [] })
    // One that is a wait is there while its wait is, and an assertion made a wait is gone.
    const wait = "await page.waitForURL('/done')"
    const waits = script(step('The count shows', wait))
    expect(checkStepsGone(planned, waits, waits)).toEqual({ had: planned.slice(0, 1), gone: [] })
    expect(checkStepsGone(planned, waits, script(step('The count shows', "await page.click('a')"))).gone).toEqual(['The count shows'])
    expect(checkStepsGone(planned, was, was.replace(count, wait)).gone).toEqual(['The count shows'])
    expect(checkStepsGone(planned, was, was.replace(count, `${count}.catch(() => {})`)).gone).toEqual(['The count shows'])
    expect(checkStepsGone(planned, waits, waits.replace(wait, `${wait}.catch(() => {})`)).gone).toEqual(['The count shows'])
  })
})

describe("how many of a script's checks run only sometimes, though the team's code doesn't say so", () => {
  const CHECK = 'await expect(x).toBeVisible()'
  const of = (runs?: 'always' | 'sometimes') => keptTestOfSaved({
    name: 'T', mcpSteps: [{ expect: [words('A'), words('B')] }],
    sourceChecks: [{ words: 'A', code: 'expect(x).toBeVisible()', ...(runs ? { runs } : {}) }],
  })
  const said = (title: string, code = 'expect(x).toBeVisible()') => `the step "${title}" isn't the team's check: ${code} only runs sometimes, and the team's always runs`

  it.each([
    ['under a condition', `if (await y.isVisible()) ${CHECK}`],
    ['after a return', `if (await y.isHidden()) return\n    ${CHECK}`],
    ['in a loop that may go over nothing', `for (const x of await all()) { ${CHECK} }`],
    ['after `&&`', `(await y.isVisible()) && ${CHECK}`],
  ])('counts one %s', (_, body) => {
    expect(checksMadeSometimes(of(), script(step('A', body), step('B', CHECK)))).toEqual([said('A')])
    // Only one whose own code says so may be: it isn't counted, nor refused.
    expect(checksMadeSometimes(of('sometimes'), script(step('A', body), step('B', CHECK)))).toEqual([])
    expect(scriptCheckProblems(of(), script(step('A', body), step('B', CHECK)))).toEqual([])
  })

  it('counts one whose whole step is under a condition, and one in a function the step calls', () => {
    expect(checksMadeSometimes(of(), script(`  if (await y.isVisible()) {\n${step('A', CHECK)}\n  }`))).toEqual([said('A')])
    expect(checksMadeSometimes(of(), `const check = async (x) => { if (x) await expect(x).toBeVisible() }\n${script(step('A', 'await check(x)'))}`)).toEqual([said('A')])
  })

  it("counts a wait or an assert, and not a throw, nor a wait beside one that always runs", () => {
    const made = (code: string) => keptTestOfSaved({ name: 'T', mcpSteps: [{ expect: [words('The "A" list shows')] }], sourceChecks: [{ words: 'The "A" list shows', code }] })
    const wait = "await x.waitFor({ state: 'visible' })"
    expect(checksMadeSometimes(made(wait), script(step('The "A" list shows', `if (y) ${wait}`)))).toHaveLength(1)
    expect(checksMadeSometimes(made('assert.ok(x)'), script(step('The "A" list shows', 'if (y) assert.ok(x)')))).toHaveLength(1)
    expect(checksMadeSometimes(made(wait), script(step('The "A" list shows', `if (y) ${wait}\n    ${wait}`)))).toEqual([])
    expect(checksMadeSometimes(made("throw new Error('no list')"), script(step('The "A" list shows', "if (n === 0) throw new Error('no list')")))).toEqual([])
  })

  it('counts none that always runs, or is of a step that is not one of its checks, and tells two with one title apart', () => {
    expect(checksMadeSometimes(of(), script(step('A', CHECK), step('B', CHECK)))).toEqual([])
    expect(checksMadeSometimes(of(), script(step('Mine', `if (y) ${CHECK}`)))).toEqual([])
    const two = (second?: 'sometimes') => keptTestOfSaved({
      name: 'T', mcpSteps: [{ expect: [words('A'), words('A')] }],
      sourceChecks: [{ words: 'A', code: 'expect(x).toBeVisible()' }, { words: 'A', code: 'expect(x).toBeVisible()', ...(second ? { runs: second } : {}) }],
    })
    const both = script(step('A', `if (y) ${CHECK}`), step('A', `if (z) ${CHECK}`))
    expect(checksMadeSometimes(two('sometimes'), both)).toEqual([said('A')])
    expect(checksMadeSometimes(two('sometimes'), script(step('A', CHECK), step('A', `if (z) ${CHECK}`)))).toEqual([])
  })

  it("has no caught one to count, since the write check refuses a script with one", () => {
    const caught = script(step('A', 'await expect(x).toBeVisible().catch(() => {})'))
    expect(checksMadeSometimes(of(), caught)).toEqual([])
    expect(scriptCheckProblems(of(), caught).join()).toContain('has no assertion that fails the test')
  })
})

describe("a planned step named as the proposed test's own", () => {
  const said = (description: string) => ({ kind: 'freeform' as const, description })
  const visible = (target: string): TypedAssertion => ({ kind: 'visible', target, value: true })
  /** Five steps, one result each; step 5's is Funding instrument's count. */
  const proposed = {
    name: 'Filter drawer open and close behavior',
    steps: [
      { perform: 'Open the Search page.', expect: [said('The search input is visible')] },
      { perform: 'Click the Filters button.', expect: [said('The filter drawer is visible')] },
      { perform: 'Close the drawer with the close X button.', expect: [said('The filter drawer is not visible')] },
      { expect: [said('The Filters button is enabled')] },
      { perform: 'Open the drawer, select Grant and County governments, close the drawer with View results, and reopen it.', expect: [said('The Funding instrument filter count is 2')] },
    ],
    sourceTest: {
      file: 'filter-drawer-open-close.spec.ts',
      checks: [
        { words: 'The search input is visible', code: 'expect(getSearchInput(page)).toBeVisible()', check: visible('the search input') },
        { words: 'The Funding instrument filter count is 2', code: 'expectSelectedFilterCount(page, "fundingInstrument", 2)' },
      ],
    },
  }
  /** Ten planned steps: every other one checks, and step 9 checks result 5. */
  const planned = {
    name: proposed.name, file: 'tests/f.spec.ts', description: 'd',
    steps: [[1], [], [2], [], [3], [], [4], [], [5], []].map((checks, i) => ({ perform: `Do planned thing ${i + 1} on the page`, expect: [], checks })),
  } as unknown as PlaywrightPlanTest
  /** The same plan, saved: its steps carry the results' clauses. */
  const saved = withKeptChecks(planned, keptTestOfProposed(proposed)).test.steps!
  const name = (text: string) => inProposedSteps(text, saved, proposed)

  it("names the writer's step 9 as the proposed test's step 5, with its first words, and leaves a count alone", () => {
    expect(name("Funding instrument count of 2 at step 9 requires selecting 'other'."))
      .toBe("Funding instrument count of 2 at step 5 (\"Open the drawer, select Grant and County governments…\") requires selecting 'other'.")
  })

  it('names both of two step numbers, and keeps a capital', () => {
    expect(name('Step 3 closed it, but step 9 needs Other.'))
      .toBe('Step 2 ("Click the Filters button.") closed it, but step 5 ("Open the drawer, select Grant and County governments…") needs Other.')
  })

  it('gives a step that checks nothing the next one\'s step, and one after the last the last one\'s', () => {
    expect(proposedStepsOf(saved, proposed)).toEqual([1, 2, 2, 3, 3, 4, 4, 5, 5, 5])
    expect(name('step 2 and then step 10')).toBe('step 2 ("Click the Filters button.") and then step 5 ("Open the drawer, select Grant and County governments…")')
  })

  it.each([
    'steps 3 to 5', 'step 3 to 5', 'step 3-5', 'step 3 – 5', 'step 2 of 4', 'steps 3 and 4', 'step 3 and 4', 'step 3, 4',
    'step 11', 'step 0', 'a count of 2', 'Step two', 'sub-step 3', 'footstep 3',
  ])('leaves "%s" as written', text => {
    expect(name(text)).toBe(text)
  })

  it('finds a result a saved plan checks twice, as a loop does, in both steps', () => {
    const twice = withKeptChecks({ ...planned, steps: [[1], [1], [2]].map(checks => ({ perform: 'p', expect: [], checks })) } as unknown as PlaywrightPlanTest, keptTestOfProposed(proposed)).test.steps!
    expect(proposedStepsOf(twice, proposed)).toEqual([1, 1, 2])
  })

  it('quotes a step that only checks by its first check', () => {
    expect(name('step 7 failed')).toBe('step 4 ("The Filters button is enabled") failed')
  })

  it("names a step in an unsaved plan's differences by the results it lists, and the planner is still told the plan's numbers", () => {
    const withOwn = { ...planned, steps: planned.steps!.map((s, i) => (i === 7 ? { ...s, expect: [visible('the badge')] } : s)) } as PlaywrightPlanTest
    const problems = keptTestProblems({ suites: [{ name: 's', tests: [withOwn] }] }, () => keptTestOfProposed(proposed), () => false)
    expect(problems[0]!.problems).toEqual([
      'step 8 adds a check of its own, "the badge is visible"',
      'step 10 comes after its last check, "Do planned thing 10 on the page"',
    ])
    expect(problems[0]!.problems.map(p => inProposedSteps(p, withOwn.steps!, proposed))).toEqual([
      'step 5 ("Open the drawer, select Grant and County governments…") adds a check of its own, "the badge is visible"',
      'step 5 ("Open the drawer, select Grant and County governments…") comes after its last check, "Do planned thing 10 on the page"',
    ])
    expect(keptTestProblemsMessage(problems)).toContain('step 8 adds a check of its own')
  })

  describe('a test proposed from a document, whose checks the plan reworded', () => {
    const fromDoc = { name: 'Finds a stopword', steps: [{ perform: 'Search for "the"', expect: [said('Results show')] }] }
    const steps = [
      { perform: 'Type "the" into the search box and press Enter right away', expect: [visible('the results list')] },
      { perform: 'Read the count', expect: [] },
      { perform: 'Open the first result', expect: [visible('the document')] },
    ]
    const doc = (text: string) => inProposedSteps(text, steps, fromDoc)

    it('names a step by its own first words, with no number', () => {
      expect(proposedStepsOf(steps, fromDoc)).toEqual([undefined, undefined, undefined])
      expect(doc('The page never moved at step 3.')).toBe('The page never moved at the step "Open the first result".')
      expect(doc('Step 1 typed nothing')).toBe('The step "Type "the" into the search box and press…" typed nothing')
      expect(doc('In the step 2, nothing changed')).toBe('In the step "Read the count", nothing changed')
    })

    it('still names the step the plan kept word for word', () => {
      const kept = [{ perform: 'Search', expect: [{ kind: 'freeform', text: 'Results show' } as TypedAssertion] }, { perform: 'Wait', expect: [] }]
      expect(inProposedSteps('step 2 timed out', kept, fromDoc)).toBe('step 1 ("Search for "the"") timed out')
    })
  })
})
