/**
 * The streamed reporter line must map to a TestResult that carries the
 * spec file and a `timedOut` flag, even though `status` collapses `timedOut`
 * into `failed`. Without this, the live-feed enrichment has no way to tell a
 * sign-in-helper timeout apart from any other failure.
 */
import { describe, it, expect, vi } from 'vitest'
import * as path from 'path'
import { createRequire } from 'module'
import { STREAMING_REPORTER_CODE, streamedResultToTestResult } from '@server/infrastructure/playwright/executor.js'
import { MAX_ERROR_MESSAGE_BYTES } from '@server/infrastructure/playwright/resultsReporter.js'

const require = createRequire(import.meta.url)

describe('streamedResultToTestResult', () => {
  it('carries file + timedOut through, and still collapses status to failed', () => {
    const r = streamedResultToTestResult(
      {
        title: 'Login as Applicant',
        status: 'timedOut',
        duration: 90_000,
        file: '/runs/x/tests/_fixtures/login.spec.ts',
      },
      'run-1',
      '/runs/x',
    )
    expect(r.status).toBe('failed') // status still collapses for downstream counters
    expect(r.timedOut).toBe(true) // but the timeout signal survives
    expect(r.file).toBe('/runs/x/tests/_fixtures/login.spec.ts')
    expect(r.runId).toBe('run-1')
    expect(r.name).toBe('Login as Applicant')
    // A sign-in helper, so it is marked as a setup step.
    expect(r.setupStep).toBe(true)
  })

  it('marks the run’s own seed file as a setup step, and a person’s test as none', () => {
    const runDir = path.join(path.sep, 'runs', 'x')
    const seed = streamedResultToTestResult(
      { title: 'seed', status: 'passed', duration: 1, file: path.join(runDir, 'tests', '_ottotester-seed.spec.ts') }, 'run-3', runDir)
    const test = streamedResultToTestResult(
      { title: 'seed', status: 'passed', duration: 1, file: path.join(runDir, 'tests', 'seed.spec.ts') }, 'run-3', runDir)
    expect(seed.setupStep).toBe(true)
    expect(test.setupStep).toBeUndefined()
  })

  it('a passing test is not marked timedOut and needs no file', () => {
    const r = streamedResultToTestResult({ title: 't', status: 'passed', duration: 10 }, 'run-2', '/runs/y')
    expect(r.status).toBe('passed')
    expect(r.timedOut).toBe(false)
    expect(r.file).toBeUndefined()
    expect(r.setupStep).toBeUndefined()
    expect(r.error).toBeUndefined()
  })

  // A later data row's line on the Runs page has no other source for why
  // it failed.
  it("carries a failed test's error, without its color codes", () => {
    const r = streamedResultToTestResult({
      title: 'Download A Patent PDF', status: 'unexpected', duration: 31_000,
      error: "\u001b[31mError: expect(locator).toBeVisible() failed\u001b[39m\n\nLocator: getByText('US-6285999-B1')",
    }, 'run-4', '/runs/z')
    expect(r.status).toBe('failed')
    expect(r.error).toBe("Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('US-6285999-B1')")
  })

  it('cuts a long error to the limit a saved result keeps', () => {
    const r = streamedResultToTestResult({
      title: 'Download A Patent PDF', status: 'failed', duration: 1, error: `Error: ${'x'.repeat(MAX_ERROR_MESSAGE_BYTES * 2)}`,
    }, 'run-5', '/runs/z')
    expect(r.error!.startsWith('Error: xxx')).toBe(true)
    expect(r.error!.length).toBe(MAX_ERROR_MESSAGE_BYTES + '... [truncated]'.length)
  })
})

