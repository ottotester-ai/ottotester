/**
 * Number checks (`number_saved` / `number_compare`): the rules between
 * steps that one clause cannot check alone, and the sentences every
 * reader sees. The planner's `done` call and the editor's save both run
 * `findSavedNumberProblems`; the step editor runs a word-for-word mirror,
 * so the messages here are the ones a tester reads.
 */
import { describe, expect, it } from 'vitest'
import {
  findSavedNumberProblems,
  renderAssertion,
  savedNumberKey,
  type TypedAssertion,
} from '@server/db/models/mcpStep.js'

const save = (name: string) => ({ kind: 'number_saved', target: 'the results total', measure: 'shown', name })
const compareWith = (against: string) =>
  ({ kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'greater_than', against })
const step = (...expect: unknown[]) => ({ perform: 'x', expect })

describe('findSavedNumberProblems', () => {
  it('passes a comparison with a number saved in an earlier step', () => {
    expect(findSavedNumberProblems([step(save('AND total')), step(compareWith('AND total'))])).toEqual([])
  })

  it('matches the saved name ignoring capitals and spaces at either end', () => {
    expect(findSavedNumberProblems([step(save('AND total')), step(compareWith(' and TOTAL '))])).toEqual([])
    expect(savedNumberKey(' AND total ')).toBe(savedNumberKey('and total'))
  })

  it('refuses a comparison with a name saved only in a later step', () => {
    expect(findSavedNumberProblems([step(compareWith('AND total')), step(save('AND total'))])).toEqual([
      'Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    ])
  })

  it('refuses a comparison with a name saved in the same step', () => {
    expect(findSavedNumberProblems([step(save('AND total'), compareWith('AND total'))])).toEqual([
      'Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    ])
  })

  it('refuses a second save of the same name, in another step or the same one', () => {
    expect(findSavedNumberProblems([step(save('AND total')), step(save('and total '))])).toEqual([
      'Step 2 saves a number called "and total", but step 1 already saves one by that name.',
    ])
    expect(findSavedNumberProblems([step(save('AND total'), save('AND TOTAL'))])).toEqual([
      'Step 1 saves a number called "AND TOTAL", but this step already saves one by that name.',
    ])
  })

  it('refuses a save with no name, and a comparison with both or neither of a saved and a fixed number', () => {
    const both = { ...compareWith('AND total'), value: 3 }
    const neither = { kind: 'number_compare', target: 't', measure: 'shown', op: 'equals' }
    expect(findSavedNumberProblems([step(save('  ')), step(both), step(neither)])).toEqual([
      'Step 1 saves a number without a name.',
      'Step 2 has a number comparison that needs either a saved number or a fixed number, not both.',
      'Step 3 has a number comparison that needs either a saved number or a fixed number, not both.',
    ])
  })

  it('counts a blank saved name as given, so it cannot sit beside a fixed number', () => {
    const blankAndFixed = { ...compareWith('  '), value: 1 }
    expect(findSavedNumberProblems([step(blankAndFixed)])).toEqual([
      'Step 1 has a number comparison that needs either a saved number or a fixed number, not both.',
    ])
    expect(findSavedNumberProblems([step(compareWith('  '))])).toEqual([
      'Step 1 compares with a saved number but does not say which one.',
    ])
  })

  it('refuses a fixed number that is not a number', () => {
    const text = { kind: 'number_compare', target: 't', measure: 'shown', op: 'equals', value: '5' }
    expect(findSavedNumberProblems([step(text)])).toEqual(['Step 1 compares with a fixed number that is not a number.'])
  })

  it('leaves a shape that is not a list of steps to the schema validators', () => {
    expect(findSavedNumberProblems({ perform: 'x' })).toEqual([])
    expect(findSavedNumberProblems([{ perform: 'x', expect: 'oops' }, null])).toEqual([])
  })

  it('passes a comparison with a fixed number, and steps with no number checks', () => {
    const fixed = { kind: 'number_compare', target: 't', measure: 'elements', op: 'equals', value: 25 }
    expect(findSavedNumberProblems([step(fixed), step({ kind: 'visible', target: 't', value: true }), {}]))
      .toEqual([])
  })
})

describe('renderAssertion — number checks', () => {
  it('reads a save of a shown number and of a count', () => {
    expect(renderAssertion(save('AND total') as TypedAssertion)).toBe('save the number in the results total as "AND total"')
    expect(renderAssertion({ kind: 'number_saved', target: 'the result rows', measure: 'elements', name: 'rows' }))
      .toBe('save the count of the result rows as "rows"')
  })

  it('reads each comparison, against a saved name or a fixed number', () => {
    expect(renderAssertion(compareWith('AND total') as TypedAssertion))
      .toBe('the number in the results total is more than "AND total"')
    const c = { kind: 'number_compare', target: 'the result rows', measure: 'elements' } as const
    expect(renderAssertion({ ...c, op: 'less_than', value: 10 })).toBe('the count of the result rows is less than 10')
    expect(renderAssertion({ ...c, op: 'equals', value: 25 })).toBe('the count of the result rows equals 25')
    expect(renderAssertion({ ...c, op: 'not_equals', against: 'before' })).toBe('the count of the result rows does not equal "before"')
  })
})
