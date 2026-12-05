/**
 * The favicon lookup reads only through the guarded fetcher: an address a
 * member types can't make the server reach a cloud metadata address,
 * directly or by a redirect, and an ordinary site still gives its icon.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveFavicon } from '../favicon.js'

let server: Server | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  if (server) await new Promise<void>((done) => server!.close(() => done()))
  server = undefined
})

/** A local site answering each path from `routes`; anything else is 404. */
async function site(routes: Record<string, (res: import('node:http').ServerResponse) => void>): Promise<string> {
  server = createServer((req, res) => {
    const route = routes[req.url ?? '']
    if (route) route(res)
    else res.writeHead(404).end()
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', () => done()))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('resolveFavicon', () => {
  it("gives the icon a site's page links to", async () => {
    const origin = await site({
      '/': (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><link rel="icon" href="/brand.png"></head></html>'),
    })
    expect(await resolveFavicon(`${origin}/login`)).toBe(`${origin}/brand.png`)
  })

  it('falls back to /favicon.ico when the site has one', async () => {
    const origin = await site({
      '/': (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html></html>'),
      '/favicon.ico': (res) => res.writeHead(200, { 'content-type': 'image/x-icon' }).end('icon'),
    })
    expect(await resolveFavicon(origin)).toBe(`${origin}/favicon.ico`)
  })

  it('never uses the plain fetch, and reaches nothing at a metadata address', async () => {
    const plainFetch = vi.spyOn(globalThis, 'fetch')
    const icon = await resolveFavicon('http://169.254.169.254/latest/meta-data/')
    expect(icon).not.toContain('169.254.169.254')
    expect(plainFetch).not.toHaveBeenCalled()
  })

  it('does not follow a redirect to a metadata address', async () => {
    const plainFetch = vi.spyOn(globalThis, 'fetch')
    const origin = await site({
      '/': (res) => res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end(),
      '/favicon.ico': (res) => res.writeHead(302, { location: 'http://169.254.169.254/favicon.ico' }).end(),
    })
    const icon = await resolveFavicon(origin)
    expect(icon).not.toContain('http')
    expect(plainFetch).not.toHaveBeenCalled()
  })
})
