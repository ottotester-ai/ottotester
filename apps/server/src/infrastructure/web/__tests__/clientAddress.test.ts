/**
 * The caller's address for the auth routes (`clientAddress.ts`).
 *
 * - `TRUSTED_PROXIES` is read as a list of addresses or ranges. Blank
 *   trusts no proxy, and anything else stops the server.
 * - A real Express app shows what the auth library would see: the
 *   connection's own address when no proxy is trusted, the caller a
 *   trusted proxy names when one is, and never a header the caller sent
 *   themselves.
 * - The library is asked through its own reader (`getIP`) with the
 *   options `betterAuth.ts` passes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { getIP } from '@better-auth/core/utils/ip'
import {
  CLIENT_ADDRESS_HEADER,
  TrustedProxiesInvalid,
  passClientAddress,
  trustProxySetting,
  trustedProxies,
} from '../clientAddress.js'

describe('TRUSTED_PROXIES', () => {
  it('is empty when blank or unset, which trusts no proxy', () => {
    expect(trustedProxies({})).toEqual([])
    expect(trustedProxies({ TRUSTED_PROXIES: '  ' })).toEqual([])
    expect(trustProxySetting({ TRUSTED_PROXIES: '' })).toBe(false)
  })

  it('takes addresses, ranges and named ranges, split on commas or spaces', () => {
    expect(trustedProxies({ TRUSTED_PROXIES: '10.0.0.1, 172.16.0.0/12 fd00::/8,loopback uniquelocal linklocal' }))
      .toEqual(['10.0.0.1', '172.16.0.0/12', 'fd00::/8', 'loopback', 'uniquelocal', 'linklocal'])
  })

  it.each(['proxy.example.com', '*', 'true', '1', '10.0.0.0/33', 'fd00::/129', '10.0.0.0/8/1', '/8', '10.0.0.0/x'])(
    'refuses %s',
    (entry) => {
      expect(() => trustedProxies({ TRUSTED_PROXIES: `10.0.0.1, ${entry}` })).toThrow(TrustedProxiesInvalid)
    },
  )
})

describe('the address the auth routes see', () => {
  let server: Server | null = null
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()))
    server = null
  })

  /** An app set up as `index.ts` sets it up, answering with the header
   * it set and the address the auth library reads from it. */
  async function app(env: NodeJS.ProcessEnv, host = '127.0.0.1'): Promise<string> {
    const a = express()
    a.set('trust proxy', trustProxySetting(env))
    a.all('/api/auth/*splat', passClientAddress, (req, res) => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
      res.json({
        header: req.headers[CLIENT_ADDRESS_HEADER],
        library: getIP(new Request('http://x/api/auth/sign-in/email', { headers }), {
          advanced: { ipAddress: { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] } },
        }),
      })
    })
    server = createServer(a)
    await new Promise<void>((r) => server!.listen(0, host, r))
    const shown = host.includes(':') ? `[${host}]` : host
    return `http://${shown}:${(server!.address() as AddressInfo).port}/api/auth/sign-in/email`
  }

  const ask = async (url: string, headers: Record<string, string> = {}) =>
    (await (await fetch(url, { headers })).json()) as { header: string; library: string }

  it('with no trusted proxy, is the connection address, whatever the caller sends', async () => {
    const url = await app({})
    expect(await ask(url)).toEqual({ header: '127.0.0.1', library: '127.0.0.1' })
    expect(await ask(url, { 'x-forwarded-for': '203.0.113.9', [CLIENT_ADDRESS_HEADER]: '198.51.100.7' }))
      .toEqual({ header: '127.0.0.1', library: '127.0.0.1' })
  })

  it('behind a trusted proxy, is the caller the proxy names', async () => {
    const url = await app({ TRUSTED_PROXIES: 'loopback' })
    expect(await ask(url, { 'x-forwarded-for': '203.0.113.9' })).toEqual({ header: '203.0.113.9', library: '203.0.113.9' })
  })

  it('behind a trusted proxy, ignores an address the caller put in front of the real one', async () => {
    const url = await app({ TRUSTED_PROXIES: '127.0.0.1' })
    // The caller sent their own X-Forwarded-For; the proxy added the address
    // it saw them connect from at the end.
    expect(await ask(url, { 'x-forwarded-for': '198.51.100.7, 203.0.113.9', [CLIENT_ADDRESS_HEADER]: '198.51.100.7' }))
      .toEqual({ header: '203.0.113.9', library: '203.0.113.9' })
  })

  // The session list shows an IPv6 address with its last four groups as
  // zeros (the library keeps the first half). The help says to add /64 to
  // that address. Here the proxy connects from ::1, shown as all zeros.
  const SHOWN_FOR_LOOPBACK_V6 = '0000:0000:0000:0000:0000:0000:0000:0000'

  it('behind an IPv6 proxy, trusts it through the /64 range the session list shows', async () => {
    const url = await app({ TRUSTED_PROXIES: `${SHOWN_FOR_LOOPBACK_V6}/64` }, '::1')
    expect(await ask(url, { 'x-forwarded-for': '203.0.113.9' })).toEqual({ header: '203.0.113.9', library: '203.0.113.9' })
  })

  it('behind an IPv6 proxy, does not trust it through the shown address without /64', async () => {
    const url = await app({ TRUSTED_PROXIES: SHOWN_FOR_LOOPBACK_V6 }, '::1')
    const seen = await ask(url, { 'x-forwarded-for': '203.0.113.9' })
    expect(seen.header).toBe('::1')
    expect(seen.library).toBe(SHOWN_FOR_LOOPBACK_V6)
  })

  it('from a caller that is not a trusted proxy, ignores its X-Forwarded-For', async () => {
    const url = await app({ TRUSTED_PROXIES: '10.0.0.1' })
    expect(await ask(url, { 'x-forwarded-for': '203.0.113.9' })).toEqual({ header: '127.0.0.1', library: '127.0.0.1' })
  })
})

describe('the server wiring', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const read = (p: string) => readFileSync(resolve(here, '..', '..', '..', p), 'utf-8')

  it('sets trust proxy from the setting and hands the auth routes the address', () => {
    const index = read('index.ts')
    expect(index).toContain("app.set('trust proxy', trustProxySetting())")
    expect(index).toContain('app.all(authRoute, passClientAddress, toNodeHandler(auth))')
    expect([...index.matchAll(/toNodeHandler\(auth\)/g)]).toHaveLength(1)
  })

  it('tells the auth library to read only that header', () => {
    const auth = read('infrastructure/auth/betterAuth.ts')
    expect(auth).toContain('export const AUTH_CLIENT_ADDRESS = { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] }')
    expect(auth).toContain('advanced: { ipAddress: AUTH_CLIENT_ADDRESS },')
  })
})
