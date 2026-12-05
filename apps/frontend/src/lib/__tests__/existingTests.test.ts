/**
 * What a zip's row says about the tests that got no proposed test: when it
 * asks for a look, how it counts them, and how it groups them.
 */
import { describe, it, expect } from 'vitest'
import { needsCheck, notProposedByFile, notProposedParts, notProposedSentence, proposesSentence } from '../existingTests'
import type { ReferenceDocPart } from '@/types'

let n = 0
/** One test of a file that got no proposed test. */
function test(file: string, block: number, title: string | undefined, unreadReason: string): ReferenceDocPart {
  return { id: `p${++n}`, title: title ?? file, sourceTest: { file, block, ...(title ? { title } : {}) }, unreadReason, unreadBy: 'proposer' }
}
/** A whole file that got no proposed test. */
function wholeFile(file: string, unreadReason: string): ReferenceDocPart {
  return { id: `p${++n}`, title: file, sourceTest: { file }, unreadReason, unreadBy: 'reader' }
}
const proposed: ReferenceDocPart = { id: 'ok', title: 'signs in', sourceTest: { file: 'login.spec.ts', block: 0, title: 'signs in' } }

describe('needsCheck', () => {
  const extractorVersion = 'playwright-suite@2'

  it('is set by a test with no proposed test', () => {
    expect(needsCheck({ extractorVersion, parts: [proposed, test('a.spec.ts', 0, 'one', 'It x.')] })).toBe(true)
    expect(needsCheck({ extractorVersion, parts: [proposed] })).toBe(false)
    expect(needsCheck({ extractorVersion })).toBe(false)
  })

  it('is set by an import that may have been read wrongly, code left out of a read, or a zip the older reader read', () => {
    expect(needsCheck({ extractorVersion, parts: [proposed], importsUnsure: true })).toBe(true)
    expect(needsCheck({ extractorVersion, parts: [proposed, { ...proposed, id: 'cut', codeLeftOut: true }] })).toBe(true)
    expect(needsCheck({ extractorVersion: 'playwright-suite@1', parts: [proposed] })).toBe(true)
  })
})

describe('notProposedSentence', () => {
  const one = test('a.spec.ts', 0, 'one', 'It x.')
  const two = test('a.spec.ts', 1, 'two', 'It x.')
  const file = wholeFile('b.spec.ts', 'It y.')
  const file2 = wholeFile('c.spec.ts', 'It y.')

  it.each([
    [[one], "1 test couldn't be turned into a proposed test."],
    [[one, two], "2 tests couldn't be turned into proposed tests."],
    [[file], "1 test file couldn't be turned into a proposed test."],
    [[file, file2], "2 test files couldn't be turned into proposed tests."],
    [[one, file], "1 test and 1 test file couldn't be turned into proposed tests."],
    [[one, two, file, file2], "2 tests and 2 test files couldn't be turned into proposed tests."],
  ])('counts tests and whole files apart (%#)', (parts, sentence) => {
    expect(notProposedSentence(parts, { soFar: false })).toBe(sentence)
  })

  it('says so far while the read is not over', () => {
    expect(notProposedSentence([one], { soFar: true })).toBe("1 test couldn't be turned into a proposed test so far.")
  })
})

describe('notProposedByFile', () => {
  it("groups by file in the suite's order, and writes a reason a file's tests share once", () => {
    const parts = [
      test('b.spec.ts', 0, 'first', 'It x.'),
      test('b.spec.ts', 1, 'second', 'It y.'),
      test('b.spec.ts', 2, 'third', 'It x.'),
      wholeFile('a.spec.ts', "It can't be read."),
      test('c.spec.ts', 0, 'fourth', 'It x.'),
    ]
    expect(notProposedByFile(parts).map(f => ({ ...f, reasons: f.reasons.map(r => [r.reason, r.tests.map(t => t.name)]) }))).toEqual([
      { file: 'b.spec.ts', wholeFile: false, tests: 3, reasons: [['It x.', ['“first”', '“third”']], ['It y.', ['“second”']]] },
      { file: 'a.spec.ts', wholeFile: true, tests: 0, reasons: [["It can't be read.", []]] },
      { file: 'c.spec.ts', wholeFile: false, tests: 1, reasons: [['It x.', ['“fourth”']]] },
    ])
  })

  it('names a test with no title by its place in the file, and keeps two tests with one title apart', () => {
    const parts = [test('a.spec.ts', 2, undefined, 'It x.'), test('a.spec.ts', 3, 'same', 'It x.'), test('a.spec.ts', 4, 'same', 'It x.')]
    const tests = notProposedByFile(parts)[0]!.reasons[0]!.tests
    expect(tests.map(t => t.name)).toEqual(['Test 3', '“same”', '“same”'])
    expect(new Set(tests.map(t => t.id)).size).toBe(3)
  })

  it('holds every test, however many', () => {
    const parts = Array.from({ length: 408 }, (_, i) => test(`f${i % 96}.spec.ts`, i, `t${i}`, 'It x.'))
    const files = notProposedByFile(parts)
    expect(files).toHaveLength(96)
    expect(files.flatMap(f => f.reasons.flatMap(r => r.tests))).toHaveLength(408)
  })
})

describe('notProposedParts', () => {
  it('leaves out the tests that were proposed', () => {
    const left = test('a.spec.ts', 0, 'one', 'It x.')
    expect(notProposedParts({ parts: [proposed, left] })).toEqual([left])
    expect(notProposedParts({})).toEqual([])
  })
})

describe('a test split for running signed in and signed out', () => {
  const halves = (file: string, block: number | undefined, outReason?: string, inReason?: string): ReferenceDocPart[] => [
    { id: `in-${file}`, title: file, sourceTest: { file, ...(block !== undefined ? { block } : {}), signedIn: true }, ...(inReason ? { unreadReason: inReason, unreadBy: 'proposer' as const } : {}) },
    { id: `out-${file}`, title: `${file} (signed out)`, sourceTest: { file, ...(block !== undefined ? { block } : {}), signedIn: false }, ...(outReason ? { unreadReason: outReason, unreadBy: 'proposer' as const } : {}) },
  ]

  it('says a zip proposes two for one, only where one was split', () => {
    expect(proposesSentence({ proposePer: 'file', parts: [...halves('a.spec.ts', undefined), proposed] }))
      .toBe('One proposed test for each test file, two where it runs signed in and signed out')
    expect(proposesSentence({ proposePer: 'block', parts: halves('a.spec.ts', 0) }))
      .toBe('One proposed test for each test, two where it runs signed in and signed out')
    expect(proposesSentence({ proposePer: 'file', parts: [proposed] })).toBe('One proposed test for each test file')
    expect(proposesSentence({ proposePer: 'block' })).toBe('One proposed test for each test')
  })

  it('counts and lists a file or a test that got none once, whichever half', () => {
    const left = notProposedParts({ parts: [...halves('a.spec.ts', undefined, 'It x.', 'It y.'), ...halves('b.spec.ts', 2, 'It z.'), proposed] })
    expect(left.map(p => p.id)).toEqual(['in-a.spec.ts', 'out-b.spec.ts'])
    expect(notProposedSentence(left, { soFar: false })).toBe("1 test and 1 test file couldn't be turned into proposed tests.")
    expect(notProposedByFile(left).map(f => [f.file, f.wholeFile, f.tests])).toEqual([['a.spec.ts', true, 0], ['b.spec.ts', false, 1]])
  })
})
