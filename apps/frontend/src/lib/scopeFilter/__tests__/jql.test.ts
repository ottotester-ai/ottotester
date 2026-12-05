/**
 * Locks the scope-filter compile/parse contract: the builder ⇄
 * stored JQL scope filter round-trip, and — critically — that anything the flat builder
 * can't model falls back to Advanced with the raw string byte-preserved
 * (never a lossy `compile(parse(jql))`).
 */
import { describe, it, expect } from 'vitest'
import { compile, parse } from '../jql'
import type { ScopeFilterModel } from '../../scopeFilter'

describe('compile', () => {
  it('empty conditions → empty string (today’s scope)', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [] })).toBe('')
  })
  it('isAnyOf → quoted in-list', () => {
    expect(
      compile({ mode: 'builder', match: 'all', conditions: [{ field: 'statusCategory', op: 'isAnyOf', values: ['To Do', 'In Progress'] }] }),
    ).toBe('statusCategory in ("To Do", "In Progress")')
  })
  it('match all → AND, match any → OR', () => {
    const conditions = [
      { field: 'priority' as const, op: 'isAnyOf' as const, values: ['High'] },
      { field: 'fixVersion' as const, op: 'isNotAnyOf' as const, values: ['Backlog'] },
    ]
    expect(compile({ mode: 'builder', match: 'all', conditions })).toBe('priority in ("High") AND fixVersion not in ("Backlog")')
    expect(compile({ mode: 'builder', match: 'any', conditions })).toBe('priority in ("High") OR fixVersion not in ("Backlog")')
  })
  it('isEmpty → is EMPTY', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'fixVersion', op: 'isEmpty', values: [] }] })).toBe('fixVersion is EMPTY')
  })
  it('skips incomplete conditions (operator needs values, has none)', () => {
    expect(
      compile({
        mode: 'builder', match: 'all',
        conditions: [
          { field: 'priority', op: 'isAnyOf', values: [] },
          { field: 'statusCategory', op: 'isAnyOf', values: ['Done'] },
        ],
      }),
    ).toBe('statusCategory in ("Done")')
  })
  it('advanced mode returns raw JQL untouched', () => {
    expect(compile({ mode: 'advanced', text: 'labels = "x" AND foo ~ "bar"' })).toBe('labels = "x" AND foo ~ "bar"')
  })
})

describe('parse', () => {
  it('empty → empty builder', () => {
    expect(parse('')).toEqual({ mode: 'builder', match: 'all', conditions: [] })
  })
  it('single in-clause → one condition', () => {
    expect(parse('statusCategory in ("Done")')).toEqual({
      mode: 'builder', match: 'all', conditions: [{ field: 'statusCategory', op: 'isAnyOf', values: ['Done'] }],
    })
  })
  it('detects AND (match all) vs OR (match any)', () => {
    const andR = parse('priority in ("High") AND fixVersion not in ("Backlog")')
    const orR = parse('priority in ("High") OR priority in ("Low")')
    expect(andR.mode === 'builder' && andR.match).toBe('all')
    expect(orR.mode === 'builder' && orR.match).toBe('any')
  })
  it('is EMPTY → isEmpty', () => {
    expect(parse('fixVersion is EMPTY')).toEqual({
      mode: 'builder', match: 'all', conditions: [{ field: 'fixVersion', op: 'isEmpty', values: [] }],
    })
  })
  it('accepts a lenient bare (unquoted) value', () => {
    expect(parse('priority in (High)')).toEqual({
      mode: 'builder', match: 'all', conditions: [{ field: 'priority', op: 'isAnyOf', values: ['High'] }],
    })
  })

  // — unrepresentable → Advanced, byte-preserved —
  it('mixed AND/OR → advanced', () => {
    const jql = 'priority in ("High") AND statusCategory in ("Done") OR priority in ("Low")'
    expect(parse(jql)).toEqual({ mode: 'advanced', text: jql })
  })
  it('unknown field → advanced (byte-preserved)', () => {
    const jql = 'component in ("Checkout")' // component isn't a builder field
    expect(parse(jql)).toEqual({ mode: 'advanced', text: jql })
  })
  it('ORDER BY → advanced', () => {
    const jql = 'priority in ("High") ORDER BY updated DESC'
    expect(parse(jql)).toEqual({ mode: 'advanced', text: jql })
  })
  it('nested boolean group → advanced', () => {
    const jql = '(priority in ("High") OR priority in ("Low")) AND statusCategory in ("Done")'
    expect(parse(jql).mode).toBe('advanced')
  })
})

