import { describe, it, expect, beforeEach, afterEach } from 'vitest'

import { getVirusScanner, resetVirusScannerForTests } from '../factory.js'
import { MockScanner } from '../mockScanner.js'
import { ClamAvScanner } from '../clamavScanner.js'

describe('virusScanning/factory', () => {
  const prevEnv = { ...process.env }

  beforeEach(() => {
    resetVirusScannerForTests()
  })
  afterEach(() => {
    // Restore env so leaking VIRUS_SCANNER from one test doesn't
    // affect another. Resetting both the env AND the cache prevents
    // either kind of order-dependency.
    process.env = { ...prevEnv }
    resetVirusScannerForTests()
  })

  it('defaults to ClamAvScanner when VIRUS_SCANNER is unset', () => {
    delete process.env.VIRUS_SCANNER
    const scanner = getVirusScanner({ orgId: 'any-org' })
    expect(scanner).toBeInstanceOf(ClamAvScanner)
    expect(scanner.provider).toBe('clamav')
  })

  it('returns MockScanner when VIRUS_SCANNER=mock', () => {
    process.env.VIRUS_SCANNER = 'mock'
    const scanner = getVirusScanner({ orgId: 'any-org' })
    expect(scanner).toBeInstanceOf(MockScanner)
    expect(scanner.provider).toBe('mock')
  })

  it('returns ClamAvScanner for VIRUS_SCANNER=clamav (case-insensitive)', () => {
    process.env.VIRUS_SCANNER = 'ClamAV'
    const scanner = getVirusScanner({ orgId: 'any-org' })
    expect(scanner).toBeInstanceOf(ClamAvScanner)
  })

  it('throws at boot on an unknown VIRUS_SCANNER value (typo defense)', () => {
    process.env.VIRUS_SCANNER = 'clamv' // typo
    expect(() => getVirusScanner({ orgId: 'any-org' })).toThrow(
      /Unknown VIRUS_SCANNER value/,
    )
  })

  it('caches the scanner across calls (single instance per process)', () => {
    process.env.VIRUS_SCANNER = 'mock'
    const a = getVirusScanner({ orgId: 'org-a' })
    const b = getVirusScanner({ orgId: 'org-b' })
    // Slice 1 ignores orgId — every org gets the same singleton.
    expect(a).toBe(b)
  })

  it('orgId is accepted on the signature today even though it is ignored', () => {
    process.env.VIRUS_SCANNER = 'mock'
    // The signature is locked in Slice 1 so a future per-org slice
    // doesn't break orchestrator call sites.
    expect(() => getVirusScanner({ orgId: 'some-org-id' })).not.toThrow()
  })
})
