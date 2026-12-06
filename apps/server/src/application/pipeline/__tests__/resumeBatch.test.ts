/**
 * Unit tests for resume-batch selection.
 *
 * Locks down the filter+sort+slice contract: planned + blocked +
 * scripted-with-failing only, oldest-first by createdAt, sliced to
 * maxBatchSize.
 *
 * Also covers the execute-resume script filter:
 * `selectResumeExecuteScripts` excludes scripts whose most recent run
 * against the variant was green (`healthStatus === 'passing'`).
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import { selectResumeBatch, selectResumeExecuteScripts, passOverTestsThatCannotSignIn, leaveOutCutOffTests, splitResumeBatch, hasPassedWithCurrentCode, resumeTestsReadyToRun } from '@server/application/pipeline/resumeBatch.js'
import type { SignInPreflightBlock as CannotSignIn } from '@server/application/fixtures/signInPreflight.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { ScriptHealthStatus } from '@server/db/models/TestScript.js'

function makeCase(over: Omit<Partial<TestCaseRow>, 'createdAt'> & { name: string; status: TestCaseRow['status']; createdAt: Date | string }): TestCaseRow {
  return {
    _id: `tc-${over.name}`,
    workspaceId: 'ws',
    planId: 'plan',
    applicationId: 'app',
    variantId: 'variant',
    updatedAt: over.createdAt,
    ...over,
  } as unknown as TestCaseRow
}

describe('passOverTestsThatCannotSignIn', () => {
  const old = makeCase({ name: 'add-app', status: 'blocked', role: 'Wrokspace Admin', createdAt: '2026-01-01' })
  const team1 = makeCase({ name: 'rename-team', status: 'planned', role: 'Workspace Admin', createdAt: '2026-01-02' })
  const team2 = makeCase({ name: 'add-member', status: 'planned', role: 'Workspace Admin', createdAt: '2026-01-03' })
  const done = makeCase({ name: 'done', status: 'scripted', role: 'Workspace Admin', createdAt: '2025-12-31' })
  const cannot = (tc: TestCaseRow): CannotSignIn => ({ testCaseId: tc._id, testCaseName: tc.name, reason: 'no sign-in details are saved for that name' })

  it('lets the next test take the slot when the oldest cannot sign in, and blocks the oldest with its reason', async () => {
    const block = vi.fn(async () => {})
    const findBlocks = vi.fn(async () => [cannot(old)])
    const pick = await passOverTestsThatCannotSignIn([old, team1, team2, done], new Set(), findBlocks, block)

    expect(findBlocks).toHaveBeenCalledWith([old, team1, team2])
    expect(block).toHaveBeenCalledWith(cannot(old))
    expect(pick.passedOver).toEqual([cannot(old)])
    expect(selectResumeBatch(pick.candidates, 1).map(tc => tc.name)).toEqual(['rename-team'])
  })

  it('leaves nothing to pick when no unfinished test can sign in', async () => {
    const block = vi.fn(async () => {})
    const pick = await passOverTestsThatCannotSignIn([old, team1, done], new Set(), async () => [cannot(old), cannot(team1)], block)
    expect(block).toHaveBeenCalledTimes(2)
    expect(pick.incomplete).toBe(2)
    expect(pick.passedOver).toHaveLength(2)
    expect(selectResumeBatch(pick.candidates, 1)).toEqual([])
  })

  it('picks exactly as before when the check stops nothing', async () => {
    const block = vi.fn(async () => {})
    const pick = await passOverTestsThatCannotSignIn([old, team1, team2], new Set(), async () => [], block)
    expect(block).not.toHaveBeenCalled()
    expect(pick.candidates).toEqual([old, team1, team2])
    expect(selectResumeBatch(pick.candidates, 1).map(tc => tc.name)).toEqual(['add-app'])
  })
})

describe('leaveOutCutOffTests (ADR 0041)', () => {
  const cases = [
    makeCase({ name: 'terminate', status: 'blocked', blockedKind: 'prerequisite', createdAt: new Date('2026-05-01') }),
    // Cut off only through another test, and blocked at sign-in: its own
    // row says nothing about the deleted test.
    makeCase({ name: 'rehire', status: 'blocked', blockedKind: 'sign-in', createdAt: new Date('2026-05-02') }),
    makeCase({ name: 'search', status: 'planned', createdAt: new Date('2026-05-03') }),
  ]

  it('blocks and leaves out every test the chain check finds, whatever its own row says', async () => {
    const findCutOff = vi.fn(async () => [{ testCaseId: 'tc-terminate' }, { testCaseId: 'tc-rehire' }])
    const block = vi.fn(async () => [])
    const { kept, cutOff } = await leaveOutCutOffTests(cases, findCutOff, block)
    expect(kept.map(c => c.name)).toEqual(['search'])
    expect([...cutOff]).toEqual(['tc-terminate', 'tc-rehire'])
    expect(findCutOff).toHaveBeenCalledWith(cases)
    // Blocked as they are left out, so none sits as planned while every
    // Resume skips it.
    expect(block).toHaveBeenCalledWith(['tc-terminate', 'tc-rehire'])
    // What is left goes to the pick as usual.
    expect(selectResumeBatch(kept, 10).map(c => c.name)).toEqual(['search'])
  })

  it('blocks nothing when nothing is cut off, and asks nothing for an empty list', async () => {
    const block = vi.fn(async () => [])
    expect((await leaveOutCutOffTests(cases, vi.fn(async () => []), block)).kept).toHaveLength(3)
    const findCutOff = vi.fn(async () => [])
    expect(await leaveOutCutOffTests([], findCutOff, block)).toEqual({ kept: [], cutOff: new Set() })
    expect(findCutOff).not.toHaveBeenCalled()
    expect(block).not.toHaveBeenCalled()
  })

  it('runs before the sign-in pass, which then sees only the tests left', () => {
    const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../orchestrator.ts'), 'utf-8').replace(/\r\n/g, '\n')
    const cut = source.indexOf('const cut = await leaveOutCutOffTests(\n            resumeCandidates,')
    const signIn = source.indexOf('passOverTestsThatCannotSignIn(\n            resumeCandidates,')
    expect(cut).toBeGreaterThan(-1)
    expect(signIn).toBeGreaterThan(cut)
  })
})

describe('the orchestrator wires the pass-over step', () => {
  const orchestrator = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../orchestrator.ts'), 'utf-8')

  /** The orchestrator's text with line endings made plain, so the checks
   * below read the same on Windows and Linux. */
  const source = orchestrator.replace(/\r\n/g, '\n')

  it('leaves out tests a deleted prerequisite test cut off before the pick, so no retry is one (ADR 0041)', () => {
    const filter = source.indexOf('const cut = await leaveOutCutOffTests(\n            resumeCandidates,')
    expect(filter).toBeGreaterThan(-1)
    expect(filter).toBeLessThan(source.indexOf('planResumePass(resumeCandidates'))
  })

  it('runs it only on an unscoped Resume, so a scoped one still reports its own test', () => {
    const guard = source.indexOf('if (isResumeMode && resumeScope.size === 0) {')
    const call = source.indexOf('passOverTestsThatCannotSignIn(', guard)
    expect(guard).toBeGreaterThan(-1)
    // The call sits inside that block, not somewhere later in the file.
    expect(call - guard).toBeGreaterThan(0)
    expect(call - guard).toBeLessThan(800)
  })

  it("checks against the run's own saved logins", () => {
    expect(source).toContain('findSignInBlocksForTests(variantId, incomplete, { authEnv: agentAuthEnv })')
  })

  it('picks the batch from the tests left after it', () => {
    expect(source).toContain('planResumePass(resumeCandidates, failingScripts, {')
  })

  it('leaves the passed-over tests out of the execute step too', () => {
    expect(source).toContain('for (const c of pick.passedOver) leftOutOfExecuteIds.add(c.testCaseId)')
    expect(source).toContain('allScripts.filter(s => !leftOutOfExecuteIds.has(s.testCaseId))')
  })

  it('keeps the passed-over tests in the run summary, before and after the generator', () => {
    expect(source).toContain('generationFailures = [...passedOverForSignIn]\n')
    expect(source).toContain('generationFailures = [...passedOverForSignIn, ...generatorResult.generationFailed]')
  })
})

