/**
 * The post-processor reads a fixture spec's sign-in route disposition off the
 * run result, the same place it already reads the screenshot.
 *
 * A recorded sign-in route that failed attaches `signInRouteDisposition` to
 * the run result; Playwright's JSON report carries it inline as base64. This
 * proves the post-processor decodes it onto the `TestResult`, so it flows on
 * to the executing handler's stale write.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { postProcess } from '../postProcessor.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'

let runDir: string

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-postproc-'))
  fs.mkdirSync(runOutputDir(runDir))
})
afterEach(() => {
  fs.rmSync(runDir, { recursive: true, force: true })
})

function writeResults(attachments: unknown[], status = 'passed'): void {
  const report = {
    suites: [
      {
        specs: [
          {
            title: 'Login as Applicant via Login.gov',
            tests: [{ results: [{ status, duration: 10, attachments }] }],
          },
        ],
      },
    ],
  }
  fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify(report))
}

function inlineAttachment(name: string, obj: unknown) {
  return { name, contentType: 'application/json', body: Buffer.from(JSON.stringify(obj)).toString('base64') }
}

describe('postProcess — sign-in route disposition', () => {
  it('reads an inline (base64) disposition attachment onto the result', () => {
    const disp = { role: 'Applicant', recordingId: 'rec-1', disposition: 'recording-invalid', failedStepIndex: 2 }
    writeResults([inlineAttachment('signInRouteDisposition', disp)])
    const { results } = postProcess(runDir, 'run-1')
    expect(results[0].signInRouteDisposition).toEqual(disp)
  })

  it('carries the disposition even on a passing test (a lower route signed in) — AC 10', () => {
    const disp = { role: 'Applicant', recordingId: 'rec-1', disposition: 'recording-invalid' }
    writeResults([inlineAttachment('signInRouteDisposition', disp)], 'passed')
    const { results } = postProcess(runDir, 'run-1')
    expect(results[0].status).toBe('passed')
    expect(results[0].signInRouteDisposition).toMatchObject({ disposition: 'recording-invalid' })
  })

  it('leaves the field undefined when no disposition was attached', () => {
    writeResults([{ name: 'screenshot', path: '/tmp/x.png' }])
    const { results } = postProcess(runDir, 'run-1')
    expect(results[0].signInRouteDisposition).toBeUndefined()
  })

  it('ignores a malformed disposition attachment rather than throwing', () => {
    writeResults([{ name: 'signInRouteDisposition', contentType: 'application/json', body: Buffer.from('not json').toString('base64') }])
    const { results } = postProcess(runDir, 'run-1')
    expect(results[0].signInRouteDisposition).toBeUndefined()
  })
})
