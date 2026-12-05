/**
 * The streaming reporter names the own copy of a chain a test ran in (ADR
 * 0041), from its project's metadata, and where that project sorts. The
 * run's live results merge copies by it. A test in the shared run streams
 * the same line as before. The emitted reporter is run against fake
 * Playwright objects, as the subprocess would run it.
 */
import { describe, it, expect } from 'vitest'
import { STREAMING_REPORTER_CODE, streamedResultToTestResult } from '../executor.js'

function streamedLine(projectName: string, metadata: Record<string, unknown>, status = 'passed'): any {
  const mod: { exports: any } = { exports: {} }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  new Function('module', STREAMING_REPORTER_CODE)(mod)
  const reporter = new mod.exports()
  const captured: string[] = []
  const orig = process.stdout.write
  ;(process.stdout as any).write = (s: unknown) => { captured.push(String(s)); return true }
  try {
    reporter.onBegin({ projects: [{ name: 'Provides employee:exists' }, { name: 'Requires employee:exists' }, { name: projectName }] }, { allTests: () => [] })
    reporter.onTestEnd({ title: 'Create an employee', parent: { project: () => ({ name: projectName, metadata }) } }, { status, duration: 4, attachments: [] })
  } finally {
    process.stdout.write = orig
  }
  const line = captured.join('').split('\n').find(l => l.startsWith('TEST_RESULT:'))!
  return JSON.parse(line.slice('TEST_RESULT:'.length))
}

describe('the streaming reporter and own copies', () => {
  it('names the copy and its project\'s place for a test in an own copy', () => {
    const line = streamedLine('Provides employee:exists (copy for Terminate an employee)', { copy: 'tc-terminate', copyFor: 'Terminate an employee' })
    expect(line).toMatchObject({ copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 2 })
    expect(streamedResultToTestResult(line, 'r1', '/runs/r1')).toMatchObject({ copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 2 })
  })

  it('streams no copy for the shared run, so its result is as before', () => {
    const line = streamedLine('Provides employee:exists', {})
    for (const key of ['copy', 'copyFor', 'order']) {
      expect(line).not.toHaveProperty(key)
      expect(streamedResultToTestResult(line, 'r1', '/runs/r1')).not.toHaveProperty(key)
    }
  })

  it('marks an interrupted test, which reads as failed', () => {
    const result = streamedResultToTestResult(streamedLine('Provides employee:exists', {}, 'interrupted'), 'r1', '/runs/r1')
    expect(result).toMatchObject({ status: 'failed', interrupted: true })
  })
})