describe('selectResumeBatch', () => {
  it('picks planned + blocked, excluding passing-scripted by default', () => {
    const cases = [
      makeCase({ name: 'a', status: 'planned',  createdAt: new Date('2026-05-01') }),
      makeCase({ name: 'b', status: 'scripted', createdAt: new Date('2026-05-02') }),
      makeCase({ name: 'c', status: 'blocked',  createdAt: new Date('2026-05-03') }),
    ]
    // No failing-script ids passed → scripted case 'b' stays excluded.
    const out = selectResumeBatch(cases, 10)
    expect(out.map(c => c.name)).toEqual(['a', 'c'])
  })

  it('picks scripted cases when their TestScript is in the failingScriptCaseIds set', () => {
    // Real-world workflow: user runs full plan, some scripts execute
    // and fail (status='scripted', script healthStatus='failing'). The
    // resume path must surface those for re-generation, not skip them.
    const cases = [
      makeCase({ _id: 'tc-pass',    name: 'pass',    status: 'scripted', createdAt: new Date('2026-05-01') }),
      makeCase({ _id: 'tc-failed',  name: 'failed',  status: 'scripted', createdAt: new Date('2026-05-02') }),
      makeCase({ _id: 'tc-planned', name: 'planned', status: 'planned',  createdAt: new Date('2026-05-03') }),
    ]
    const failingIds = new Set(['tc-failed'])
    const out = selectResumeBatch(cases, 10, failingIds)
    // Both the failing-scripted case and the planned case land; the
    // passing-scripted case stays excluded.
    expect(out.map(c => c.name)).toEqual(['failed', 'planned'])
  })

  it('orders oldest-first by createdAt regardless of input order', () => {
    const cases = [
      makeCase({ name: 'newest', status: 'planned', createdAt: new Date('2026-05-10') }),
      makeCase({ name: 'oldest', status: 'planned', createdAt: new Date('2026-05-01') }),
      makeCase({ name: 'middle', status: 'planned', createdAt: new Date('2026-05-05') }),
    ]
    const out = selectResumeBatch(cases, 10)
    expect(out.map(c => c.name)).toEqual(['oldest', 'middle', 'newest'])
  })

  it('slices to maxBatchSize', () => {
    const cases = Array.from({ length: 10 }, (_, i) =>
      makeCase({ name: `c${i}`, status: 'planned', createdAt: new Date(2026, 4, i + 1) }),
    )
    const out = selectResumeBatch(cases, 3)
    expect(out).toHaveLength(3)
    // Oldest three (May 1, 2, 3 by index 0, 1, 2)
    expect(out.map(c => c.name)).toEqual(['c0', 'c1', 'c2'])
  })

  it('floors maxBatchSize at 1 if a non-positive number sneaks through', () => {
    // The route validator now rejects <1 upstream, but the helper
    // defends against accidental 0/-1/NaN regardless.
    const cases = [
      makeCase({ name: 'a', status: 'planned', createdAt: new Date('2026-05-01') }),
      makeCase({ name: 'b', status: 'planned', createdAt: new Date('2026-05-02') }),
    ]
    expect(selectResumeBatch(cases, 0).map(c => c.name)).toEqual(['a'])
    expect(selectResumeBatch(cases, -5).map(c => c.name)).toEqual(['a'])
    expect(selectResumeBatch(cases, NaN).map(c => c.name)).toEqual(['a'])
  })

  it('returns [] when no cases qualify (no incomplete + no failing-scripted)', () => {
    const cases = [
      makeCase({ name: 'a', status: 'scripted', createdAt: new Date('2026-05-01') }),
      makeCase({ name: 'b', status: 'scripted', createdAt: new Date('2026-05-02') }),
    ]
    // Empty failingScriptCaseIds — both scripted cases are passing,
    // so nothing qualifies for resume re-generation.
    expect(selectResumeBatch(cases, 5)).toEqual([])
  })

  it('handles createdAt as a string (lean read shape)', () => {
    // Mongoose .lean() can yield ISO strings rather than Date instances.
    // Coerce both ways so sort still works.
    const cases = [
      makeCase({ name: 'newer', status: 'planned', createdAt: '2026-05-10T00:00:00Z' }),
      makeCase({ name: 'older', status: 'planned', createdAt: '2026-05-01T00:00:00Z' }),
    ]
    const out = selectResumeBatch(cases, 10)
    expect(out.map(c => c.name)).toEqual(['older', 'newer'])
  })
})

