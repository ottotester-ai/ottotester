/**
 * urlFetch — SSRF guard tests.
 *
 * Two layers:
 *   - Pure guards (`validateHopUrl`, `isBlockedAddress`) tested
 *     directly: scheme allowlist, credential rejection, and the
 *     private/loopback/link-local/metadata address ranges (IPv4, IPv6,
 *     IPv4-mapped).
 *   - Live-server behavior for the network paths that can't be unit-
 *     tested: the SSRF block PROVEN by a loopback listener that records
 *     it was never connected to; per-hop redirect re-validation (a
 *     redirect to an internal literal IP is refused); the byte cap on
 *     BOTH transferred and decompressed bytes; and the timeout.
 *
 * The live tests point at a `127.0.0.1` server, which the guard blocks
 * by default — so they pass the test-only `allowlistedHostsForTests`
 * to exempt that ONE host. A redirect *target* that isn't in the set is
 * still blocked, which is exactly what proves per-hop enforcement. The
 * production route never passes the allowlist.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import {
  fetchRemoteDocument,
  validateHopUrl,
  isBlockedAddress,
  buildAddressPolicy,
  guardedRequest,
  ByteBudget,
  FetchCancelledError,
  InvalidUrlError,
  SsrfBlockedError,
  ResponseTooLargeError,
  FetchTimeoutError,
} from '../index.js'

const LOOPBACK_ALLOW = ['127.0.0.1']

let servers: Server[] = []
afterEach(async () => {
  await Promise.all(
    servers.map(s => new Promise<void>(resolve => s.close(() => resolve()))),
  )
  servers = []
})

function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer(handler)
    servers.push(server)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

describe('validateHopUrl — scheme + credential guards', () => {
  it.each(['file:///etc/passwd', 'ftp://host/x', 'data:text/html,<b>x', 'blob:https://x/y'])(
    'rejects the non-http(s) scheme %s by name',
    (url) => {
      expect(() => validateHopUrl(url)).toThrow(InvalidUrlError)
    },
  )

  it('rejects a URL that embeds credentials rather than stripping them', () => {
    expect(() => validateHopUrl('https://user:pass@example.com/')).toThrow(InvalidUrlError)
  })

  it('accepts a plain https URL', () => {
    expect(validateHopUrl('https://example.com/spec').hostname).toBe('example.com')
  })

  it('rejects a literal private/metadata IP before any DNS', () => {
    expect(() => validateHopUrl('http://169.254.169.254/latest/meta-data/')).toThrow(
      SsrfBlockedError,
    )
    expect(() => validateHopUrl('http://10.0.0.5/')).toThrow(SsrfBlockedError)
    expect(() => validateHopUrl('http://[::1]/')).toThrow(SsrfBlockedError)
  })

  // The URL parser rewrites an IPv4 address written inside IPv6
  // into hex (`[::ffff:169.254.169.254]` → `[::ffff:a9fe:a9fe]`), which
  // the old text match let through as public.
  it.each([
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:10.0.0.5]/',
    'http://[::127.0.0.1]/',
    'http://[::7f00:1]/',
    'http://[ff02::1]/',
    'http://[::]/',
    'http://[fd00:ec2::254]/',
    'http://[fe80::1]/',
  ])('rejects %s, an internal address in IPv6 form', (url) => {
    expect(() => validateHopUrl(url)).toThrow(SsrfBlockedError)
  })

  it.each(['http://[2606:4700:4700::1111]/', 'http://[::ffff:8.8.8.8]/'])(
    'accepts %s, a public address in IPv6 form',
    (url) => {
      expect(() => validateHopUrl(url)).not.toThrow()
    },
  )
})

describe('isBlockedAddress — range coverage', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '0.0.0.0',
    '100.64.0.1', // CGNAT
  ])('blocks IPv4 %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true)
  })

  it.each([
    '192.0.0.1', // IETF protocol assignments
    '198.18.0.1', // benchmarking
    '224.0.0.1', // multicast
    '240.0.0.1', // reserved
    '255.255.255.255', // broadcast
  ])('blocks reserved IPv4 %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true)
  })

  it.each(['8.8.8.8', '1.1.1.1', '203.0.113.10'])('allows public IPv4 %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false)
  })

  it.each([
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    // The hex forms the URL parser produces, the compatible form,
    // and multicast.
    '::ffff:a9fe:a9fe',
    '::ffff:7f00:1',
    '::ffff:a00:5',
    '::127.0.0.1',
    '::7f00:1',
    'ff02::1',
    'FF05::2',
  ])('blocks IPv6 %s (incl. IPv4-mapped and -compatible forms)', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true)
  })

  it.each(['2606:4700:4700::1111', '::ffff:808:808', '::ffff:8.8.8.8'])(
    'allows public IPv6 %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false)
    },
  )
})

describe('fetchRemoteDocument — SSRF block proven by no-connect', () => {
  it('refuses a loopback URL and never connects to the listener', async () => {
    let connected = false
    const base = await listen((_req, res) => {
      connected = true
      res.end('should never be reached')
    })
    // No allowlist → the loopback host is blocked. The socket must
    // never open, so the listener records zero requests.
    await expect(
      fetchRemoteDocument(base, { maxBytes: 1024, timeoutMs: 2000 }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(connected).toBe(false)
  })
})

describe('fetchRemoteDocument — redirect re-validation', () => {
  it('follows a public hop but refuses a redirect to an internal address', async () => {
    const base = await listen((_req, res) => {
      res.statusCode = 302
      res.setHeader('location', 'http://169.254.169.254/latest/meta-data/')
      res.end()
    })
    // The initial host is allowlisted; the redirect target (a literal
    // metadata IP) is NOT — so the second hop is refused.
    await expect(
      fetchRemoteDocument(base, {
        maxBytes: 1024,
        timeoutMs: 2000,
        allowlistedHostsForTests: LOOPBACK_ALLOW,
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
  })

  it('refuses a redirect to a Never read site written with the DNS root dot', async () => {
    const base = await listen((_req, res) => {
      res.statusCode = 302
      res.setHeader('location', 'http://docs.example.com./spec')
      res.end()
    })
    // Refused by name at the redirect hop, before any DNS lookup.
    await expect(
      fetchRemoteDocument(base, {
        maxBytes: 1024,
        timeoutMs: 2000,
        allowlistedHostsForTests: LOOPBACK_ALLOW,
        policy: buildAddressPolicy({ internalAddresses: 'blocked', alwaysAllow: [], neverRead: ['*.example.com'] }),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
  })

  it('reads the body after a normal same-host redirect', async () => {
    const base = await listen((req, res) => {
      if (req.url === '/final') {
        res.setHeader('content-type', 'text/plain')
        res.end('final body')
        return
      }
      res.statusCode = 302
      res.setHeader('location', '/final')
      res.end()
    })
    const result = await fetchRemoteDocument(base, {
      maxBytes: 1024,
      timeoutMs: 2000,
      allowlistedHostsForTests: LOOPBACK_ALLOW,
    })
    expect(result.bytes.toString('utf8')).toBe('final body')
    expect(result.contentType).toContain('text/plain')
  })
})

describe('fetchRemoteDocument — byte cap', () => {
  it('aborts when transferred bytes exceed the cap', async () => {
    const base = await listen((_req, res) => {
      res.setHeader('content-type', 'text/plain')
      // Stream more than the cap, in chunks, without a Content-Length.
      const chunk = Buffer.alloc(4096, 0x61)
      let sent = 0
      const pump = () => {
        if (sent > 200_000) return res.end()
        res.write(chunk)
        sent += chunk.length
        setImmediate(pump)
      }
      pump()
    })
    await expect(
      fetchRemoteDocument(base, {
        maxBytes: 50_000,
        timeoutMs: 3000,
        allowlistedHostsForTests: LOOPBACK_ALLOW,
      }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it('aborts when a small gzip payload decompresses past the cap (gzip-bomb guard)', async () => {
    // 1 MB of zeros compresses to a few KB; decompressing it must trip
    // the 50 KB cap even though the transferred bytes are tiny.
    const bomb = gzipSync(Buffer.alloc(1_000_000, 0))
    const base = await listen((_req, res) => {
      res.setHeader('content-type', 'text/plain')
      res.setHeader('content-encoding', 'gzip')
      res.end(bomb)
    })
    await expect(
      fetchRemoteDocument(base, {
        maxBytes: 50_000,
        timeoutMs: 3000,
        allowlistedHostsForTests: LOOPBACK_ALLOW,
      }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })
})

describe('fetchRemoteDocument — a failure status with a big body', () => {
  it.each([404, 401])('reads a %s as an ordinary failure, not as too large, without reading its body', async (status) => {
    const base = await listen((_req, res) => {
      res.statusCode = status
      res.setHeader('content-type', 'text/html')
      res.end('x'.repeat(5000))
    })
    await expect(
      fetchRemoteDocument(base, { maxBytes: 1024, timeoutMs: 2000, allowlistedHostsForTests: LOOPBACK_ALLOW }),
    ).rejects.toMatchObject({ name: 'FetchFailedError', status })
  })
})

describe("fetchRemoteDocument — the app scan's options", () => {
  it("keeps an error answer's body, status and headers when asked", async () => {
    const base = await listen((_req, res) => {
      res.statusCode = 401
      res.setHeader('content-type', 'text/html')
      res.setHeader('set-cookie', ['a=1', 'b=2'])
      res.end('<form><input name="password"></form>')
    })
    const doc = await fetchRemoteDocument(base, {
      maxBytes: 1024,
      timeoutMs: 2000,
      allowlistedHostsForTests: LOOPBACK_ALLOW,
      keepErrorBodies: true,
    })
    expect(doc.status).toBe(401)
    expect(doc.bytes.toString()).toContain('name="password"')
    expect(doc.headers['set-cookie']).toEqual(['a=1', 'b=2'])
  })

  it("sends the caller's headers on every hop", async () => {
    const seen: Array<string | undefined> = []
    const base = await listen((req, res) => {
      seen.push(req.headers['user-agent'])
      if (req.url === '/start') {
        res.statusCode = 302
        res.setHeader('location', '/end')
        return res.end()
      }
      res.end('ok')
    })
    await fetchRemoteDocument(`${base}/start`, {
      maxBytes: 1024,
      timeoutMs: 2000,
      allowlistedHostsForTests: LOOPBACK_ALLOW,
      headers: { 'user-agent': 'scan-test' },
    })
    expect(seen).toEqual(['scan-test', 'scan-test'])
  })

  it('keeps the first bytes and stops at the cap instead of failing, closing the connection', async () => {
    let closed = false
    const base = await listen((req, res) => {
      req.socket.on('close', () => {
        closed = true
      })
      // Endless: a reader that doesn't stop itself would time out.
      const chunk = Buffer.alloc(4096, 0x61)
      const pump = () => {
        if (res.destroyed || res.writableEnded) return
        if (res.write(chunk)) setImmediate(pump)
        else res.once('drain', pump)
      }
      pump()
    })
    const doc = await fetchRemoteDocument(base, {
      maxBytes: 50_000,
      timeoutMs: 3000,
      allowlistedHostsForTests: LOOPBACK_ALLOW,
      stopAtCap: true,
    })
    expect(doc.bytes.length).toBe(50_000)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(closed).toBe(true)
  })

  it('trims one chunk bigger than the cap rather than keeping it whole', async () => {
    const base = await listen((_req, res) => {
      res.setHeader('content-length', String(1_000_000))
      res.end(Buffer.alloc(1_000_000, 0x61))
    })
    const doc = await fetchRemoteDocument(base, {
      maxBytes: 50_000,
      timeoutMs: 3000,
      allowlistedHostsForTests: LOOPBACK_ALLOW,
      stopAtCap: true,
    })
    expect(doc.bytes.length).toBe(50_000)
  })

  it('stops at the cap on the decompressed size, not the transferred one', async () => {
    const bomb = gzipSync(Buffer.alloc(1_000_000, 0))
    const base = await listen((_req, res) => {
      res.setHeader('content-encoding', 'gzip')
      res.end(bomb)
    })
    const doc = await fetchRemoteDocument(base, {
      maxBytes: 50_000,
      timeoutMs: 3000,
      allowlistedHostsForTests: LOOPBACK_ALLOW,
      stopAtCap: true,
    })
    expect(doc.bytes.length).toBe(50_000)
  })

  it('stops when the caller cancels, across redirects', async () => {
    const base = await listen(() => {
      // Never answers.
    })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    await expect(
      fetchRemoteDocument(base, {
        maxBytes: 1024,
        timeoutMs: 5000,
        allowlistedHostsForTests: LOOPBACK_ALLOW,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(FetchCancelledError)
  })
})

describe('fetchRemoteDocument — timeout', () => {
  it('rejects when the server is slower than the timeout', async () => {
    const base = await listen((_req, res) => {
      // Never respond within the window.
      setTimeout(() => res.end('too late'), 1000)
    })
    await expect(
      fetchRemoteDocument(base, {
        maxBytes: 1024,
        timeoutMs: 150,
        allowlistedHostsForTests: LOOPBACK_ALLOW,
      }),
    ).rejects.toBeInstanceOf(FetchTimeoutError)
  })
})

describe('guardedRequest — the one request both readers send', () => {
  const POLICY = buildAddressPolicy({
    internalAddresses: 'blocked',
    alwaysAllow: [],
    neverRead: [],
    hostsExemptForTests: LOOPBACK_ALLOW,
  })

  it('hands back a redirect instead of following it', async () => {
    let followed = false
    const base = await listen((req, res) => {
      if (req.url === '/next') {
        followed = true
        return res.end('next')
      }
      res.statusCode = 302
      res.setHeader('location', '/next')
      res.end()
    })
    const res = await guardedRequest(
      { url: base + '/' },
      { policy: POLICY, timeoutMs: 2000, budget: new ByteBudget(1024) },
    )
    expect(res.status).toBe(302)
    expect(res.redirectTo).toBe(base + '/next')
    expect(res.body.length).toBe(0)
    expect(followed).toBe(false)
  })

  it('sends the method, headers and body it is given', async () => {
    let seen: { method?: string; header?: string; body?: string } = {}
    const base = await listen((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        seen = { method: req.method, header: req.headers['x-test'] as string, body }
        res.end('ok')
      })
    })
    await guardedRequest(
      { url: base + '/', method: 'POST', headers: { 'x-test': 'yes', 'content-type': 'text/plain' }, body: Buffer.from('hello') },
      { policy: POLICY, timeoutMs: 2000, budget: new ByteBudget(1024) },
    )
    expect(seen).toEqual({ method: 'POST', header: 'yes', body: 'hello' })
  })

  it('draws two requests from one budget', async () => {
    const base = await listen((_req, res) => res.end('x'.repeat(600)))
    const budget = new ByteBudget(1000)
    await guardedRequest({ url: base + '/a' }, { policy: POLICY, timeoutMs: 2000, budget })
    await expect(
      guardedRequest({ url: base + '/b' }, { policy: POLICY, timeoutMs: 2000, budget }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it('stops at once when the caller cancels', async () => {
    const base = await listen(() => {
      // never answers
    })
    const controller = new AbortController()
    const pending = guardedRequest(
      { url: base + '/' },
      { policy: POLICY, timeoutMs: 10_000, budget: new ByteBudget(1024), signal: controller.signal },
    )
    setTimeout(() => controller.abort(), 50)
    await expect(pending).rejects.toBeInstanceOf(FetchCancelledError)
  })
})
