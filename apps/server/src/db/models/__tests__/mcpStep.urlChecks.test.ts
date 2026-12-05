/**
 * URL checks (`url_matches`, `url_param_equals`, `url_equals`): the words
 * every reader sees, what the planner's schema takes, and that the saved
 * subdoc keeps a parameter's name. Real Mongoose, no live connection: a
 * field the subdoc doesn't name is dropped with no error, so a mocked model
 * would pass without it.
 */
import { describe, expect, it } from 'vitest'
import { ASSERTION_CANONICAL_KEYS, renderAssertion, typedAssertionSchema, type TypedAssertion } from '../mcpStep.js'
import { TestCase } from '../TestCase.js'

const PARAM: TypedAssertion = { kind: 'url_param_equals', param: 'query', value: 'laptops' }
const WHOLE: TypedAssertion = { kind: 'url_equals', value: '/search?query=laptops' }

describe('renderAssertion', () => {
  it('says which of the three checks it is', () => {
    expect(renderAssertion({ kind: 'url_matches', pattern: '/search' })).toBe('URL matches "/search"')
    expect(renderAssertion(PARAM)).toBe('URL parameter "query" is "laptops"')
    expect(renderAssertion(WHOLE)).toBe('URL is exactly "/search?query=laptops"')
  })
})

describe('typedAssertionSchema', () => {
  it('takes both kinds, and an empty value of a parameter', () => {
    expect(typedAssertionSchema.parse(PARAM)).toEqual(PARAM)
    expect(typedAssertionSchema.parse(WHOLE)).toEqual(WHOLE)
    expect(typedAssertionSchema.parse({ ...PARAM, value: '' })).toEqual({ ...PARAM, value: '' })
  })

  it('refuses a parameter or an address with no name, and a field of another kind', () => {
    for (const bad of [
      { ...PARAM, param: ' ' },
      { kind: 'url_param_equals', value: 'laptops' },
      { kind: 'url_param_equals', param: 'query' },
      { ...PARAM, pattern: '/search' },
      { ...WHOLE, value: ' ' },
      { ...WHOLE, param: 'query' },
    ]) {
      expect(typedAssertionSchema.safeParse(bad).success).toBe(false)
    }
  })
})

describe('a saved test', () => {
  const saved = (expect: TypedAssertion[]) => {
    const doc = new TestCase({
      _id: 'tc-1', workspaceId: 'ws-1', planId: 'p', applicationId: 'a', variantId: 'v', name: 'Search',
      mcpSteps: [{ perform: 'Search', expect }], cleanupSteps: [{ perform: 'Clear', expect }],
    })
    const problems = Object.keys(doc.validateSync()?.errors ?? {}).filter(path => /expect/.test(path))
    return { problems, row: doc.toObject() as unknown as { mcpSteps: Array<{ expect: unknown[] }>; cleanupSteps: Array<{ expect: unknown[] }> } }
  }

  it('keeps both kinds whole, the parameter included', () => {
    const { problems, row } = saved([PARAM, WHOLE])
    expect(problems).toEqual([])
    expect(row.mcpSteps[0]!.expect).toEqual([PARAM, WHOLE])
    expect(row.cleanupSteps[0]!.expect).toEqual([PARAM, WHOLE])
  })

  it('is as it was before for every other kind', () => {
    const { row } = saved([{ kind: 'url_matches', pattern: '/search' }])
    expect(row.mcpSteps[0]!.expect).toEqual([{ kind: 'url_matches', pattern: '/search' }])
  })
})

describe('ASSERTION_CANONICAL_KEYS', () => {
  it('tells two checks apart by their parameter alone', () => {
    const text = (a: TypedAssertion) => JSON.stringify(a, ASSERTION_CANONICAL_KEYS)
    expect(text({ ...PARAM, param: 'q' } as TypedAssertion)).not.toBe(text(PARAM))
    expect(text({ value: 'laptops', param: 'query', kind: 'url_param_equals' })).toBe(text(PARAM))
  })
})
