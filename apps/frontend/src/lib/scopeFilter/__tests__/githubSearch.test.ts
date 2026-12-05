/**
 * The GitHub search translator: every field and operator writes the search
 * text in the mockup's table and reads back to the same conditions, and
 * anything the builder can't show opens in the Advanced view exactly as
 * saved.
 */
import { describe, it, expect } from 'vitest'
import { compile, parse, githubSearchTranslator, savedValueNames } from '../githubSearch'
import { getScopeFilterTranslator, operatorsForField, fieldConfig, type Condition, type ScopeFilterModel } from '../../scopeFilter'

const one = (c: Condition, match: 'all' | 'any' = 'all'): ScopeFilterModel => ({ mode: 'builder', match, conditions: [c] })

describe('each field and operator, both ways', () => {
  it.each<[string, Condition, string]>([
    ['labels is any of (one)', { field: 'labels', op: 'isAnyOf', values: ['ui'] }, 'label:ui'],
    ['labels is any of (two)', { field: 'labels', op: 'isAnyOf', values: ['area:auth', 'ui'] }, '(label:"area:auth" OR label:ui)'],
    ['labels is none of', { field: 'labels', op: 'isNotAnyOf', values: ['wontfix'] }, '-label:wontfix'],
    ['labels is none of (two)', { field: 'labels', op: 'isNotAnyOf', values: ['a', 'b c'] }, '(-label:a AND -label:"b c")'],
    ['labels has none', { field: 'labels', op: 'isEmpty', values: [] }, 'no:label'],
    ['assignee is any of', { field: 'assignee', op: 'isAnyOf', values: ['octocat', 'hubot'] }, '(assignee:octocat OR assignee:hubot)'],
    ['assignee is none of', { field: 'assignee', op: 'isNotAnyOf', values: ['octocat'] }, '-assignee:octocat'],
    ['assignee is unassigned', { field: 'assignee', op: 'isEmpty', values: [] }, 'no:assignee'],
    ['milestone is any of', { field: 'milestone', op: 'isAnyOf', values: ['v2'] }, 'milestone:v2'],
    ['milestone with a space', { field: 'milestone', op: 'isAnyOf', values: ['Q4 launch'] }, 'milestone:"Q4 launch"'],
    ['milestone is none of', { field: 'milestone', op: 'isNotAnyOf', values: ['v1'] }, '-milestone:v1'],
    ['milestone has none', { field: 'milestone', op: 'isEmpty', values: [] }, 'no:milestone'],
    ['state open', { field: 'state', op: 'is', values: ['Open'] }, 'is:open'],
    ['state closed', { field: 'state', op: 'is', values: ['Closed'] }, 'is:closed'],
    ['closed as completed', { field: 'reason', op: 'is', values: ['Completed'] }, 'reason:completed'],
    ['closed as not planned', { field: 'reason', op: 'is', values: ['Not planned'] }, 'reason:not-planned'],
    ['created before', { field: 'created', op: 'before', values: ['2026-09-01'] }, 'created:<2026-09-01'],
    ['created after', { field: 'created', op: 'after', values: ['2026-09-01'] }, 'created:>2026-09-01'],
    ['updated before', { field: 'updated', op: 'before', values: ['2026-10-01'] }, 'updated:<2026-10-01'],
    ['updated after', { field: 'updated', op: 'after', values: ['2026-10-01'] }, 'updated:>2026-10-01'],
  ])('%s', (_name, condition, text) => {
    expect(compile(one(condition))).toBe(text)
    expect(parse(text)).toEqual(one(condition))
  })

  it("writes the mockup's rule, and reopens it as the same conditions", () => {
    const model: ScopeFilterModel = {
      mode: 'builder',
      match: 'all',
      conditions: [
        { field: 'state', op: 'is', values: ['Open'] },
        { field: 'labels', op: 'isAnyOf', values: ['area:auth', 'ui'] },
        { field: 'milestone', op: 'isAnyOf', values: ['v2'] },
        { field: 'assignee', op: 'isEmpty', values: [] },
        { field: 'created', op: 'after', values: ['2026-09-01'] },
      ],
    }
    const text = 'is:open AND (label:"area:auth" OR label:ui) AND milestone:v2 AND no:assignee AND created:>2026-09-01'
    expect(compile(model)).toBe(text)
    expect(parse(text)).toEqual(model)
  })

  it('match any joins the conditions with OR', () => {
    const model: ScopeFilterModel = {
      mode: 'builder',
      match: 'any',
      conditions: [{ field: 'labels', op: 'isAnyOf', values: ['a'] }, { field: 'reason', op: 'is', values: ['Completed'] }],
    }
    expect(compile(model)).toBe('label:a OR reason:completed')
    expect(parse('label:a OR reason:completed')).toEqual(model)
  })

  it('keeps a quoted value that looks like a repository as a label', () => {
    expect(compile(one({ field: 'labels', op: 'isAnyOf', values: ['repo:tools'] }))).toBe('label:"repo:tools"')
    expect(parse('label:"repo:tools"')).toEqual(one({ field: 'labels', op: 'isAnyOf', values: ['repo:tools'] }))
  })

  it('skips an unfinished condition so the live count still works', () => {
    expect(compile(one({ field: 'state', op: 'is', values: [] }))).toBe('')
    expect(compile(one({ field: 'created', op: 'after', values: ['soon'] }))).toBe('')
    expect(compile(one({ field: 'labels', op: 'isAnyOf', values: [] }))).toBe('')
  })
})

