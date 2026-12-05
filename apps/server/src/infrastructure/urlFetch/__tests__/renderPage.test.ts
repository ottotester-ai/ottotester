/**
 * renderPage — reading a page whose text is drawn by JavaScript, in real
 * headless Chromium against a local server.
 *
 * Covers what only a real browser can show: script-drawn text is read;
 * a request the page makes to a refused address, or a redirect to one,
 * never gets through while the rest of the page still loads; WebSockets
 * are refused; images are never fetched; one byte budget holds across
 * requests running at the same time; and at the deadline the browser is
 * closed and the page's requests are cut off.
 *
 * The local server is on `127.0.0.1`, which the policy refuses, so the
 * policy exempts that one host through its test seam. Everything else
 * is checked as in production.
 *
 * Chromium: CI installs the version Playwright expects. Locally,
 * `LINK_RENDER_TEST_CHROMIUM` can point at a Chromium already on the
 * machine. With neither, the file is skipped outside CI, and fails in CI.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { existsSync } from 'node:fs'
import { createSocket } from 'node:dgram'
import { chromium, type Browser } from 'playwright'
import { buildAddressPolicy } from '../addressPolicy.js'
import { PageRenderError, renderPage, type RenderPageOptions } from '../renderPage.js'
import { extractHtml } from '../../textExtraction/index.js'

const localChromium = process.env.LINK_RENDER_TEST_CHROMIUM
const browserAvailable = localChromium ? existsSync(localChromium) : existsSync(chromium.executablePath())
const runHere = browserAvailable || Boolean(process.env.CI)

const POLICY = buildAddressPolicy({
  internalAddresses: 'blocked',
  alwaysAllow: [],
  neverRead: [],
  hostsExemptForTests: ['127.0.0.1'],
})

function options(overrides: Partial<RenderPageOptions> = {}): RenderPageOptions {
  return {
    policy: POLICY,
    timeoutMs: 15_000,
    maxBytes: 5 * 1024 * 1024,
    launchOptions: localChromium ? { executablePath: localChromium } : undefined,
    ...overrides,
  }
}

let servers: Server[] = []
let sockets: Set<Socket> = new Set()
afterEach(async () => {
  for (const s of sockets) s.destroy()
  sockets = new Set()
  await Promise.all(servers.map(s => new Promise<void>(resolve => s.close(() => resolve()))))
  servers = []
})

type Handler = (req: IncomingMessage, res: ServerResponse, base: string) => void

function serve(handler: Handler): Promise<{ base: string; server: Server; seen: string[] }> {
  const seen: string[] = []
  return new Promise((resolve) => {
    let base = ''
    const server = createServer((req, res) => {
      seen.push(req.url ?? '')
      handler(req, res, base)
    })
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    servers.push(server)
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve({ base, server, seen })
    })
  })
}

function html(res: ServerResponse, body: string): void {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><html><head><title>Help</title></head><body>${body}</body></html>`)
}

describe.skipIf(!runHere)('renderPage (real Chromium)', () => {
  it('reads text a script draws after the page loads', async () => {
    const { base } = await serve((req, res) => {
      if (req.url === '/') {
        return html(
          res,
          '<div id="app"></div><script>document.getElementById("app").innerHTML = ' +
            '"<h1>Searching trademarks</h1><p>Type a word mark and press Search to see matching records.</p>"</script>',
        )
      }
      res.statusCode = 404
      res.end()
    })
    const rendered = await renderPage(`${base}/`, options())
    expect(extractHtml(rendered, { url: base }).text).toMatch(/Type a word mark and press Search/)
  })

  it('refuses a request to an internal address, and the rest of the page still loads', async () => {
    const { base } = await serve((req, res) => {
      if (req.url === '/') {
        return html(
          res,
          '<p id="secret">waiting</p><p id="data">waiting</p><script>' +
            'fetch("http://10.0.0.5:8080/secret").then(r => r.text())' +
            '.then(t => { document.getElementById("secret").textContent = "secret: " + t })' +
            '.catch(() => { document.getElementById("secret").textContent = "secret refused" });' +
            'fetch("/data.json").then(r => r.json())' +
            '.then(d => { document.getElementById("data").textContent = d.message })</script>',
        )
      }
      if (req.url === '/data.json') {
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify({ message: 'The rest of the page loaded.' }))
      }
      res.statusCode = 404
      res.end()
    })
    const rendered = await renderPage(`${base}/`, options())
    expect(rendered).toContain('secret refused')
    expect(rendered).toContain('The rest of the page loaded.')
  })

  it('refuses a redirect from an allowed address to a refused one', async () => {
    const { base } = await serve((req, res) => {
      if (req.url === '/') {
        return html(
          res,
          '<p id="out">waiting</p><script>fetch("/hop").then(r => r.text())' +
            '.then(t => { document.getElementById("out").textContent = "got: " + t })' +
            '.catch(() => { document.getElementById("out").textContent = "redirect refused" })</script>',
        )
      }
      if (req.url === '/hop') {
        res.statusCode = 302
        res.setHeader('location', 'http://169.254.169.254/latest/meta-data/')
        return res.end()
      }
      res.statusCode = 404
      res.end()
    })
    const rendered = await renderPage(`${base}/`, options())
    expect(rendered).toContain('redirect refused')
  })

  it('follows an allowed redirect inside the page, and carries a POST through 307', async () => {
    const { base } = await serve((req, res) => {
      if (req.url === '/') {
        return html(
          res,
          '<p id="get">waiting</p><p id="post">waiting</p><script>' +
            'fetch("/hop").then(r => r.text()).then(t => { document.getElementById("get").textContent = "get " + t });' +
            'fetch("/keep", { method: "POST", body: "payload" }).then(r => r.text())' +
            '.then(t => { document.getElementById("post").textContent = "post " + t })</script>',
        )
      }
      if (req.url === '/hop') {
        res.statusCode = 302
        res.setHeader('location', '/final')
        return res.end()
      }
      if (req.url === '/final') return res.end('reached the end')
      if (req.url === '/keep') {
        res.statusCode = 307
        res.setHeader('location', '/echo')
        return res.end()
      }
      if (req.url === '/echo') {
        let body = ''
        req.on('data', (c) => { body += c })
        return req.on('end', () => res.end(req.method + ':' + body))
      }
      res.statusCode = 404
      res.end()
    })
    const rendered = await renderPage(`${base}/`, options())
    expect(rendered).toContain('get reached the end')
    expect(rendered).toContain('post POST:payload')
  })

  it('refuses a WebSocket without it reaching the server', async () => {
    let upgrades = 0
    const { base, server } = await serve((req, res) => {
      if (req.url === '/') {
        return html(
          res,
          '<p id="ws">waiting</p><script>' +
            'const ws = new WebSocket(location.origin.replace("http", "ws") + "/socket");' +
            'ws.onopen = () => { document.getElementById("ws").textContent = "ws open" };' +
            'ws.onclose = () => { if (document.getElementById("ws").textContent === "waiting") ' +
            'document.getElementById("ws").textContent = "ws refused" }</script>',
        )
      }
      res.statusCode = 404
      res.end()
    })
    server.on('upgrade', (_req, socket) => {
      upgrades++
      socket.destroy()
    })
    const rendered = await renderPage(`${base}/`, options())
    expect(rendered).toContain('ws refused')
    expect(upgrades).toBe(0)
  })

  it('never fetches images', async () => {
    const { base, seen } = await serve((req, res) => {
      if (req.url === '/') return html(res, '<img src="/big.png"><p>Text beside a picture.</p>')
      res.statusCode = 404
      res.end()
    })
    await renderPage(`${base}/`, options())
    expect(seen).not.toContain('/big.png')
  })

  it('stops when requests running at the same time pass the shared budget together', async () => {
    const chunk = 'x'.repeat(400 * 1024)
    const { base } = await serve((req, res) => {
      if (req.url === '/') {
        return html(
          res,
          '<p>parts</p><script>Promise.all(["/a.js", "/b.js", "/c.js"].map(u => fetch(u)))</script>',
        )
      }
      if (req.url && /^\/[abc]\.js$/.test(req.url)) {
        res.setHeader('content-type', 'text/plain')
        return res.end(chunk)
      }
      res.statusCode = 404
      res.end()
    })
    // Each part alone fits; the three together pass 1 MB.
    await expect(renderPage(`${base}/`, options({ maxBytes: 1024 * 1024 }))).rejects.toMatchObject({
      reason: 'too-large',
    })
  })

  it('at the deadline, closes the browser and cuts off requests still waiting', async () => {
    let browser: Browser | undefined
    const { base } = await serve((req, res) => {
      if (req.url === '/') return html(res, '<p>loading</p><script>fetch("/slow")</script>')
      if (req.url === '/slow') return // never answers
      res.statusCode = 404
      res.end()
    })
    const started = Date.now()
    await expect(
      renderPage(`${base}/`, options({ timeoutMs: 3_000, onBrowser: (b) => { browser = b } })),
    ).rejects.toBeInstanceOf(PageRenderError)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(browser?.isConnected()).toBe(false)
    // The page's waiting request was canceled, so its connection closes.
    await expect.poll(() => sockets.size, { timeout: 3_000 }).toBe(0)
  })

  it('keeps a cookie set on a redirect, so the page it leads to sees it', async () => {
    const { base } = await serve((req, res) => {
      if (req.url === '/') {
        res.statusCode = 302
        res.setHeader('set-cookie', 'session=abc; Path=/')
        res.setHeader('location', '/home')
        return res.end()
      }
      if (req.url === '/home') {
        const signedIn = (req.headers.cookie ?? '').includes('session=abc')
        return html(res, signedIn ? '<p>The redirect kept the session.</p>' : '<p>The session was lost.</p>')
      }
      res.statusCode = 404
      res.end()
    })
    const rendered = await renderPage(`${base}/`, options())
    expect(rendered).toContain('The redirect kept the session.')
  })

  it('gives pages no WebRTC, so nothing reaches the network around the guards', async () => {
    const stun = createSocket('udp4')
    let packets = 0
    stun.on('message', () => { packets++ })
    await new Promise<void>((resolve) => stun.bind(0, '127.0.0.1', () => resolve()))
    const stunPort = stun.address().port
    try {
      const { base } = await serve((req, res) => {
        if (req.url === '/') {
          return html(
            res,
            '<p id="rtc">waiting</p><script>' +
              'try { const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:' + stunPort + '" }] });' +
              'pc.createDataChannel("x"); pc.createOffer().then(o => pc.setLocalDescription(o));' +
              'document.getElementById("rtc").textContent = "webrtc started" }' +
              'catch (e) { document.getElementById("rtc").textContent = "webrtc unavailable" }</script>',
          )
        }
        res.statusCode = 404
        res.end()
      })
      const rendered = await renderPage(`${base}/`, options())
      expect(rendered).toContain('webrtc unavailable')
      expect(packets).toBe(0)
    } finally {
      stun.close()
    }
  })
})

describe('renderPage — a deadline that passes while the browser is starting', () => {
  it('waits for the slow start to settle and closes that browser before returning', async () => {
    const close = vi.fn(async () => {})
    let launchTimeout: number | undefined
    const slowLaunch = (opts: { timeout?: number }) => {
      launchTimeout = opts.timeout
      return new Promise<Browser>((resolve) => {
        setTimeout(() => resolve({ close, isConnected: () => false } as unknown as Browser), 600)
      })
    }
    await expect(
      renderPage('http://127.0.0.1:1/', {
        policy: POLICY,
        timeoutMs: 200,
        maxBytes: 1024,
        launchBrowser: slowLaunch as unknown as RenderPageOptions['launchBrowser'],
      }),
    ).rejects.toMatchObject({ reason: 'timeout' })
    // The launch was bounded by the same deadline, and the browser that
    // started late was closed before renderPage returned.
    expect(launchTimeout).toBe(200)
    expect(close).toHaveBeenCalledTimes(1)
  })
})