// ── selectResumeExecuteScripts ────────────────────────────────────────

function makeScript(name: string, healthStatus?: ScriptHealthStatus) {
  // `testCaseId` matters now: the scope and the blocked-case carve-out are
  // both keyed on it. Named after the script so a failure message
  // reads back to the case that caused it.
  return { _id: `script-${name}`, name, testCaseId: `tc-${name}`, healthStatus }
}

/** Cases for the selector. Only `_id` and `status` are read. */
function makeCases(...blockedNames: string[]) {
  return blockedNames.map(n => ({ _id: `tc-${n}`, status: 'blocked' as const }))
}

/** The scripts a selection chose, by name. */
function chosen(sel: { scripts: Array<{ name: string }> }) {
  return sel.scripts.map(s => s.name)
}

describe('selectResumeExecuteScripts — a cleanup that did not confirm is unfinished work, when the run heals', () => {
  const scripts = [
    { ...makeScript('leftover', 'passing'), cleanupStatus: 'not-confirmed' as const },
    { ...makeScript('clean', 'passing'), cleanupStatus: 'confirmed' as const },
    makeScript('fine', 'passing'),
  ]

  it('keeps a green script whose cleanup was not confirmed, and only that one', () => {
    const sel = selectResumeExecuteScripts(scripts, [], new Set(), true)
    expect(chosen(sel)).toEqual(['leftover'])
    expect(sel.skipped).toBe(2)
  })

  it('skips it when the run doesn\'t heal, which could only run it again on every pass', () => {
    const sel = selectResumeExecuteScripts(scripts, [], new Set(), false)
    expect(chosen(sel)).toEqual([])
    expect(sel.skipped).toBe(3)
    expect(chosen(selectResumeExecuteScripts(scripts))).toEqual([])
  })

  it('keeps it in the scope Run and Fix asks for', () => {
    const mine = [
      { ...makeScript('mine', 'passing'), cleanupStatus: 'not-confirmed' as const },
      { ...makeScript('theirs', 'passing'), cleanupStatus: 'not-confirmed' as const },
    ]
    expect(chosen(selectResumeExecuteScripts(mine, [], new Set(['tc-mine']), true))).toEqual(['mine'])
  })
})

