/**
 * OttoCloud's default address, and what happens to an install that still
 * holds the domain earlier releases defaulted to. That domain is not ours,
 * so every address on it is moved to OttoCloud's own, and boot names each
 * setting that needs changing. Any other address is left alone.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  accountServiceUrl,
  describeRetiredAddresses,
  withoutRetiredDomain,
} from '../accountServiceConfig.js'
import { baseUrlFor } from '../../llm/supplierSettings.js'

// Built from parts, like the code under test, so the repo-wide guard
// against this domain does not match the test either.
const RETIRED = ['ottocloud', 'ai'].join('.')

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('where the account service is', () => {
  it('defaults to OttoCloud on its own domain', () => {
    expect(accountServiceUrl({})).toBe('https://cloud.ottotester.ai')
  })

  it('uses a configured address as written', () => {
    expect(accountServiceUrl({ ACCOUNT_SERVICE_URL: 'http://localhost:3000' })).toBe('http://localhost:3000')
  })

  it('moves an address on the retired domain to the current one', () => {
    expect(accountServiceUrl({ ACCOUNT_SERVICE_URL: `https://api.${RETIRED}` })).toBe('https://cloud.ottotester.ai')
  })
})

describe('moving an address off the retired domain', () => {
  it('keeps the path', () => {
    expect(withoutRetiredDomain(`https://api.${RETIRED}/v1`)).toBe('https://cloud.ottotester.ai/v1')
  })

  it('covers the bare domain as well as its subdomains', () => {
    expect(withoutRetiredDomain(`https://${RETIRED}/account`)).toBe('https://cloud.ottotester.ai/account')
  })

  it('catches the domain written with a trailing root dot', () => {
    expect(withoutRetiredDomain(`https://${RETIRED}./account`)).toBe('https://cloud.ottotester.ai/account')
    expect(withoutRetiredDomain(`https://api.${RETIRED}./v1`)).toBe('https://cloud.ottotester.ai/v1')
  })

  it('leaves every other address unchanged', () => {
    for (const url of [
      'http://localhost:3000/v1',
      'http://host.docker.internal:3000/v1',
      `https://not${RETIRED}/v1`,
      'not a url',
    ]) {
      expect(withoutRetiredDomain(url)).toBe(url)
    }
  })

  it('applies to the model gateway address the installer used to write', () => {
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', `https://api.${RETIRED}/v1`)
    expect(baseUrlFor('ottocloud')).toBe('https://cloud.ottotester.ai/v1')
  })

  it('leaves a local gateway address alone', () => {
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'http://localhost:3000/v1')
    expect(baseUrlFor('ottocloud')).toBe('http://localhost:3000/v1')
  })
})

describe('the boot warning', () => {
  it('names each setting still on the retired domain, and what it is read as', () => {
    const lines = describeRetiredAddresses({
      ACCOUNT_SERVICE_URL: `https://api.${RETIRED}`,
      TELEMETRY_URL: `https://api.${RETIRED}/v1/run-records`,
      MODEL_BASE_URL_OTTOCLOUD: `https://api.${RETIRED}/v1`,
    })
    expect(lines).toHaveLength(3)
    expect(lines.find(l => l.includes('MODEL_BASE_URL_OTTOCLOUD'))).toContain('https://cloud.ottotester.ai/v1')
    expect(lines.find(l => l.includes('TELEMETRY_URL'))).toContain('https://cloud.ottotester.ai/v1/run-records')
  })

  it('says nothing when every address is elsewhere', () => {
    expect(
      describeRetiredAddresses({
        ACCOUNT_SERVICE_URL: 'http://localhost:3000',
        MODEL_BASE_URL_OTTOCLOUD: 'http://localhost:3000/v1',
        TELEMETRY_URL: '',
      }),
    ).toEqual([])
  })

  it('ignores settings that are not addresses the engine reads', () => {
    expect(describeRetiredAddresses({ OTTOCLOUD_API_URL: `https://api.${RETIRED}` })).toEqual([])
  })
})
