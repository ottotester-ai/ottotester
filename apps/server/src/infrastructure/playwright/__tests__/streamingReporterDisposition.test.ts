/**
 * The streaming reporter forwards the sign-in route disposition on the
 * load-bearing path: the checkpoint consumes the STREAMING results
 * (not `postProcess`), so the stale write depends on this path
 * carrying the disposition end to end.
 *
 * The reporter runs in the Playwright subprocess and cannot import the parser,
 * so it FORWARDS the raw attachment and the backend parses it through the one
 * shared `readSignInRouteDisposition`. These tests run the emitted reporter
 * against a fake Playwright result and prove the round-trip: reporter forwards
 * -> shared parser reconstructs the exact disposition. This is the executor
 * path, distinct from the postProcess path.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { STREAMING_REPORTER_CODE } from '../executor.js'
import { readSignInRouteDisposition } from '../signInRouteDisposition.js'

/** Build the emitted reporter class the same way the subprocess would. */
function makeReporter(): { onTestEnd: (test: unknown, result: unknown) => void } {
  const mod: { exports: any } = { exports: {} }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  new Function('module', STREAMING_REPORTER_CODE)(mod)
  return new mod.exports()
}

/** Run onTestEnd, capture the streamed TEST_RESULT line, return its parsed JSON. */
function streamedPayload(result: unknown): any {
  const reporter = makeReporter()
  const captured: string[] = []
  const orig = process.stdout.write
  ;(process.stdout as any).write = (s: unknown) => {
    captured.push(String(s))
    return true
  }
  try {
    reporter.onTestEnd({ title: 'Login as Applicant via Login.gov' }, result)
  } finally {
    process.stdout.write = orig
  }
  const line = captured.join('').split('\n').find((l) => l.startsWith('TEST_RESULT:'))
  if (!line) throw new Error('no TEST_RESULT line emitted')
  return JSON.parse(line.slice('TEST_RESULT:'.length))
}

const disp = { role: 'Applicant', recordingId: 'rec-1', disposition: 'recording-invalid', failedStepIndex: 1 }

describe('streaming reporter -> shared parser round-trip', () => {
  it('forwards an inline (Buffer body) disposition that the shared parser reconstructs exactly', () => {
    const payload = streamedPayload({
      status: 'passed',
      duration: 12,
      attachments: [{ name: 'signInRouteDisposition', contentType: 'application/json', body: Buffer.from(JSON.stringify(disp)) }],
    })
    // The reporter forwarded the RAW attachment, base64-encoded — it did not parse.
    expect(payload.signInRouteDispositionAttachment).toMatchObject({ name: 'signInRouteDisposition' })
    expect(payload.signInRouteDispositionAttachment.body).toMatch(/^[A-Za-z0-9+/=]+$/)
    // The ONE shared parser reconstructs the disposition the checkpoint reads.
    expect(readSignInRouteDisposition([payload.signInRouteDispositionAttachment], os.tmpdir())).toEqual(disp)
  })

  it('forwards a file-backed (path) disposition that the shared parser reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-disp-'))
    const file = path.join(dir, 'disp.json')
    fs.writeFileSync(file, JSON.stringify(disp))
    try {
      const payload = streamedPayload({
        status: 'failed',
        duration: 5,
        attachments: [{ name: 'signInRouteDisposition', contentType: 'application/json', path: file }],
      })
      expect(payload.signInRouteDispositionAttachment).toMatchObject({ path: file })
      expect(readSignInRouteDisposition([payload.signInRouteDispositionAttachment], os.tmpdir())).toEqual(disp)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards nothing when the test attached no disposition', () => {
    const payload = streamedPayload({ status: 'passed', duration: 3, attachments: [{ name: 'screenshot', path: '/tmp/x.png' }] })
    expect(payload.signInRouteDispositionAttachment).toBeUndefined()
    expect(readSignInRouteDisposition([], os.tmpdir())).toBeUndefined()
  })
})