describe('selectResumeExecuteScripts — a blocked case is unfinished work', () => {
  it('keeps a green script whose case is blocked', () => {
    // The deadlock this carve-out exists for. A blocked case is cleared only by
    // being observed passing, and it could never run to be observed: green
    // describes the script, blocked describes the case, and only one of
    // those means done.
    const scripts = [makeScript('stuck', 'passing'), makeScript('fine', 'passing')]
    const sel = selectResumeExecuteScripts(scripts, makeCases('stuck'))
    expect(chosen(sel)).toEqual(['stuck'])
    expect(sel.skipped).toBe(1)
  })

  it('still skips a green script whose case is not blocked', () => {
    // The green-script skip is narrowed, not dropped: a resume must not re-run a whole
    // passing suite.
    const scripts = [makeScript('fine', 'passing')]
    const sel = selectResumeExecuteScripts(scripts, makeCases())
    expect(chosen(sel)).toEqual([])
    expect(sel.skipped).toBe(1)
  })

  it('narrows to the run scope before anything else', () => {
    // What Run and fix sends. The counts have to describe what was asked
    // for, or the nothing-to-do message claims the whole variant.
    const scripts = [makeScript('mine', 'passing'), makeScript('theirs', 'failing')]
    const sel = selectResumeExecuteScripts(scripts, makeCases('mine'), new Set(['tc-mine']))
    expect(chosen(sel)).toEqual(['mine'])
    expect(sel.considered).toBe(1)
    expect(sel.skipped).toBe(0)
  })

  it('takes the whole variant when no scope is given', () => {
    const scripts = [makeScript('a', 'failing'), makeScript('b', 'failing')]
    expect(selectResumeExecuteScripts(scripts, [], new Set()).considered).toBe(2)
  })
})

