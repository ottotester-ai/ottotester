/**
 * The run's results for a test that ran in more than one copy of a chain
 * (ADR 0041): one entry per test, each copy's latest outcome inside it, and
 * the status and error of the copy that speaks for it. A test with no
 * copies is kept exactly as before. The rule itself is
 * `infrastructure/playwright/copyOutcomes.ts`, checked here too.
 */
import { describe, it, expect } from 'vitest'
import { dedupeAndWarn, dedupeResultsByName, hasCopyOutcome, recordResult, summarizeResults } from '../resultDedup.js'
import { representativeCopy, simpleStatus, copyLabel, notStartedMessage, failuresBefore } from '@server/infrastructure/playwright/copyOutcomes.js'
import type { TestResult } from '@server/types/index.js'

const TERMINATE = { copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 3 }
const UPDATE = { copy: 'tc-update', copyFor: 'Update an employee', order: 5 }
const result = (name: string, status: TestResult['status'], extra: Partial<TestResult> = {}): TestResult => ({
  id: `${name}-${status}-${extra.copy ?? 'shared'}`, runId: 'r', category: 'crud', name, status, steps: [], duration: 1, timedOut: false, ...extra,
})

describe('the copy rule', () => {
  const o = (status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted', copy?: string, order?: number) => ({ status, copy, order })

  it('is failed over skipped over passed, and keeps the detail of a timeout or interruption', () => {
    expect(representativeCopy([o('passed'), o('skipped', 'a', 2), o('timedOut', 'b', 3)])).toEqual(o('timedOut', 'b', 3))
    expect(representativeCopy([o('passed'), o('skipped', 'a', 2)])).toEqual(o('skipped', 'a', 2))
    expect(simpleStatus('interrupted')).toBe('failed')
    expect(simpleStatus('timedOut')).toBe('failed')
  })

  it('takes the first failing copy in project order: the shared copy first, then copies by place', () => {
    expect(representativeCopy([o('failed', 'b', 4), o('failed', 'a', 2)])).toEqual(o('failed', 'a', 2))
    expect(representativeCopy([o('failed', 'a', 2), o('failed')])).toEqual(o('failed'))
  })

  it('takes the shared copy when all passed, else the first copy', () => {
    expect(representativeCopy([o('passed', 'a', 2), o('passed')])).toEqual(o('passed'))
    expect(representativeCopy([o('passed', 'b', 4), o('passed', 'a', 2)])).toEqual(o('passed', 'a', 2))
  })

  it('names the copy in plain words', () => {
    expect(copyLabel({}, 'Create an employee')).toBe('the shared copy')
    expect(copyLabel({ copy: 'x', copyFor: 'Terminate an employee' }, 'Create an employee')).toBe('the copy for "Terminate an employee"')
    expect(copyLabel({ copy: 'x', copyFor: 'Terminate an employee' }, 'Terminate an employee')).toBe('its own copy')
  })

  it('words a run that never started one way, in a copy or with none', () => {
    const own = { copy: 'x', copyFor: 'Terminate an employee' }
    expect(notStartedMessage(own, 'Terminate an employee', [{ title: 'Create an employee', ...own }]))
      .toBe('Didn\'t run in its own copy because "Create an employee" failed, and this test needs it to pass first.')
    // A test with no copies reads as it did before copies.
    expect(notStartedMessage(undefined, 'Terminate an employee', [{ title: 'Create an employee' }, { title: 'Open a leave period' }]))
      .toBe('Didn\'t run because "Create an employee" and "Open a leave period" failed, and this test needs them to pass first.')
    // A failure in another run than the waiting one says where it was.
    expect(notStartedMessage(own, 'Terminate an employee', [{ title: 'Create an employee', ...own }, { title: 'Open a leave period' }]))
      .toBe('Didn\'t run in its own copy because "Create an employee" failed and "Open a leave period" failed in the shared copy, and this test needs them to pass first.')
    // With nothing failed in its chain (a canceled pass, a failed sign-in), a plain reason.
    expect(notStartedMessage({ copy: 'x', copyFor: 'Terminate an employee' }, 'Terminate an employee'))
      .toBe("Didn't run in its own copy.")
  })

  it('finds what a run waited for up its projects, each once, and never a sign-in step', () => {
    const deps: Record<string, string[]> = {
      own: ['copy-active', 'shared-leave', 'Sign in as Member'],
      'copy-active': ['copy-exists', 'Sign in as Admin'],
      'copy-exists': ['Sign in as Admin'],
      'shared-leave': ['Sign in as Admin'],
    }
    const inCopy = { copy: 'x', copyFor: 'Terminate an employee' }
    const failed: Record<string, Array<{ title: string; copy?: string; copyFor?: string }>> = {
      'copy-exists': [{ title: 'Create an employee', ...inCopy }],
      'shared-leave': [{ title: 'Open a leave period' }],
      'Sign in as Admin': [{ title: 'Log in' }],
      'Sign in as Member': [{ title: 'Log in as a member' }],
    }
    const isSignIn = (p: string) => p.startsWith('Sign in as ')
    expect(failuresBefore('own', p => deps[p], p => failed[p], isSignIn)).toEqual([{ title: 'Open a leave period' }, { title: 'Create an employee', ...inCopy }])
    expect(failuresBefore('copy-exists', p => deps[p], p => failed[p], isSignIn)).toEqual([])
  })
})

describe('recordResult', () => {
  it('adds a test with no copies as before, a repeat included, so the dedupe can still warn', () => {
    const results: TestResult[] = []
    recordResult(results, result('Search', 'passed'))
    recordResult(results, result('Search', 'failed'))
    expect(results.map(r => r.status)).toEqual(['passed', 'failed'])
    const warned: string[][] = []
    expect(dedupeAndWarn(results, names => warned.push(names)).map(r => r.status)).toEqual(['failed'])
    expect(warned).toEqual([['Search']])
  })

  it('merges a passed shared copy and a failed own copy into one failed result, counted once', () => {
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'passed'))
    recordResult(results, result('Create an employee', 'failed', { ...TERMINATE, duration: 7 }))
    recordResult(results, result('Search', 'passed'))

    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({
      name: 'Create an employee', status: 'failed', duration: 7,
      copies: [
        { status: 'passed', duration: 1 },
        { copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 3, status: 'failed', duration: 7 },
      ],
    })
    expect(results[0]).not.toHaveProperty('copy')
    expect(summarizeResults(results)).toEqual({ total: 2, passed: 1, failed: 1, skipped: 0 })
  })

  it('keeps each copy\'s latest outcome, so a heal check pass replaces only its own copy\'s', () => {
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'failed', { ...TERMINATE }))
    recordResult(results, result('Create an employee', 'passed', { ...UPDATE }))
    recordResult(results, result('Create an employee', 'passed', { ...TERMINATE }))
    expect(results[0]!.status).toBe('passed')
    expect(results[0]!.copies!.map(c => [c.copy, c.status])).toEqual([['tc-terminate', 'passed'], ['tc-update', 'passed']])
  })

  it('keeps a timed-out or interrupted copy\'s detail, and reads the result as failed', () => {
    for (const extra of [{ timedOut: true }, { interrupted: true }] as const) {
      const results: TestResult[] = []
      recordResult(results, result('Create an employee', 'passed'))
      recordResult(results, result('Create an employee', 'failed', { ...TERMINATE, ...extra }))
      expect(results[0]!.status).toBe('failed')
      expect(results[0]!.copies![1]!.status).toBe('timedOut' in extra ? 'timedOut' : 'interrupted')
      expect(results[0]).toMatchObject(extra)
    }
  })

  it('reads a passed copy beside one that never started as skipped, with that copy\'s reason', () => {
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'passed'))
    expect(hasCopyOutcome(results, { name: 'Create an employee' })).toBe(true)
    expect(hasCopyOutcome(results, { name: 'Create an employee' }, 'tc-terminate')).toBe(false)
    recordResult(results, result('Create an employee', 'skipped', { ...TERMINATE, error: 'Didn\'t run because "Sign in" failed.' }))
    expect(results[0]).toMatchObject({ status: 'skipped', error: 'Didn\'t run because "Sign in" failed.' })
    expect(hasCopyOutcome(results, { name: 'Create an employee' }, 'tc-terminate')).toBe(true)
  })

  it('makes one result for a test that runs only in its own copy, from that copy', () => {
    const results: TestResult[] = []
    recordResult(results, result('Terminate an employee', 'passed', { ...TERMINATE, order: 4, duration: 9 }))
    expect(results).toEqual([expect.objectContaining({ status: 'passed', duration: 9, copies: [expect.objectContaining({ copy: 'tc-terminate', status: 'passed' })] })])
  })
})

