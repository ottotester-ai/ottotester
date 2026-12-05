/**
 * frontendBaseUrl builds the start of every link we send out, so a
 * value that is not one web address breaks every one of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { frontendBaseUrl, runPageUrl, warnRetiredAddressSetting } from './frontendUrl.js'

const saved = {
  FRONTEND_URL: process.env.FRONTEND_URL,
  CORS_ORIGINS: process.env.CORS_ORIGINS,
  APP_BASE_URL: process.env.APP_BASE_URL,
}

beforeEach(() => {
  delete process.env.FRONTEND_URL
  delete process.env.CORS_ORIGINS
  delete process.env.APP_BASE_URL
})

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('frontendBaseUrl', () => {
  it('uses the first address when FRONTEND_URL lists several', () => {
    process.env.FRONTEND_URL = 'http://localhost:8090;http://ottotester.local:8090'
    expect(frontendBaseUrl()).toBe('http://localhost:8090')
  })

  it('ignores spaces and a trailing slash', () => {
    process.env.FRONTEND_URL = ' https://app.example.test/ ; http://other.test '
    expect(frontendBaseUrl()).toBe('https://app.example.test')
  })

  it('falls back to the first CORS origin, then the local default', () => {
    process.env.CORS_ORIGINS = 'http://a.test:8090,http://b.test'
    expect(frontendBaseUrl()).toBe('http://a.test:8090')
    delete process.env.CORS_ORIGINS
    expect(frontendBaseUrl()).toBe('http://localhost:8090')
  })
})

describe('runPageUrl', () => {
  const RUN_PATH = '/workspaces/ws-1/variants/v-1/runs/run-1'

  it('is the first FRONTEND_URL address, with no trailing slash, then the run path', () => {
    process.env.FRONTEND_URL = 'https://app.example.test/;http://other.test'
    expect(runPageUrl('ws-1', 'v-1', 'run-1')).toBe(`https://app.example.test${RUN_PATH}`)
  })

  it('follows the same fallback as every other link', () => {
    process.env.CORS_ORIGINS = 'http://a.test:8090,http://b.test'
    expect(runPageUrl('ws-1', 'v-1', 'run-1')).toBe(`http://a.test:8090${RUN_PATH}`)
    delete process.env.CORS_ORIGINS
    expect(runPageUrl('ws-1', 'v-1', 'run-1')).toBe(`http://localhost:8090${RUN_PATH}`)
  })

  it('ignores APP_BASE_URL, even set to another address', () => {
    process.env.FRONTEND_URL = 'https://app.example.test'
    process.env.APP_BASE_URL = 'https://old.example.test'
    expect(runPageUrl('ws-1', 'v-1', 'run-1')).toBe(`https://app.example.test${RUN_PATH}`)
  })
})

describe('warnRetiredAddressSetting', () => {
  it('says once that APP_BASE_URL is ignored and to set FRONTEND_URL', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.APP_BASE_URL = 'https://old.example.test'
    expect(warnRetiredAddressSetting()).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/APP_BASE_URL is no longer read.*Set FRONTEND_URL instead/)
    warn.mockRestore()
  })

  it('says nothing when APP_BASE_URL is unset or blank', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(warnRetiredAddressSetting()).toBe(false)
    process.env.APP_BASE_URL = '  '
    expect(warnRetiredAddressSetting()).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})