describe('selectResumeExecuteScripts', () => {
  it('excludes scripts whose last run against the variant was green', () => {
    // Operator-observed bug before this filter: execute-resume was loading green
    // scripts alongside failing ones and re-executing them. The filter
    // is what stops that — `healthStatus === 'passing'` drops out.
    const scripts = [
      makeScript('greenA', 'passing'),
      makeScript('failingA', 'failing'),
      makeScript('greenB', 'passing'),
      makeScript('blockedA', 'blocked'),
      makeScript('unknownA', 'unknown'),
    ]
    expect(chosen(selectResumeExecuteScripts(scripts))).toEqual(['failingA', 'blockedA', 'unknownA'])
  })

  it('returns [] when every script is green (Resume has nothing to re-execute)', () => {
    // The variant has been fully exercised and everything passed. The
    // "incomplete" set is empty; Resume should be a no-op against this
    // variant. The orchestrator's logging branch surfaces the count of
    // skipped greens so the user sees why nothing ran.
    const scripts = [
      makeScript('a', 'passing'),
      makeScript('b', 'passing'),
      makeScript('c', 'passing'),
    ]
    expect(selectResumeExecuteScripts(scripts).scripts).toEqual([])
  })

  it('keeps every script when none are green', () => {
    // All-broken / all-fresh case — no filtering work to do, every
    // script flows through unchanged.
    const scripts = [
      makeScript('a', 'failing'),
      makeScript('b', 'blocked'),
      makeScript('c', 'unknown'),
    ]
    expect(chosen(selectResumeExecuteScripts(scripts))).toEqual(['a', 'b', 'c'])
  })

  it('includes scripts with undefined healthStatus (legacy rows)', () => {
    // Older script rows that never had healthStatus written must
    // not be silently dropped. They get included — the conservative
    // read of "is this script green?" is "no, we don't know."
    const scripts = [
      makeScript('legacy', undefined),
      makeScript('green', 'passing'),
      makeScript('failing', 'failing'),
    ]
    const out = selectResumeExecuteScripts(scripts).scripts
    expect(out.map(s => s.name)).toEqual(['legacy', 'failing'])
  })

  it('returns [] for an empty input list', () => {
    expect(selectResumeExecuteScripts([]).scripts).toEqual([])
  })

  it('preserves input order', () => {
    // The orchestrator hands the filter result straight to
    // writeScriptsToDisk; we don't want to introduce a re-ordering
    // that breaks any callers' downstream expectations. Verify the
    // surviving scripts appear in the same relative order they came
    // in with.
    const scripts = [
      makeScript('c', 'failing'),
      makeScript('a', 'passing'),
      makeScript('b', 'failing'),
      makeScript('d', 'passing'),
      makeScript('e', 'unknown'),
    ]
    const out = selectResumeExecuteScripts(scripts).scripts
    expect(out.map(s => s.name)).toEqual(['c', 'b', 'e'])
  })
})

describe('selectResumeBatch — a scope of specific test cases', () => {
  /** Two incomplete cases; the one the operator wants is the NEWER, so it
   * is not the one an unscoped pass would take. That is the whole point. */
  const cases = [
    { _id: 'tc-old', status: 'planned', createdAt: new Date('2026-01-01') },
    { _id: 'tc-wanted', status: 'planned', createdAt: new Date('2026-06-01') },
  ] as never as Parameters<typeof selectResumeBatch>[0]

  it('takes the oldest when nothing is scoped, as it always has', () => {
    const batch = selectResumeBatch(cases, 1)
    expect(batch.map(c => c._id)).toEqual(['tc-old'])
  })

  it('takes the scoped case even though another is older', () => {
    // Without the scope this returns tc-old, so a button pressed on
    // tc-wanted would write a different test and say nothing.
    const batch = selectResumeBatch(cases, 1, new Set(), new Set(['tc-wanted']))
    expect(batch.map(c => c._id)).toEqual(['tc-wanted'])
  })

  it('returns nothing when the scoped case is already finished', () => {
    // Falling back to another case would be worse: the operator asked for
    // one test, and quietly writing a different one is the bug this avoids.
    const done = [
      { _id: 'tc-done', status: 'scripted', createdAt: new Date('2026-01-01') },
      { _id: 'tc-old', status: 'planned', createdAt: new Date('2026-01-02') },
    ] as never as Parameters<typeof selectResumeBatch>[0]
    expect(selectResumeBatch(done, 1, new Set(), new Set(['tc-done']))).toEqual([])
  })

  it('ignores an empty scope rather than treating it as "nothing"', () => {
    expect(selectResumeBatch(cases, 1, new Set(), new Set()).map(c => c._id)).toEqual(['tc-old'])
  })
})

