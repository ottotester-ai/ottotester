/**
 * Tests for `attachmentRelPath` — the helper that turns
 * Playwright's absolute attachment paths into run-relative
 * locators the artifact store can read.
 */
import { describe, it, expect } from 'vitest'
import { attachmentRelPath } from '../attachmentPath.js'

describe('attachmentRelPath', () => {
  it('strips the prefix up to and including the runId for a Docker-absolute path', () => {
    const out = attachmentRelPath(
      'run-abc-123',
      '/app/tmp/runs/run-abc-123/test-results/spec-name/test-name/screenshot.png',
    )
    expect(out).toBe('test-results/spec-name/test-name/screenshot.png')
  })

  it('normalizes Windows backslashes to forward slashes', () => {
    const out = attachmentRelPath(
      'run-abc-123',
      'C:\\app\\tmp\\runs\\run-abc-123\\test-results\\foo\\screenshot.png',
    )
    expect(out).toBe('test-results/foo/screenshot.png')
  })

  it('returns null when the runId is not present in the path', () => {
    // The anchor heuristic depends on the runId appearing somewhere
    // in the absolute path; a path from a DIFFERENT run (or a
    // mis-stamped one) should be skipped, not silently mapped.
    const out = attachmentRelPath(
      'run-abc-123',
      '/app/tmp/runs/different-run/test-results/foo/screenshot.png',
    )
    expect(out).toBeNull()
  })

  it('strips a single trailing-anchor separator (anchor-free result)', () => {
    const out = attachmentRelPath('run-1', '/runs/run-1//nested/file.png')
    // The double-slash after the anchor collapses to anchor-free
    // "nested/file.png" — callers prepend their own anchor.
    expect(out).toBe('nested/file.png')
  })

  it('handles paths where the runId is at the very end', () => {
    // Edge case: the runId is the final segment (no trailing content).
    // Should yield an empty string, not a leading-slash artifact.
    const out = attachmentRelPath('run-1', '/runs/run-1')
    expect(out).toBe('')
  })
})
