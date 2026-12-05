import { describe, it, expect } from 'vitest'

import { isTraceArtifactKey } from '@server/infrastructure/runArtifacts/runArtifactKey.js'

describe('isTraceArtifactKey', () => {
  it('matches anything under a traces/ directory', () => {
    expect(isTraceArtifactKey('traces/trace.zip')).toBe(true)
    expect(isTraceArtifactKey('traces/nested/whatever.bin')).toBe(true)
    // Works on a full S3 object key too (segment-based, prefix harmless).
    expect(
      isTraceArtifactKey('runs/org/ws/app/variant/run/traces/trace.zip'),
    ).toBe(true)
  })

  it('matches a trace*.zip file anywhere (the per-test trace beside results)', () => {
    expect(isTraceArtifactKey('test-results/my-spec/trace.zip')).toBe(true)
    expect(isTraceArtifactKey('test-results/my-spec/trace-1.zip')).toBe(true)
    expect(isTraceArtifactKey('TRACE.ZIP')).toBe(true) // case-insensitive
  })

  it('does NOT match the report, screenshots, error-context, or videos', () => {
    expect(isTraceArtifactKey('html-report/index.html')).toBe(false)
    expect(isTraceArtifactKey('test-results/my-spec/error-context.md')).toBe(false)
    expect(isTraceArtifactKey('test-results/my-spec/screenshot.png')).toBe(false)
    expect(isTraceArtifactKey('test-results/my-spec/video.webm')).toBe(false)
    // A zip that isn't a trace stays.
    expect(isTraceArtifactKey('html-report/data/bundle.zip')).toBe(false)
  })
})