describe('text the builder cannot show opens in the Advanced view, exactly as saved', () => {
  it.each([
    'label:a label:b',
    'label:a AND label:b OR label:c',
    'repo:acme-co/payments is:open',
    'is:open sort:updated',
    'label:a or label:b',
    '(label:a OR milestone:v2)',
    '(label:a AND label:b)',
    'label:"ui"',
    'created:>=2026-01-01',
    'comments:>5',
    'is:open  AND label:a',
    '-is:open',
    'label:"unclosed',
  ])('%s', (text) => {
    expect(parse(text)).toEqual({ mode: 'advanced', text })
  })

  it('returns Advanced text unchanged when compiled', () => {
    expect(compile({ mode: 'advanced', text: 'label:a OR label:b' })).toBe('label:a OR label:b')
  })
})

describe("the builder's GitHub fields", () => {
  it('is the translator for the github-search language', () => {
    expect(getScopeFilterTranslator('github-search')).toBe(githubSearchTranslator)
    expect(githubSearchTranslator.languageName).toBe('GitHub search')
  })

  it('lists the fields in order, with GitHub wording for each operator', () => {
    expect(githubSearchTranslator.fields.map((f) => f.label)).toEqual(['Labels', 'Assignee', 'Milestone', 'State', 'Closed as', 'Created', 'Updated'])
    const ops = (key: string) => operatorsForField(fieldConfig(githubSearchTranslator, key)).map((o) => o.label)
    expect(ops('labels')).toEqual(['is any of', 'is none of', 'has none'])
    expect(ops('assignee')).toEqual(['is any of', 'is none of', 'is unassigned'])
    expect(ops('milestone')).toEqual(['is any of', 'is none of', 'has none'])
    expect(ops('state')).toEqual(['is'])
    expect(ops('reason')).toEqual(['is'])
    // No "in the last": GitHub search can't say it.
    expect(ops('created')).toEqual(['before', 'after'])
    expect(ops('updated')).toEqual(['before', 'after'])
  })
})

describe('savedValueNames — the names written in Advanced text', () => {
  it('finds label and milestone terms, negated, quoted and comma-listed, outside quotes', () => {
    expect(savedValueNames('label:retired comments:>5 -label:"area: auth" (milestone:v2 OR milestone:"Q4 launch") label:a,b')).toEqual({
      labels: ['retired', 'area: auth', 'a', 'b'],
      versions: ['v2', 'Q4 launch'],
    })
  })

  it('ignores terms inside quotes and words that only end in label:', () => {
    expect(savedValueNames('"label:inside" nolabel:x in:title')).toEqual({ labels: [], versions: [] })
  })

  it('stops at an unclosed quote', () => {
    expect(savedValueNames('label:ok label:"broken')).toEqual({ labels: ['ok'], versions: [] })
  })
})
