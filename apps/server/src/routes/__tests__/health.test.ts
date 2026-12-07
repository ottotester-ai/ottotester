/**
 * The health check answers 200 whatever the account setup says. The
 * install scripts, the installer's readiness wait, the launch smoke test
 * and the hosted load balancer read only the status code, so a non-2xx
 * would take an install offline over a setting.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { healthRouter } from '../health.js'

const KEYS = ['PLAN_ENTITLEMENT_SOURCE', 'ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'MODEL_API_KEY_OTTOCLOUD', 'ACCOUNT_SERVICE_URL'] as const
let before: Record<string, string | undefined> = {}
let server: Server
let base: string

beforeEach(async () => {
  before = Object.fromEntries(KEYS.map(k => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  const app = express()
  app.use('/api/health', healthRouter)
  server = app.listen(0)
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const k of KEYS) {
    if (before[k] === undefined) delete process.env[k]
    else process.env[k] = before[k]
  }
})

describe('GET /api/health', () => {
  it('answers 200 "ok" when nothing is wrong', async () => {
    const res = await fetch(`${base}/api/health`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ status: 'ok', timestamp: expect.any(String) })
  })

  it('still answers 200 when the remote account setup is incomplete, with the problems in the body', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ACCOUNT_SERVICE_URL = 'https://admin:hunter2@accounts.example.test'
    const res = await fetch(`${base}/api/health`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      status: 'degraded',
      timestamp: expect.any(String),
      problems: [
        'MODEL_API_KEY_OTTOCLOUD is empty, so entitlement answers fall back to local rules until it is set (needed with PLAN_ENTITLEMENT_SOURCE=remote)',
        'ACCOUNT_SERVICE_URL must not hold a user name or password (needed with PLAN_ENTITLEMENT_SOURCE=remote)',
      ],
    })
    expect(JSON.stringify(body)).not.toContain('hunter2')
  })
})
