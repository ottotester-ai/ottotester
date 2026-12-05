/**
 * Unit tests for the model-pricing refresh scheduled task.
 *
 * Covers the env-knob resolution (`resolveRefreshCron`) and the
 * enable/disable wiring of `startModelPricingRefresh`. The fetch →
 * convert → guard → upsert logic itself is covered by
 * `infrastructure/bi/__tests__/upstreamPricing.test.ts`.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

import {
  resolveRefreshCron,
  startModelPricingRefresh,
  stopModelPricingRefresh,
} from '@server/application/scheduling/modelPricingRefresh.js'

const ENABLED = 'MODEL_PRICING_REFRESH_ENABLED'
const CRON = 'MODEL_PRICING_REFRESH_CRON'

const restore: Record<string, string | undefined> = {}
function setEnv(key: string, value: string | undefined): void {
  if (!(key in restore)) restore[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(() => {
  stopModelPricingRefresh()
  for (const [key, value] of Object.entries(restore)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const key of Object.keys(restore)) delete restore[key]
  vi.restoreAllMocks()
})

describe('resolveRefreshCron', () => {
  it('defaults to daily 06:00 UTC when the env var is unset', () => {
    setEnv(CRON, undefined)
    expect(resolveRefreshCron()).toBe('0 6 * * *')
  })

  it('defaults when the env var is blank/whitespace', () => {
    setEnv(CRON, '   ')
    expect(resolveRefreshCron()).toBe('0 6 * * *')
  })

  it('honors a valid custom cron expression', () => {
    setEnv(CRON, '30 2 * * *')
    expect(resolveRefreshCron()).toBe('30 2 * * *')
  })

  it('falls back to the default (and warns) on an invalid expression', () => {
    setEnv(CRON, 'not-a-cron')
    const logs: string[] = []
    expect(resolveRefreshCron((lvl, msg) => logs.push(`${lvl}:${msg}`))).toBe('0 6 * * *')
    expect(logs.some(l => l.startsWith('warn:') && l.includes('invalid'))).toBe(true)
  })
})

describe('startModelPricingRefresh', () => {
  it('does not schedule the job when disabled via env', () => {
    setEnv(ENABLED, 'false')
    const logs: string[] = []
    startModelPricingRefresh((lvl, msg) => logs.push(`${lvl}:${msg}`))
    expect(logs.some(l => l.includes('disabled'))).toBe(true)
    expect(logs.some(l => l.includes('started'))).toBe(false)
  })

  it('schedules the job when enabled (default)', () => {
    setEnv(ENABLED, undefined)
    setEnv(CRON, undefined)
    const logs: string[] = []
    startModelPricingRefresh((lvl, msg) => logs.push(`${lvl}:${msg}`))
    expect(logs.some(l => l.includes("started; refreshing bi.modelPricing on cron '0 6 * * *'"))).toBe(true)
  })

  it('is idempotent — a second start is a no-op', () => {
    setEnv(ENABLED, undefined)
    const logs: string[] = []
    startModelPricingRefresh((lvl, msg) => logs.push(`${lvl}:${msg}`))
    startModelPricingRefresh((lvl, msg) => logs.push(`${lvl}:${msg}`))
    expect(logs.filter(l => l.includes('started')).length).toBe(1)
  })
})