describe('dedupeResultsByName', () => {
  it('merges copies by the same rule and leaves a test with none latest-wins', () => {
    const merged = dedupeResultsByName([
      result('Create an employee', 'passed'),
      result('Search', 'failed'),
      result('Create an employee', 'failed', { ...TERMINATE }),
      result('Search', 'passed'),
    ])
    expect(merged.map(r => [r.name, r.status, r.copies?.length])).toEqual([['Create an employee', 'failed', 2], ['Search', 'passed', undefined]])
  })

  it('doesn\'t warn about a test that ran in its copies', () => {
    const warned: string[][] = []
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'passed'))
    recordResult(results, result('Create an employee', 'passed', { ...TERMINATE }))
    dedupeAndWarn(results, names => warned.push(names))
    expect(warned).toEqual([])
  })
})

describe('each copy\'s own evidence', () => {
  const shared = () => result('Create an employee', 'passed', { steps: [{ id: 's', name: 'shared step', status: 'passed' }] as never, screenshot: '/a/shared.png' })
  const copied = () => result('Create an employee', 'failed', {
    ...TERMINATE, error: 'In Terminate\'s copy', steps: [{ id: 'c', name: 'copy step', status: 'failed' }] as never, screenshot: '/a/copy.png',
  })

  it.each([['shared first', [shared, copied]], ['copy first', [copied, shared]]] as const)(
    'takes the failed copy\'s steps and screenshot with its error, %s', (_order, arrivals) => {
      const results: TestResult[] = []
      for (const make of arrivals) recordResult(results, make())
      expect(results[0]).toMatchObject({ status: 'failed', error: 'In the copy for "Terminate an employee": In Terminate\'s copy', screenshot: '/a/copy.png' })
      expect(results[0]!.steps.map(s => s.name)).toEqual(['copy step'])
    },
  )

  it('takes the shared copy\'s evidence when every copy passed', () => {
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'passed', { ...TERMINATE, screenshot: '/a/copy.png' }))
    recordResult(results, shared())
    expect(results[0]).toMatchObject({ status: 'passed', screenshot: '/a/shared.png' })
  })
})