describe('hasPassedWithCurrentCode — one retry before a rewrite', () => {
  const passed = new Date('2026-11-06T19:00:00Z')

  it('is true for a script whose current code has passed', () => {
    expect(hasPassedWithCurrentCode({ lastPassedAt: passed })).toBe(true)
  })

  it('is false for a script that has never passed with its current code', () => {
    expect(hasPassedWithCurrentCode({})).toBe(false)
  })

  it('is false once a retry after that pass has failed', () => {
    expect(hasPassedWithCurrentCode({ lastPassedAt: passed, rerunFailedAt: new Date('2026-11-07T10:00:00Z') })).toBe(false)
  })

  it('is true again after a later pass', () => {
    expect(hasPassedWithCurrentCode({ lastPassedAt: passed, rerunFailedAt: new Date('2026-11-05T10:00:00Z') })).toBe(true)
  })

  it('reads dates that arrive as strings from a lean read', () => {
    expect(hasPassedWithCurrentCode({
      lastPassedAt: '2026-11-06T19:00:00Z' as unknown as Date,
      rerunFailedAt: '2026-11-07T10:00:00Z' as unknown as Date,
    })).toBe(false)
  })
})

describe('splitResumeBatch', () => {
  const passed = new Date('2026-11-06T19:00:00Z')
  const signIn = makeCase({ name: 'login-as-workspace-admin', status: 'scripted', type: 'fixture', createdAt: '2026-11-01' } as never)
  const passedBefore = makeCase({ name: 'filter-by-date', status: 'scripted', createdAt: '2026-11-02' })
  const neverPassed = makeCase({ name: 'sort-results', status: 'scripted', createdAt: '2026-11-03' })
  const stepsChanged = makeCase({ name: 'rename-a-team', status: 'planned', createdAt: '2026-11-04' })
  const unwritten = makeCase({ name: 'add-a-member', status: 'planned', createdAt: '2026-11-05' })
  const failing = [
    { testCaseId: signIn._id, lastPassedAt: passed },
    { testCaseId: passedBefore._id, lastPassedAt: passed },
    { testCaseId: neverPassed._id },
    // A planned test whose old script passed: its steps changed, so it is
    // still written.
    { testCaseId: stepsChanged._id, lastPassedAt: passed },
  ]

  it('retries scripted tests whose failing script passed with its current code, sign-in steps included', () => {
    const { toRetry } = splitResumeBatch([signIn, passedBefore, neverPassed, stepsChanged, unwritten], failing)
    expect(toRetry.map(tc => tc.name)).toEqual(['login-as-workspace-admin', 'filter-by-date'])
  })

  it('sends everything else to the generator, a planned test with a passing history included', () => {
    const { toWrite } = splitResumeBatch([signIn, passedBefore, neverPassed, stepsChanged, unwritten], failing)
    expect(toWrite.map(tc => tc.name)).toEqual(['sort-results', 'rename-a-team', 'add-a-member'])
  })

  it('writes a scripted test whose retry already failed', () => {
    const { toRetry, toWrite } = splitResumeBatch([passedBefore], [
      { testCaseId: passedBefore._id, lastPassedAt: passed, rerunFailedAt: new Date('2026-11-07T10:00:00Z') },
    ])
    expect(toRetry).toEqual([])
    expect(toWrite).toEqual([passedBefore])
  })

  it('passes a test with no failing script through to the generator list untouched', () => {
    const { toRetry, toWrite } = splitResumeBatch([passedBefore], [])
    expect(toRetry).toEqual([])
    expect(toWrite).toEqual([passedBefore])
  })
})

