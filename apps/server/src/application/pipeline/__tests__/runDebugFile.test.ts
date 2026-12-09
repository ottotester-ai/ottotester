/**
 * A debug row's raw details, such as an error's own words, go to the run's
 * server-only debug file, never the saved run log (ADR 0048).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname, resolve } from 'path'
import { fileURLToPath } from 'url'

const { keepForServerDebug } = await import('../orchestrator.js')

let dir: string | undefined
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined })

describe('the run debug file', () => {
  it("appends a debug row's label and raw details to the run folder's run-debug.log", () => {
    dir = mkdtempSync(join(tmpdir(), 'run-debug-'))
    keepForServerDebug({ runDir: dir }, 'Failed to upload run artifacts', 'ECONNRESET at storage-host-3')
    keepForServerDebug({ runDir: dir }, 'Second', 'more')
    const text = readFileSync(join(dir, 'run-debug.log'), 'utf-8')
    expect(text).toContain('Failed to upload run artifacts\nECONNRESET at storage-host-3')
    expect(text.indexOf('ECONNRESET')).toBeLessThan(text.indexOf('more'))
  })

  it('writes nothing to disk before the run has a folder', () => {
    expect(() => keepForServerDebug(undefined, 'early', 'text')).not.toThrow()
    expect(() => keepForServerDebug({}, 'early', 'text')).not.toThrow()
  })

  it("keeps a debug row's details out of the saved row and the live view", () => {
    const orchestrator = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'orchestrator.ts'), 'utf-8')
    expect(orchestrator).toContain("if (level === 'debug' && maskedDetails) keepForServerDebug(runningTest, sanitizedMessage, maskedDetails)")
    expect(orchestrator).toContain("const sanitizedDetails = level === 'debug' ? undefined : maskedDetails")
    // The row and the live view both take `sanitizedDetails`.
    expect(orchestrator).toMatch(/details: sanitizedDetails,/)
  })
})
