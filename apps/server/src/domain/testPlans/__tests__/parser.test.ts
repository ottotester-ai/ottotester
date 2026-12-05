/**
 * The rule for reading a plan out of a planner's `done` payload. The
 * planner's `done` handler and the planner phase both run it, so these
 * cases are what both of them accept and refuse.
 */
import { describe, it, expect } from 'vitest'
import { readPlan, parsePlanFromToolResult } from '../parser.js'

const plan = { overview: 'The dashboard', suites: [{ name: 'Dashboard', tests: [] }] }

describe('readPlan', () => {
  it('reads the plan under `plan`, sent as an object or as JSON text', () => {
    expect(readPlan({ plan, summary: 's' })).toEqual({ plan })
    expect(readPlan(JSON.stringify({ plan, summary: 's' }))).toEqual({ plan })
  })

  it('reads a payload that is the plan itself', () => {
    expect(readPlan(plan)).toEqual({ plan })
  })

  it('reads a `plan` sent as JSON text', () => {
    expect(readPlan({ plan: JSON.stringify(plan), summary: 's' })).toEqual({ plan })
  })

  it('says the text is not JSON, for the payload or for `plan`', () => {
    expect(readPlan('{"plan": {')).toEqual({ unreadable: 'not-json' })
    expect(readPlan({ plan: '{"suites": [' })).toEqual({ unreadable: 'not-json' })
    expect(readPlan({ plan: '' })).toEqual({ unreadable: 'not-json' })
    // A planner's call with the summary written into `plan` after the plan.
    expect(readPlan({ plan: `${JSON.stringify(plan)}", "summary": "Explored the dashboard."}` })).toEqual({ unreadable: 'not-json' })
  })

  it('says there is no suites list when the plan has none', () => {
    expect(readPlan({ plan: { title: 'not a plan' } })).toEqual({ unreadable: 'no-suites' })
    expect(readPlan({ plan: { suites: 'Dashboard' } })).toEqual({ unreadable: 'no-suites' })
    expect(readPlan({ plan: '"just words"' })).toEqual({ unreadable: 'no-suites' })
    expect(readPlan({ summary: 's' })).toEqual({ unreadable: 'no-suites' })
    expect(readPlan(null)).toEqual({ unreadable: 'no-suites' })
  })
})

describe('parsePlanFromToolResult', () => {
  it('returns the plan readPlan reads, and null for one it cannot', () => {
    expect(parsePlanFromToolResult({ plan: JSON.stringify(plan) })).toEqual(plan)
    expect(parsePlanFromToolResult('{"plan": {')).toBeNull()
    expect(parsePlanFromToolResult({ plan: { title: 'not a plan' } })).toBeNull()
  })
})