describe('the streaming reporter', () => {
  it("sends a failed test's error message, capped, and none for a passed test", async () => {
    const lines: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      lines.push(String(chunk))
      return true
    })
    try {
      const mod = { exports: {} as unknown }
      new Function('module', 'require', STREAMING_REPORTER_CODE)(mod, require)
      const Reporter = mod.exports as new () => { onTestEnd(test: unknown, result: unknown): void }
      const r = new Reporter()
      const test = { title: 'Download A Patent PDF', id: 't1', location: { file: '/runs/z/tests/patent.spec.ts' } }
      r.onTestEnd(test, { status: 'failed', duration: 5, attachments: [], error: { message: `Error: US-6285999-B1 ${'y'.repeat(MAX_ERROR_MESSAGE_BYTES * 10)}` } })
      r.onTestEnd(test, { status: 'passed', duration: 5, attachments: [] })
    } finally {
      write.mockRestore()
    }
    const sent = lines.filter(l => l.startsWith('TEST_RESULT:')).map(l => JSON.parse(l.slice('TEST_RESULT:'.length)))
    expect(sent[0].error.startsWith('Error: US-6285999-B1')).toBe(true)
    expect(sent[0].error.length).toBe(MAX_ERROR_MESSAGE_BYTES * 4)
    expect(sent[1].error).toBeUndefined()
  })
})

describe('the failing step and kind of failure (#92)', () => {
  it("sends the title of the test's own first failing step, not a hook's or a passing one's", () => {
    const lines: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      lines.push(String(chunk))
      return true
    })
    try {
      const mod = { exports: {} as unknown }
      new Function('module', 'require', STREAMING_REPORTER_CODE)(mod, require)
      const Reporter = mod.exports as new () => { onTestEnd(test: unknown, result: unknown): void }
      const r = new Reporter()
      const test = { title: 'Filter loans', id: 't2', location: { file: '/runs/z/tests/loans.spec.ts' } }
      r.onTestEnd(test, {
        status: 'failed', duration: 5, attachments: [], error: { message: 'boom' },
        steps: [
          { category: 'hook', title: 'Before Hooks', error: { message: 'x' } },
          { category: 'test.step', title: 'Open the loans page' },
          { category: 'test.step', title: 'Pick "Returned" in Status', error: { message: 'boom' } },
          { category: 'test.step', title: 'Click Search', error: { message: 'later' } },
        ],
      })
      r.onTestEnd(test, { status: 'failed', duration: 5, attachments: [], error: { message: 'boom' }, steps: [{ category: 'hook', title: 'After Hooks', error: { message: 'x' } }] })
      r.onTestEnd(test, { status: 'passed', duration: 5, attachments: [], steps: [{ category: 'test.step', title: 'Open the loans page' }] })
    } finally {
      write.mockRestore()
    }
    const sent = lines.filter(l => l.startsWith('TEST_RESULT:')).map(l => JSON.parse(l.slice('TEST_RESULT:'.length)))
    expect(sent.map(s => s.failedStep)).toEqual(['Pick "Returned" in Status', undefined, undefined])
  })

  it('carries the failing step and reads the kind of failure from the error, for a test that failed only', () => {
    const failed = streamedResultToTestResult(
      { title: 'T', status: 'failed', duration: 1, error: "\u001b[31mlocator.click: Timeout 5000ms exceeded.\nwaiting for selector 'x'\u001b[39m", failedStep: 'Click Search' },
      'run-1', '/runs/x')
    expect(failed.failedStep).toBe('Click Search')
    expect(failed.failureKind).toBe('selector-not-found')
    const passed = streamedResultToTestResult({ title: 'T', status: 'passed', duration: 1 }, 'run-1', '/runs/x')
    expect(passed.failedStep).toBeUndefined()
    expect(passed.failureKind).toBeUndefined()
  })

  it('reads a time-out with no error as a time-out, and any other failure with none as unknown', () => {
    expect(streamedResultToTestResult({ title: 'T', status: 'timedOut', duration: 1 }, 'r', '/runs/x').failureKind).toBe('timeout')
    expect(streamedResultToTestResult({ title: 'T', status: 'interrupted', duration: 1 }, 'r', '/runs/x').failureKind).toBe('unknown')
  })
})
