/**
 * The selector cleanup for proposed tests. Wrongly matching prose is the
 * whole risk of this pass, so the non-matches matter as much as the matches.
 */
import { describe, it, expect } from 'vitest'
import {
  stripSelectorAsides,
  sanitizeSelectors,
  selectorFindingsLog,
} from '../sanitizeSelectors.js'
import type { ProposedCandidateRaw } from '../proposeCandidates.js'

describe('a selector that is an aside is removed', () => {
  it.each([
    ['a class in parentheses', 'Click the Login button (`.btn-primary`)', 'Click the Login button', 'class'],
    ['an id in parentheses', 'Click the Login button (#login)', 'Click the Login button', 'id'],
    ['an attribute after "using"', 'Fill the Email field using `[name="email"]`', 'Fill the Email field', 'attribute'],
    ['an XPath after "with the selector"', "Click the Save button with the selector //button[@type='submit']", 'Click the Save button', 'xpath'],
    ['an id after a quoted name', "Click 'Save' (#save)", "Click 'Save'", 'id'],
    ['an XPath with a spaced predicate', "Click the Save button using //button[@aria-label = 'Save']", 'Click the Save button', 'xpath'],
    ['an XPath before a final period', "Click the Save button using //button[@type='submit'].", 'Click the Save button.', 'xpath'],
    ['a class mid-sentence, after the element', 'The dashboard heading (`h1.page-title`) shows', 'The dashboard heading shows', 'class'],
    ['a tagged class after "via"', 'Open the menu via `button.menu-toggle`', 'Open the menu', 'class'],
    ['a selector before a final period', 'Check the success message (`#flash-msg`).', 'Check the success message.', 'id'],
    ['an id after "locator"', 'Read the total from the Summary panel locator `#order-total`', 'Read the total from the Summary panel', 'id'],
  ])('%s', (_label, input, output, kind) => {
    expect(stripSelectorAsides(input)).toEqual({ text: output, found: [{ kind, outcome: 'removed' }] })
  })
})

describe('a selector that is the target stays', () => {
  it.each([
    ['a class as the object', 'Click `.btn-primary`', 'class'],
    ['an id as the object', 'Click #login', 'id'],
    ['an attribute mid-sentence', 'Type the email into `[name="email"]` and press Enter', 'attribute'],
    ['an id in parentheses after only a verb', 'Click (#login)', 'id'],
    ['an id after a lead word and only a verb', 'Click using #login', 'id'],
    ['an id after a sentence ending in a verb', 'The dashboard heading shows using `#page-title`', 'id'],
  ])('%s', (_label, input, kind) => {
    expect(stripSelectorAsides(input)).toEqual({ text: input, found: [{ kind, outcome: 'kept' }] })
  })

  it('keeps the spacing of text outside the cut, quoted values included', () => {
    expect(stripSelectorAsides('Type "a  b" into the Email field (#email)')).toEqual({
      text: 'Type "a  b" into the Email field', found: [{ kind: 'id', outcome: 'removed' }],
    })
    expect(stripSelectorAsides('Type "a  b" into #login')).toEqual({ text: 'Type "a  b" into #login', found: [{ kind: 'id', outcome: 'kept' }] })
  })

  it.each([
    ['typed into a field', 'Type "Login button (#login)" into the Message field'],
    ['expected in a check', 'The banner reads "Saved with the Save button (#save)"'],
    ['in single quotes', "Enter 'Login button (#login)' as the note"],
  ])('leaves a selector inside a quoted value alone, %s', (_label, text) => {
    const result = stripSelectorAsides(text)
    expect(result.text).toBe(text)
    expect(result.found.every(f => f.outcome === 'kept')).toBe(true)
  })

  it('stays when cutting would leave no letters', () => {
    expect(stripSelectorAsides('(`.alert-success`)')).toEqual({ text: '(`.alert-success`)', found: [{ kind: 'class', outcome: 'kept' }] })
  })
})

describe('prose that only looks like a selector is unchanged', () => {
  it.each([
    'Mark the ticket as the #1 priority',
    'Paste the C# code into the editor',
    'The banner turns #fff when dismissed (#fff)',
    'Install v2.5 from the Downloads page',
    'Save the form.',
    'Open the .NET settings page',
    'Choose e.g. the first option',
    'Check the total reads $1,200.50',
  ])('%s', text => {
    expect(stripSelectorAsides(text)).toEqual({ text, found: [] })
  })
})

describe('sanitizeSelectors over proposed tests', () => {
  const test = (steps: ProposedCandidateRaw['steps']): ProposedCandidateRaw => ({
    name: 'Sign in', description: 'Sign in with a valid account.', intent: 'happy-path', tags: ['authentication'], steps,
  })

  it('cleans step actions and checks, keeps every step and check, and reports by test position', () => {
    const input = [
      test([{ perform: 'Open the login page', expect: [{ kind: 'freeform', description: 'The login form shows' }] }]),
      test([{
        perform: 'Click the Login button (`#login`)',
        expect: [
          { kind: 'freeform', description: 'The dashboard heading (`h1.page-title`) shows' },
          { kind: 'freeform', description: 'Click `.btn-primary`' },
        ],
      }]),
    ]
    const result = sanitizeSelectors(input)
    expect(result.candidates[0]).toEqual(input[0])
    expect(result.candidates[1].steps).toEqual([{
      perform: 'Click the Login button',
      expect: [
        { kind: 'freeform', description: 'The dashboard heading shows' },
        { kind: 'freeform', description: 'Click `.btn-primary`' },
      ],
    }])
    expect(result.findings).toEqual([
      { candidateIndex: 1, kind: 'id', outcome: 'removed' },
      { candidateIndex: 1, kind: 'class', outcome: 'removed' },
      { candidateIndex: 1, kind: 'class', outcome: 'kept' },
    ])
    // The input is not changed.
    expect(input[1].steps![0].perform).toBe('Click the Login button (`#login`)')
  })

  it('leaves a test with no steps alone', () => {
    const noSteps: ProposedCandidateRaw = { name: 'n', description: 'd', intent: 'negative', tags: [] }
    expect(sanitizeSelectors([noSteps])).toEqual({ candidates: [noSteps], findings: [] })
  })
})

describe('the log line', () => {
  it('names position, kind and outcome, and no selector text', () => {
    const line = selectorFindingsLog([
      { candidateIndex: 1, kind: 'attribute', outcome: 'removed' },
      { candidateIndex: 3, kind: 'class', outcome: 'kept' },
    ])
    expect(line).toBe('[candidate-selectors] found 2 selector(s), removed 1: #1 attribute removed; #3 class left as it was')
  })

  it('is nothing when nothing was found', () => {
    expect(selectorFindingsLog([])).toBeUndefined()
  })
})
