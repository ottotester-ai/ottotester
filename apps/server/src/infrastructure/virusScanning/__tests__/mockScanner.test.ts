import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { MockScanner } from '../mockScanner.js'

const EICAR =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'

describe('MockScanner', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // The mock's contract is to log a warn on every scan so a
    // production-leak is loud. Capture so we can assert presence
    // without polluting the test runner output.
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('reports provider as "mock"', () => {
    expect(new MockScanner().provider).toBe('mock')
  })

  it('returns clean for an empty buffer', async () => {
    const result = await new MockScanner().scan(Buffer.alloc(0))
    expect(result).toEqual({ kind: 'clean' })
  })

  it('returns clean for an arbitrary buffer', async () => {
    const result = await new MockScanner().scan(Buffer.from('hello world'))
    expect(result).toEqual({ kind: 'clean' })
  })

  it('logs a WARN on every scan so a production leak is visible', async () => {
    const scanner = new MockScanner()
    await scanner.scan(Buffer.from('a'))
    await scanner.scan(Buffer.from('b'))
    expect(warnSpy).toHaveBeenCalledTimes(2)
    // The WARN must surface the mock name AND the fix instruction so
    // a developer triaging a noisy log can act.
    expect(warnSpy.mock.calls[0]?.[0]).toContain('mock scanner invoked')
    expect(warnSpy.mock.calls[0]?.[0]).toContain('VIRUS_SCANNER=clamav')
  })

  it('detects the EICAR test signature as infected', async () => {
    const result = await new MockScanner().scan(Buffer.from(EICAR))
    expect(result).toEqual({
      kind: 'infected',
      signatures: ['Eicar-Test-Signature'],
    })
  })

  it('detects EICAR embedded inside a larger buffer', async () => {
    const payload = Buffer.concat([
      Buffer.from('lorem ipsum '),
      Buffer.from(EICAR),
      Buffer.from(' trailing'),
    ])
    const result = await new MockScanner().scan(payload)
    expect(result.kind).toBe('infected')
  })

  it('healthCheck reports reachable with a clear "no real scanning" version', async () => {
    const h = await new MockScanner().healthCheck()
    expect(h.reachable).toBe(true)
    expect(h.provider).toBe('mock')
    expect(h.version).toContain('mock')
  })
})