describe('the orchestrator wires the retry', () => {
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../orchestrator.ts'), 'utf-8')
    .replace(/\r\n/g, '\n')

  // What each step does is tested in resumeRetryPass.test.ts. These pin
  // only where the orchestrator calls them, which a unit test can't see.
  it("hands the generator the pass's tests to write, and the slots the retries left", () => {
    const plan = source.indexOf('planResumePass(resumeCandidates, failingScripts, {')
    const generate = source.indexOf('casesToGenerate, variantId, checkpoint,')
    expect(source).toContain('const casesToGenerate = resumePass?.toWrite ?? mcpTestCases')
    expect(source).toContain('resumePass ? resumePass.generationAllowance : undefined,')
    expect(generate).toBeGreaterThan(plan)
  })

  it('writes the retried scripts after generation and before the branch that runs every unfinished script', () => {
    const generate = source.indexOf('casesToGenerate, variantId, checkpoint,')
    const write = source.indexOf('await writeResumeRetries(')
    const executeAll = source.indexOf('if (shouldResumeExecuting && scriptCount === 0) {')
    expect(write).toBeGreaterThan(generate)
    expect(executeAll).toBeGreaterThan(write)
  })

  it('records a retry that still failed after the health update, from the last pass over the folder', () => {
    const health = source.indexOf('await updateScriptHealthStatus(')
    const failed = source.indexOf('retriesThatFailed(resumeRetryCases, progress.results, resumeRetryIdByName)')
    const mark = source.indexOf('await testScriptRepo.markRerunFailed(')
    expect(failed).toBeGreaterThan(health)
    expect(mark).toBeGreaterThan(failed)
  })
})

describe('resumeTestsReadyToRun', () => {
  // A plan with one test, the sign-in step it needs, a data setup step, and
  // a test from outside this pass's batch.
  const rows: Record<string, Pick<TestCaseRow, 'type' | 'stateId'>> = {
    'add-a-member': { type: 'test' },
    'login-as-admin': { type: 'fixture' },
    'make-a-team': { type: 'fixture', stateId: 'team' },
    'rename-a-team': { type: 'test' },
  }
  const rowOf = (id: string) => rows[id] as Pick<TestCaseRow, 'type' | 'stateId'> | undefined

  it('finds none when the reload brought back a sign-in step from outside the batch', () => {
    // The batch's test failed to write; the reload read the whole plan.
    expect(resumeTestsReadyToRun(['add-a-member'], ['login-as-admin'], rowOf)).toEqual([])
  })

  it('finds none when the reload brought back a test from outside the batch', () => {
    expect(resumeTestsReadyToRun(['add-a-member'], ['rename-a-team', 'login-as-admin'], rowOf)).toEqual([])
  })

  it('finds none when the only script in the batch is a sign-in step just written or retried', () => {
    expect(resumeTestsReadyToRun(['add-a-member', 'login-as-admin'], ['login-as-admin'], rowOf)).toEqual([])
  })

  it('finds a test in the batch with a script, and not the sign-in step beside it', () => {
    expect(resumeTestsReadyToRun(['add-a-member', 'login-as-admin'], ['login-as-admin', 'add-a-member'], rowOf)).toEqual(['add-a-member'])
  })

  it('counts a sign-in step the run asked for by name, as Run and Fix on it does', () => {
    expect(resumeTestsReadyToRun(['login-as-admin'], ['login-as-admin'], rowOf, new Set(['login-as-admin']))).toEqual(['login-as-admin'])
  })

  it('counts a setup step that makes data other tests need', () => {
    expect(resumeTestsReadyToRun(['make-a-team'], ['make-a-team'], rowOf)).toEqual(['make-a-team'])
  })

  it('takes a test with no row as a test, so a missing row never stops a run', () => {
    expect(resumeTestsReadyToRun(['gone'], ['gone'], rowOf)).toEqual(['gone'])
  })

  it('finds none for a test in the batch with no script', () => {
    expect(resumeTestsReadyToRun(['add-a-member'], [], rowOf)).toEqual([])
  })
})
