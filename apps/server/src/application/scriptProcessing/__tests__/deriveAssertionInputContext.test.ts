/**
 * Tests for `deriveAssertionInputContext`.
 *
 * The deriver walks `mcpSteps[].expect[]` and emits one
 * `(stepIndex, assertionIndex)` patch per TypedAssertion whose
 * literal `value` contains an input row's column value verbatim.
 * Echo-back / single-column attribution is the contract;
 * computed-numeric and arithmetic relationships are out of scope by
 * design (see file-level docstring).
 */
import { describe, it, expect } from 'vitest'
import { deriveAssertionInputContext } from '../deriveAssertionInputContext.js'
import type { IMcpStep } from '@server/db/models/mcpStep.js'

const stepWith = (expects: IMcpStep['expect']): IMcpStep => ({
  perform: '',
  expect: expects,
})

describe('deriveAssertionInputContext', () => {
  it('returns no patches when no input rows were captured', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([{ kind: 'text_equals', target: 'heading', value: 'Hello' }]),
      ],
      [],
    )
    expect(patches).toEqual([])
  })

  it('emits a patch when text_equals value matches an input column verbatim (echo-back)', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'text_equals', target: 'welcome', value: 'Welcome, jdoe!' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe', firstName: 'John' },
          claimedAt: new Date('2026-06-07'),
        },
      ],
    )
    expect(patches).toHaveLength(1)
    expect(patches[0].stepIndex).toBe(0)
    expect(patches[0].assertionIndex).toBe(0)
    expect(patches[0].generationContext.observedValue).toBe('Welcome, jdoe!')
    expect(patches[0].generationContext.derivedFrom).toEqual([
      {
        source: 'input',
        setId: '__row__',
        rowId: 'r1',
        columnOrName: 'username',
        value: 'jdoe',
      },
    ])
  })

  it('attributes to every column whose value substring-matches (multi-source)', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'text_equals', target: 'order', value: 'jdoe ordered 5 widgets' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe', quantity: '5 widgets' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toHaveLength(1)
    expect(patches[0].generationContext.derivedFrom.map(d => d.columnOrName).sort()).toEqual([
      'quantity',
      'username',
    ])
  })

  it('skips tiny column values (< 2 chars) to avoid false-positive noise', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'text_equals', target: 'heading', value: 'A user named Alice' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          // Single-char `firstInitial` would otherwise match every
          // assertion containing 'A' — including 'Adminstration',
          // 'Account', etc. The 2-char threshold prevents that.
          valuesSnapshot: { firstInitial: 'A', firstName: 'Alice' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toHaveLength(1)
    expect(patches[0].generationContext.derivedFrom).toEqual([
      {
        source: 'input',
        setId: '__row__',
        rowId: 'r1',
        columnOrName: 'firstName',
        value: 'Alice',
      },
    ])
  })

  it('emits no patch when no input column matches', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'text_equals', target: 'heading', value: 'Dashboard' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { firstName: 'Alice' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toEqual([])
  })

  it('skips boolean assertion kinds even when target prose contains an input value', () => {
    // `visible` carries a boolean value, not a string — there's no
    // literal to attribute to an input column.
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'visible', target: 'the Alice heading', value: true },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { firstName: 'Alice' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toEqual([])
  })

  it('also covers value_equals and text_contains alongside text_equals', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'value_equals', target: 'input', value: 'jdoe' },
          { kind: 'text_contains', target: 'flash', value: 'Saved jdoe successfully' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toHaveLength(2)
    expect(patches.map(p => p.assertionIndex)).toEqual([0, 1])
  })

  it('does not attribute url_matches (URL values encode different identities than form data)', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'url_matches', pattern: '/users/jdoe' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toEqual([])
  })

  it('skips freeform assertions (prose is not a literal)', () => {
    const patches = deriveAssertionInputContext(
      [
        stepWith([
          { kind: 'freeform', text: 'Welcome jdoe banner is visible' },
        ]),
      ],
      [
        {
          setId: '__row__',
          rowId: 'r1',
          valuesSnapshot: { username: 'jdoe' },
          claimedAt: new Date(),
        },
      ],
    )
    expect(patches).toEqual([])
  })
})

describe('deriveAssertionInputContext — URL checks (the check is linked to its data)', () => {
  const row = { setId: '__row__', rowId: 'r1', valuesSnapshot: { searchKeyword: 'desk lamp', employeeId: '1042', page: '2' } } as never
  const linked = (expectClauses: unknown[]) => deriveAssertionInputContext([{ perform: 'x', expect: expectClauses } as never], [row])
    .map(p => ({ at: p.assertionIndex, observed: p.generationContext.observedValue, from: p.generationContext.derivedFrom.map(d => d.columnOrName) }))

  it('links a parameter by its value, and a whole address by its parts', () => {
    expect(linked([
      { kind: 'url_param_equals', param: 'query', value: 'desk lamp' },
      { kind: 'url_equals', value: '/search?query=desk+lamp&page=2' },
      { kind: 'url_equals', value: 'https://hr.example/people/1042' },
    ])).toEqual([
      { at: 0, observed: 'desk lamp', from: ['searchKeyword'] },
      { at: 1, observed: '/search?query=desk+lamp&page=2', from: ['searchKeyword'] },
      { at: 2, observed: 'https://hr.example/people/1042', from: ['employeeId'] },
    ])
  })

  it('links neither a part of a word in an address nor a url_matches', () => {
    expect(linked([
      { kind: 'url_equals', value: '/people/10423?ref=a1042' },
      { kind: 'url_matches', pattern: '/people/1042' },
    ])).toEqual([])
  })
})