describe('round-trip: build → compile → parse → same model', () => {
  const models: ScopeFilterModel[] = [
    { mode: 'builder', match: 'all', conditions: [] },
    { mode: 'builder', match: 'all', conditions: [{ field: 'statusCategory', op: 'isNotAnyOf', values: ['Done'] }] },
    {
      mode: 'builder', match: 'any',
      conditions: [
        { field: 'priority', op: 'isAnyOf', values: ['High', 'Highest'] },
        { field: 'fixVersion', op: 'isEmpty', values: [] },
      ],
    },
  ]
  it('round-trips every model', () => {
    for (const m of models) expect(parse(compile(m))).toEqual(m)
  })
  it('values containing commas + quotes survive', () => {
    const m: ScopeFilterModel = { mode: 'builder', match: 'all', conditions: [{ field: 'fixVersion', op: 'isAnyOf', values: ['v1, "beta"'] }] }
    expect(parse(compile(m))).toEqual(m)
  })
})

describe('PR2b fields — compile', () => {
  it('labels (set grammar)', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'labels', op: 'isAnyOf', values: ['otto', 'qa'] }] })).toBe('labels in ("otto", "qa")')
  })
  it('assignee stores accountIds; is unassigned → is EMPTY', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'assignee', op: 'isNotAnyOf', values: ['acc-1'] }] })).toBe('assignee not in ("acc-1")')
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'assignee', op: 'isEmpty', values: [] }] })).toBe('assignee is EMPTY')
  })
  it('created inLast → >= relative token, UNQUOTED', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'created', op: 'inLast', values: ['-30d'] }] })).toBe('created >= -30d')
  })
  it('before/after → < / > quoted date', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'updated', op: 'before', values: ['2026-01-01'] }] })).toBe('updated < "2026-01-01"')
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'created', op: 'after', values: ['2026-06-01'] }] })).toBe('created > "2026-06-01"')
  })
  it('a bad relative token is skipped (incomplete)', () => {
    expect(compile({ mode: 'builder', match: 'all', conditions: [{ field: 'created', op: 'inLast', values: ['garbage'] }] })).toBe('')
  })
})

describe('PR2b fields — parse', () => {
  it('labels + assignee via set grammar', () => {
    expect(parse('labels in ("otto")')).toEqual({ mode: 'builder', match: 'all', conditions: [{ field: 'labels', op: 'isAnyOf', values: ['otto'] }] })
    expect(parse('assignee not in ("acc-1")')).toEqual({ mode: 'builder', match: 'all', conditions: [{ field: 'assignee', op: 'isNotAnyOf', values: ['acc-1'] }] })
  })
  it('date comparison grammar', () => {
    expect(parse('created >= -30d')).toEqual({ mode: 'builder', match: 'all', conditions: [{ field: 'created', op: 'inLast', values: ['-30d'] }] })
    expect(parse('updated < "2026-01-01"')).toEqual({ mode: 'builder', match: 'all', conditions: [{ field: 'updated', op: 'before', values: ['2026-01-01'] }] })
  })
  it('a non-relative >= on a date → advanced', () => {
    const jql = 'created >= startOfMonth(-1)'
    expect(parse(jql)).toEqual({ mode: 'advanced', text: jql })
  })
  it('is EMPTY on a date field (not a builder op) → advanced', () => {
    const jql = 'created is EMPTY'
    expect(parse(jql)).toEqual({ mode: 'advanced', text: jql })
  })
})

describe('PR2b fields — round-trip', () => {
  const models: ScopeFilterModel[] = [
    { mode: 'builder', match: 'all', conditions: [{ field: 'labels', op: 'isAnyOf', values: ['otto'] }] },
    { mode: 'builder', match: 'any', conditions: [{ field: 'assignee', op: 'isEmpty', values: [] }, { field: 'created', op: 'inLast', values: ['-2w'] }] },
    { mode: 'builder', match: 'all', conditions: [{ field: 'updated', op: 'after', values: ['2026-01-01'] }] },
  ]
  it('round-trips every PR2b model', () => {
    for (const m of models) expect(parse(compile(m))).toEqual(m)
  })
})
