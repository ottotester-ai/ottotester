/**
 * Sentry APM routing — the tool-fit split decision functions.
 * Pure helpers, tested without standing up the Sentry SDK.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import {
  decideSentrySampleRate,
  resolveSentryTracesSampleRate,
} from '@server/infrastructure/observability/errorTracking.js'

describe('decideSentrySampleRate — what goes to Sentry APM', () => {
  const RATE = 0.1

  it('drops AI/agent/tool spans (Phoenix owns the agent tree)', () => {
    expect(decideSentrySampleRate('ai.generateText', RATE)).toBe(0)
    expect(decideSentrySampleRate('ai.generateText.doGenerate agent:generator', RATE)).toBe(0)
    expect(decideSentrySampleRate('agent:planner', RATE)).toBe(0)
    expect(decideSentrySampleRate('ai.toolCall agent:generator', RATE)).toBe(0)
    expect(decideSentrySampleRate('tool:browser_verify', RATE)).toBe(0)
  })

  it('drops background-poller spans (noise)', () => {
    expect(decideSentrySampleRate('mongoose.CandidateProposalOutbox.findOneAndUpdate', RATE)).toBe(0)
    expect(decideSentrySampleRate('mongoose.WebhookOutbox.findOneAndUpdate', RATE)).toBe(0)
    expect(decideSentrySampleRate('mongoose.SlackOutbox.findOneAndUpdate', RATE)).toBe(0)
    expect(decideSentrySampleRate('mongoose.ScheduledJob.find', RATE)).toBe(0)
    expect(decideSentrySampleRate('mongoose.ScheduledRun.find', RATE)).toBe(0)
  })

  it('samples real HTTP + meaningful DB transactions at the configured rate', () => {
    expect(decideSentrySampleRate('GET /api/me/notifications', RATE)).toBe(RATE)
    expect(decideSentrySampleRate('PUT /api/workspaces/ws-1/applications/app-1', RATE)).toBe(RATE)
    // A non-poller DB op (e.g. a real request's query) rides at the rate.
    expect(decideSentrySampleRate('mongoose.User.findOne', RATE)).toBe(RATE)
  })

  it('honors a 0 rate (APM off) regardless of name', () => {
    expect(decideSentrySampleRate('GET /api/me', 0)).toBe(0)
  })

  it('drops blank / unnamed transactions', () => {
    expect(decideSentrySampleRate('', RATE)).toBe(0)
    expect(decideSentrySampleRate('   ', RATE)).toBe(0)
  })
})

describe('resolveSentryTracesSampleRate', () => {
  const KEY = 'SENTRY_TRACES_SAMPLE_RATE'
  // Save + restore the operator's value so the suite never wipes an
  // env var the runner had set (env-isolation pattern, Copilot review).
  let prev: string | undefined
  beforeEach(() => { prev = process.env[KEY] })
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY]
    else process.env[KEY] = prev
  })

  it('defaults to 0 (APM off) when unset', () => {
    expect(resolveSentryTracesSampleRate()).toBe(0)
  })

  it('honors a valid in-range rate', () => {
    process.env[KEY] = '0.25'
    expect(resolveSentryTracesSampleRate()).toBe(0.25)
  })

  it('falls back to 0 on non-numeric / out-of-range values', () => {
    for (const bad of ['abc', '-0.1', '1.5', '']) {
      process.env[KEY] = bad
      expect(resolveSentryTracesSampleRate()).toBe(0)
    }
  })
})
