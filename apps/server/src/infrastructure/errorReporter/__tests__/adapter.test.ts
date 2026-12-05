/**
 * Tests for the errorReporter adapter.
 *
 * These tests pin the load-bearing behaviors so a future contributor
 * cannot accidentally regress them:
 *
 *   1. Master toggle defaults to OFF — a deploy that forgets the env
 *      var ships safe.
 *   2. Provider `none` no-ops even when the master toggle is ON —
 *      "enabled but no provider" must not silently route to a default.
 *   3. `captureException` / `captureMessage` log via console.warn in
 *      no-op mode — devs see errors locally.
 *   4. `flush` returns true in no-op mode — graceful-shutdown paths
 *      that await it don't treat the absent transport as a failure.
 *
 * The Sentry-backed branch is NOT exercised here — that would import
 * @sentry/* into the test runtime, and the swappability acceptance
 * check is that @sentry/* lives ONLY inside the adapter
 * implementation files. The Sentry branch is covered indirectly by
 * the primary `errorTracking.test.ts` (which tests `initErrorTracking`
 * + the scrubber directly).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  getErrorReporter,
  initErrorReporter,
  __resetReporterForTesting,
  type ErrorReporter,
} from '../index.js'

describe('errorReporter adapter', () => {
  const originalEnv = { ...process.env }
  let warnSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    __resetReporterForTesting()
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    warnSpy.mockRestore()
    logSpy.mockRestore()
    __resetReporterForTesting()
  })

  describe('master toggle defaults', () => {
    it('returns a no-op when ERROR_REPORTER_ENABLED is unset', () => {
      delete process.env.ERROR_REPORTER_ENABLED
      delete process.env.ERROR_REPORTER_PROVIDER

      const reporter = getErrorReporter()
      reporter.captureException(new Error('boom'))

      // Captures route to console.warn so a dev sees the error.
      expect(warnSpy).toHaveBeenCalledWith(
        '[errorReporter:noop] captureException',
        expect.stringContaining('boom'),
        undefined,
      )
    })

    it('returns a no-op when ERROR_REPORTER_ENABLED is the literal string "false"', () => {
      process.env.ERROR_REPORTER_ENABLED = 'false'
      process.env.ERROR_REPORTER_PROVIDER = 'sentry-saas'

      const reporter = getErrorReporter()
      reporter.captureException(new Error('boom'))

      expect(warnSpy).toHaveBeenCalledWith(
        '[errorReporter:noop] captureException',
        expect.stringContaining('boom'),
        undefined,
      )
    })

    it('returns a no-op for any non-"true" enabled value', () => {
      // Defense against typos: only literal "true" enables.
      for (const value of ['1', 'yes', 'enabled', 'TRUE-ish', '']) {
        __resetReporterForTesting()
        process.env.ERROR_REPORTER_ENABLED = value
        process.env.ERROR_REPORTER_PROVIDER = 'sentry-saas'

        const reporter = getErrorReporter()
        reporter.captureException(new Error(`tag:${value}`))

        expect(warnSpy).toHaveBeenLastCalledWith(
          '[errorReporter:noop] captureException',
          expect.stringContaining(`tag:${value}`),
          undefined,
        )
      }
    })

    it('accepts "true" with surrounding whitespace and mixed case', () => {
      // Without a Sentry-backed reporter in scope (no DSN configured),
      // the enabled+provider path will still try to dynamic-import the
      // Sentry module. That's a live runtime decision, not a config
      // parse — so we can verify the PARSE accepts the form by
      // observing the boot log line.
      process.env.ERROR_REPORTER_ENABLED = '  True  '
      process.env.ERROR_REPORTER_PROVIDER = 'sentry-saas'

      initErrorReporter()

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('enabled=true provider=sentry-saas'),
      )
    })
  })

  describe('provider parameter', () => {
    it('returns no-op when enabled=true but provider=none', () => {
      process.env.ERROR_REPORTER_ENABLED = 'true'
      process.env.ERROR_REPORTER_PROVIDER = 'none'

      const reporter = getErrorReporter()
      reporter.captureException(new Error('orphaned'))

      expect(warnSpy).toHaveBeenCalledWith(
        '[errorReporter:noop] captureException',
        expect.stringContaining('orphaned'),
        undefined,
      )
    })

    it('returns no-op when provider value is unrecognized', () => {
      // Future provider that hasn't been wired in yet — adapter must
      // not silently route somewhere unintended just because the master toggle
      // is on.
      process.env.ERROR_REPORTER_ENABLED = 'true'
      process.env.ERROR_REPORTER_PROVIDER = 'highlight'

      const reporter = getErrorReporter()
      reporter.captureException(new Error('unknown'))

      expect(warnSpy).toHaveBeenCalledWith(
        '[errorReporter:noop] captureException',
        expect.stringContaining('unknown'),
        undefined,
      )
    })

    it('logs the resolved provider at init', () => {
      process.env.ERROR_REPORTER_ENABLED = 'false'
      process.env.ERROR_REPORTER_PROVIDER = 'sentry-saas'

      initErrorReporter()

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('enabled=false provider=sentry-saas'),
      )
    })
  })

  describe('no-op reporter surface', () => {
    let reporter: ErrorReporter

    beforeEach(() => {
      delete process.env.ERROR_REPORTER_ENABLED
      __resetReporterForTesting()
      reporter = getErrorReporter()
    })

    it('captureMessage logs at the requested level', () => {
      reporter.captureMessage('hello', 'warn', { tags: { kind: 'test' } })

      expect(warnSpy).toHaveBeenCalledWith(
        '[errorReporter:noop] captureMessage [warn]',
        'hello',
        { tags: { kind: 'test' } },
      )
    })

    it('setContext / setTag / setUser / addBreadcrumb are silent no-ops', () => {
      reporter.setContext('runContext', { runId: 'r1' })
      reporter.setTag('workspaceId', 'w1')
      reporter.setUser({ id: 'u1', workspaceId: 'w1' })
      reporter.addBreadcrumb({ category: 'nav', message: '/page' })

      // No console output for these — they have no observable effect
      // when capture is off, by design.
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('flush resolves to true so graceful-shutdown paths do not stall', async () => {
      const result = await reporter.flush(1000)
      expect(result).toBe(true)
    })

    it('handles non-Error values by stringifying them', () => {
      reporter.captureException('raw string error')
      reporter.captureException({ kind: 'object', detail: 'leak' })

      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(warnSpy).toHaveBeenNthCalledWith(
        1,
        '[errorReporter:noop] captureException',
        'raw string error',
        undefined,
      )
      expect(warnSpy).toHaveBeenNthCalledWith(
        2,
        '[errorReporter:noop] captureException',
        '[object Object]',
        undefined,
      )
    })
  })
})
