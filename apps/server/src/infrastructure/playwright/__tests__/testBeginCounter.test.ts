/**
 * `createTestBeginCounter`: how the live run card numbers the tests the run
 * step runs. Sign-in helpers are skipped, retries keep their number, and the
 * total comes from the reporter's own list.
 */
import { describe, it, expect } from 'vitest'
import { createTestBeginCounter, STREAMING_REPORTER_CODE } from '../executor.js'

const helper = { title: 'sign in as admin', file: '/run/tests/_fixtures/admin.spec.ts' }
const a = { title: 'Search by receipt', file: '/run/tests/search.spec.ts' }
const b = { title: 'Open help', file: '/run/tests/help.spec.ts' }

describe('createTestBeginCounter', () => {
  it('numbers tests in the order they begin, leaving out sign-in helpers', () => {
    const counter = createTestBeginCounter(99)
    counter.plan([helper, a, b])

    expect(counter.begin(helper)).toBeNull()
    expect(counter.begin(a)).toEqual({ name: a.title, position: 1, total: 2 })
    expect(counter.begin(b)).toEqual({ name: b.title, position: 2, total: 2 })
  })

  it('gives a retry the number its first try had', () => {
    const counter = createTestBeginCounter(2)
    counter.begin(a)
    counter.begin(b)
    expect(counter.begin(a)?.position).toBe(1)
  })

  it("uses the caller's count until the reporter's list arrives", () => {
    const counter = createTestBeginCounter(3)
    expect(counter.begin(a)).toEqual({ name: a.title, position: 1, total: 3 })
  })
})

describe('streaming reporter -> counter round-trip', () => {
  /** Run the emitted reporter the way the subprocess would, capturing its lines. */
  function emit(drive: (r: { onBegin: (c: unknown, s: unknown) => void; onTestBegin: (t: unknown) => void }) => void): string[] {
    const mod: { exports: any } = { exports: {} }
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
    new Function('module', STREAMING_REPORTER_CODE)(mod)
    const reporter = new mod.exports()
    const captured: string[] = []
    const orig = process.stdout.write
    ;(process.stdout as any).write = (s: unknown) => { captured.push(String(s)); return true }
    try { drive(reporter) } finally { process.stdout.write = orig }
    return captured.join('').split('\n').filter(Boolean)
  }

  it('sends a plan and one line per test that the counter numbers', () => {
    const asTest = (t: { title: string; file: string }) => ({ title: t.title, location: { file: t.file } })
    const lines = emit((r) => {
      r.onBegin({}, { allTests: () => [helper, a, b].map(asTest) })
      r.onTestBegin(asTest(helper))
      r.onTestBegin(asTest(a))
    })

    const counter = createTestBeginCounter(0)
    const begun: unknown[] = []
    for (const line of lines) {
      if (line.startsWith('TEST_PLAN:')) counter.plan(JSON.parse(line.slice('TEST_PLAN:'.length)).tests)
      if (line.startsWith('TEST_BEGIN:')) begun.push(counter.begin(JSON.parse(line.slice('TEST_BEGIN:'.length))))
    }
    expect(begun).toEqual([null, { name: a.title, position: 1, total: 2 }])
  })
})
