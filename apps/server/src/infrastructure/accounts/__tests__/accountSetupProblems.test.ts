/**
 * The boot diagnostics for a remote account setup: what counts as
 * incomplete, that it never prints a value, and what /api/health adds.
 * For now these only warn; the server still starts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  accountSetupProblems,
  accountHealth,
  addressProblem,
  accountServiceUrl,
  describeAccountSetup,
  describeAccountSetupProblem,
  describeRetiredAddresses,
} from '../accountServiceConfig.js'

const KEYS = ['PLAN_ENTITLEMENT_SOURCE', 'ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'MODEL_API_KEY_OTTOCLOUD', 'ACCOUNT_SERVICE_URL'] as const
let before: Record<string, string | undefined> = {}

beforeEach(() => {
  before = Object.fromEntries(KEYS.map(k => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
})

afterEach(() => {
  for (const k of KEYS) {
    if (before[k] === undefined) delete process.env[k]
    else process.env[k] = before[k]
  }
})

const SECRET_ADDRESS = 'https://admin:hunter2@accounts.example.test'

describe('an install left on local', () => {
  it.each([undefined, 'local', 'remot', ''])('is never checked (PLAN_ENTITLEMENT_SOURCE=%s)', value => {
    if (value !== undefined) process.env.PLAN_ENTITLEMENT_SOURCE = value
    process.env.ACCOUNT_SERVICE_URL = 'not a url'
    expect(accountSetupProblems()).toEqual([])
    expect(accountHealth()).toBeNull()
  })
})

describe('a remote install', () => {
  beforeEach(() => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
  })

  it('names the empty account key under install scope', () => {
    expect(accountSetupProblems()).toEqual([{
      setting: 'MODEL_API_KEY_OTTOCLOUD',
      problem: 'is empty, so entitlement answers fall back to local rules until it is set',
    }])
    expect(describeAccountSetupProblem(accountSetupProblems()[0])).toBe(
      '[accounts] Account setup for PLAN_ENTITLEMENT_SOURCE=remote is incomplete: MODEL_API_KEY_OTTOCLOUD is empty, so entitlement answers fall back to local rules until it is set.',
    )
  })

  it('needs only a good address under organization scope', () => {
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env.ACCOUNT_SERVICE_URL = 'http://localhost:3000'
    expect(accountSetupProblems()).toEqual([])
  })

  it.each(['', '   '])('reads an empty or blank address as the default, which is fine (%j)', value => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'key'
    process.env.ACCOUNT_SERVICE_URL = value
    expect(accountSetupProblems()).toEqual([])
  })

  it.each([
    ['not a url', 'must be an absolute http or https address'],
    ['ftp://accounts.example.test', 'must start with http:// or https://'],
    [SECRET_ADDRESS, 'must not hold a user name or password'],
  ])('names a bad address by its setting and rule, without its value (%s)', (address, rule) => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'key'
    process.env.ACCOUNT_SERVICE_URL = address
    expect(accountSetupProblems()).toEqual([{ setting: 'ACCOUNT_SERVICE_URL', problem: rule }])
    const said = JSON.stringify([accountSetupProblems(), accountHealth(), describeAccountSetup()])
    expect(said).not.toContain('hunter2')
    expect(said).not.toContain(address === 'not a url' ? 'not a url' : 'accounts.example.test')
  })

  it('checks the address as written, before the retired-domain rewrite drops its credentials', () => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'key'
    process.env.ACCOUNT_SERVICE_URL = `https://admin:hunter2@api.${['ottocloud', 'ai'].join('.')}`
    expect(accountSetupProblems()).toEqual([{ setting: 'ACCOUNT_SERVICE_URL', problem: 'must not hold a user name or password' }])
  })

  it('lists the query-string problem too, the one that refuses at boot', () => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'key'
    process.env.ACCOUNT_SERVICE_URL = 'https://admin:hunter2@accounts.example.test/?token=abc123'
    expect(accountSetupProblems()).toEqual([{ setting: 'ACCOUNT_SERVICE_URL', problem: 'must have no query string and no # part' }])
    expect(() => accountServiceUrl()).toThrow(/no query string/)
  })

  it('still refuses a query string or # part, without the value', () => {
    process.env.ACCOUNT_SERVICE_URL = 'https://accounts.example.test/?token=abc123'
    expect(() => accountServiceUrl()).toThrow(/ACCOUNT_SERVICE_URL should be the address of the service only/)
    expect(() => accountServiceUrl()).not.toThrow(/abc123/)
  })

  it('reports a degraded health with each problem by setting, and nothing when complete', () => {
    process.env.ACCOUNT_SERVICE_URL = SECRET_ADDRESS
    expect(accountHealth()).toEqual({
      status: 'degraded',
      problems: [
        'MODEL_API_KEY_OTTOCLOUD is empty, so entitlement answers fall back to local rules until it is set (needed with PLAN_ENTITLEMENT_SOURCE=remote)',
        'ACCOUNT_SERVICE_URL must not hold a user name or password (needed with PLAN_ENTITLEMENT_SOURCE=remote)',
      ],
    })
    process.env.MODEL_API_KEY_OTTOCLOUD = 'key'
    process.env.ACCOUNT_SERVICE_URL = 'https://accounts.example.test'
    expect(accountHealth()).toBeNull()
  })
})

describe('the address rule', () => {
  it.each(['https://cloud.ottotester.ai', 'http://localhost:3000', 'https://accounts.example.test/base'])('accepts %s', address => {
    expect(addressProblem(address)).toBeNull()
  })
})

describe('the retired-domain warning', () => {
  it('names a rule-breaking address by its setting only', () => {
    const retired = ['ottocloud', 'ai'].join('.')
    const lines = describeRetiredAddresses({ ACCOUNT_SERVICE_URL: `https://admin:hunter2@api.${retired}` })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('ACCOUNT_SERVICE_URL')
    expect(lines[0]).not.toContain('hunter2')
  })
})