describe('a copy recorded as never started', () => {
  it('doesn\'t count as an outcome, so a reason naming the failed test replaces it', () => {
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'passed'))
    recordResult(results, result('Create an employee', 'skipped', { ...TERMINATE, error: 'Didn\'t run in the copy for "Terminate an employee"', notStarted: true }))
    expect(results[0]!.status).toBe('skipped')
    expect(hasCopyOutcome(results, { name: 'Create an employee' }, 'tc-terminate')).toBe(false)

    recordResult(results, result('Create an employee', 'skipped', { ...TERMINATE, error: 'Didn\'t run because "Sign in" failed.' }))
    expect(results[0]).toMatchObject({ status: 'skipped', error: 'Didn\'t run because "Sign in" failed.' })
    expect(results[0]).not.toHaveProperty('notStarted')
    expect(hasCopyOutcome(results, { name: 'Create an employee' }, 'tc-terminate')).toBe(true)
  })
})

describe('the error of a failed copy', () => {
  it('names the copy, as the stored execution does, and leaves a skip reason as it is', () => {
    const results: TestResult[] = []
    recordResult(results, result('Create an employee', 'failed', { error: 'boom' }))
    recordResult(results, result('Create an employee', 'passed', { ...TERMINATE }))
    expect(results[0]!.error).toBe('In the shared copy: boom')

    const own: TestResult[] = []
    recordResult(own, result('Terminate an employee', 'failed', { ...TERMINATE, error: 'boom' }))
    expect(own[0]!.error).toBe('In its own copy: boom')
    // Merging again never names the copy twice.
    recordResult(own, result('Terminate an employee', 'failed', { ...TERMINATE, error: 'boom' }))
    expect(own[0]!.error).toBe('In its own copy: boom')

    const skipped: TestResult[] = []
    recordResult(skipped, result('Terminate an employee', 'skipped', { ...TERMINATE, error: 'Didn\'t run because "Create an employee" failed.' }))
    expect(skipped[0]!.error).toBe('Didn\'t run because "Create an employee" failed.')
  })
})
