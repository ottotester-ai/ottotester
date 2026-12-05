/**
 * The spec scanner's calls, cleanup hook and argument ranges: what the
 * healer's edit guard compares for a cleanup repair. The test-body cases
 * live with the start-page rewrite they serve (`alignFirstGoto.test.ts`).
 */
import { describe, it, expect } from 'vitest'
import {
  callArgumentRanges,
  callArguments,
  callRanges,
  cleanupHookCallback,
  cleanupHookRange,
  outsideRanges,
  plainStringAt,
  objectLiteralProperties,
  arrayLiteralItems,
  statementAt,
} from '@server/application/scriptProcessing/specScanner.js'

const HOOK = `test.afterEach(async ({ page }) => {
  // cleanUpAfterTest( in a comment doesn't count
  await cleanUpAfterTest({
    exists: async (name) => { await page.goto('https://x.test/list'); return /[)]/.test(name) },
    remove: async () => {},
  })
})`
const SPEC = `import { test } from '@playwright/test'
test.afterEach(async () => { console.log('pause') })
${HOOK}
test('Add a new employee', async ({ page }) => {
  noteCreateAttempt(data.firstName)
  console.log("noteCreateAttempt(not a call)")
  await page.getByRole('button', { name: 'Save' }).click()
})
`

describe('callRanges', () => {
  it('finds each real call, skipping comments, strings and other callees', () => {
    const notes = callRanges(SPEC, 'noteCreateAttempt')
    expect(notes).toHaveLength(1)
    expect(SPEC.slice(notes[0]!.start, notes[0]!.end)).toBe('noteCreateAttempt(data.firstName)')
    expect(callRanges(SPEC, 'test.afterEach')).toHaveLength(2)
    expect(callRanges(SPEC, 'test')).toHaveLength(1)
  })
})

describe('cleanupHookRange', () => {
  it('is the hook holding a real cleanUpAfterTest call, not the first hook', () => {
    const hook = cleanupHookRange(SPEC)!
    expect(SPEC.slice(hook.start, hook.end)).toBe(HOOK)
  })

  it('is undefined when the call is only in a comment or a string', () => {
    expect(cleanupHookRange("test.afterEach(async () => {\n  // await cleanUpAfterTest({})\n})")).toBeUndefined()
    expect(cleanupHookRange("test.afterEach(async () => { log('cleanUpAfterTest(x)') })")).toBeUndefined()
  })
})

describe('callArgumentRanges', () => {
  it('is the text between the brackets', () => {
    const [arg] = callArgumentRanges(SPEC, 'noteCreateAttempt')
    expect(SPEC.slice(arg!.start, arg!.end)).toBe('data.firstName')
  })
})

describe('callArguments', () => {
  it('splits at the commas directly inside the brackets, never one nested, quoted or in a comment', () => {
    const source = "f(a, { b: 1, c: [2, 3] }, 'd, e', /* x, y */ g(h, i) , )"
    const [call] = callRanges(source, 'f')
    expect(callArguments(source, call!).map(r => source.slice(r.start, r.end)))
      .toEqual(['a', '{ b: 1, c: [2, 3] }', "'d, e'", '/* x, y */ g(h, i)'])
  })

  it('finds none in an empty call', () => {
    const [call] = callRanges('f(  )', 'f')
    expect(callArguments('f(  )', call!)).toEqual([])
  })
})

describe('cleanupHookCallback', () => {
  const hookWith = (callback: string, after = '') =>
    `test.afterEach(${callback}${after})\n`
  const BODY = '{\n  await cleanUpAfterTest({ exists: async () => true, remove: async () => {} })\n}'

  it('is the hook\'s function: an arrow or a function expression', () => {
    for (const callback of [`async ({ page }) => ${BODY}`, `async function cleanUp({ page }) ${BODY}`, `page => ${BODY}`]) {
      const source = hookWith(callback)
      const found = cleanupHookCallback(source)!
      expect(source.slice(found.start, found.end)).toBe(callback)
    }
  })

  it('is undefined when code is wrapped around the function, so that code counts as outside it', () => {
    expect(cleanupHookCallback(hookWith(`(setUp(), async () => ${BODY})`))).toBeUndefined()
    expect(cleanupHookCallback(hookWith(`function () ${BODY} || setUp()`))).toBeUndefined()
  })

  it('leaves out another argument of the hook\'s call', () => {
    const callback = `async () => ${BODY}`
    const source = hookWith(callback, ', setUp()')
    const found = cleanupHookCallback(source)!
    expect(source.slice(found.start, found.end)).toBe(callback)
  })
})

describe('outsideRanges', () => {
  it('blanks each range to one marker, so only text outside them is compared', () => {
    expect(outsideRanges('abcdefgh', [{ start: 5, end: 7 }, { start: 1, end: 3 }])).toBe('a\u0000de\u0000h')
  })

  it('counts a range inside another once', () => {
    expect(outsideRanges('abcdefgh', [{ start: 1, end: 7 }, { start: 2, end: 4 }])).toBe('a\u0000h')
  })
})

describe('plainStringAt', () => {
  const at = (s: string) => plainStringAt(s, { start: 0, end: s.length })
  it('reads a quoted string or a template with nothing built in', () => {
    expect(at("'Pat Kim'")).toBe('Pat Kim')
    expect(at("'O\\'Neil'")).toBe("O'Neil")
    expect(at('`plain`')).toBe('plain')
  })
  it('reads nothing built, and nothing that is not one whole string', () => {
    expect(at('`u-${id}`')).toBeUndefined()
    expect(at("'a' + 'b'")).toBeUndefined()
    expect(at('data.name')).toBeUndefined()
  })
  // Built from a backslash so this file holds no escape a tool could turn
  // into a raw character.
  const BS = String.fromCharCode(92)
  const quoted = (...parts: string[]) => `'${parts.join('')}'`
  it('reads every escape the way JavaScript does', () => {
    expect(at(quoted('caf', BS, 'u00e9'))).toBe('caf' + String.fromCharCode(0xe9))
    expect(at(quoted(BS, 'x41', BS, 'u{42}'))).toBe('AB')
    expect(at(quoted(BS, 'u{1F600}'))).toBe(String.fromCodePoint(0x1f600))
    expect(at(quoted('a', BS, '0b'))).toBe('a' + String.fromCharCode(0) + 'b')
    expect(at(quoted('a', BS, 'qb', BS, BS))).toBe('aqb' + BS)
    expect(at(quoted('line', BS, '\n', 'next'))).toBe('linenext')
  })
  it('reads nothing with an old octal escape or a broken one', () => {
    expect(at(quoted(BS, '1'))).toBeUndefined()
    expect(at(quoted(BS, '01'))).toBeUndefined()
    expect(at(quoted(BS, 'xZ1'))).toBeUndefined()
    expect(at(quoted(BS, 'u12'))).toBeUndefined()
  })
})

describe('objectLiteralProperties and arrayLiteralItems', () => {
  it('lists plain keys with their values, and skips shorthand and spreads', () => {
    const src = "{ name: 'Days', 'exact': true, hasText, ...rest, label: x ? 'a' : 'b' }"
    const props = objectLiteralProperties(src, { start: 0, end: src.length })!
    expect(props.map(p => [p.key, src.slice(p.value.start, p.value.end)])).toEqual([
      ['name', "'Days'"],
      ['exact', 'true'],
      ['label', "x ? 'a' : 'b'"],
    ])
  })
  it('reads only one whole literal', () => {
    const src = '{ a: 1 }.a'
    expect(objectLiteralProperties(src, { start: 0, end: src.length })).toBeUndefined()
    const list = "['red', { label: 'blue' }]"
    expect(arrayLiteralItems(list, { start: 0, end: list.length })!.map(r => list.slice(r.start, r.end))).toEqual(["'red'", "{ label: 'blue' }"])
  })
})

describe('statementAt', () => {
  const src = `test('t', async ({ page }) => {
  await expect(page.getByText('Saved')).toBeVisible()
  await page
    .getByLabel('Days')
    .fill('10')
  await test.step('s', async () => {
    await page.goto('/x')
  })
})`
  it('starts a statement at a line break that ends a line, not at one that goes on', () => {
    const fill = src.indexOf('.fill')
    expect(src.slice(statementAt(src, fill).start, fill).trim()).toBe("await page\n    .getByLabel('Days')")
  })
  it('names the block a statement sits in', () => {
    const body = src.indexOf('{', src.indexOf('=>'))
    expect(statementAt(src, src.indexOf('.fill')).open).toBe(body)
    expect(statementAt(src, src.indexOf('.goto')).open).not.toBe(body)
  })
})
