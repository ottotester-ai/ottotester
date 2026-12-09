// @vitest-environment node
/**
 * The dev server's proxy passes a large answer from the backend whole.
 *
 * On Node 26, an answer over about 128 KB stopped at 127,869 bytes and
 * never finished when the proxy asked the backend to close the
 * connection after it. The Tests page's test list is one such answer.
 * This starts a real Vite dev server with the app's own proxy settings,
 * in front of a stand-in backend that answers with 300 KB.
 */
import http, { Agent } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type ViteDevServer } from 'vite'
import config, { devProxy } from './vite.config'

const SIZE = 300_000

let backend: http.Server
let vite: ViteDevServer
let viteUrl: string

beforeAll(async () => {
  backend = http.createServer((_req, res) => {
    const body = Buffer.alloc(SIZE, 'a')
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length })
    res.end(body)
  })
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const { port } = backend.address() as AddressInfo

  vite = await createServer({
    configFile: false,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1', proxy: devProxy(`127.0.0.1:${port}`), watch: null },
  })
  await vite.listen()
  viteUrl = vite.resolvedUrls!.local[0]
})

afterAll(async () => {
  await vite?.close()
  await new Promise((resolve) => backend?.close(resolve))
})

/** The body's length through the proxy, read slowly so the proxy has to
 * wait for the reader, as it does for a browser. */
async function readSlowly(path: string): Promise<number> {
  const res = await fetch(new URL(path, viteUrl), { signal: AbortSignal.timeout(5000) })
  const reader = res.body!.getReader()
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return length
    length += value.length
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('the dev server proxy', () => {
  it('passes a 300 KB answer from the backend whole', async () => {
    expect(await readSlowly('/api/large')).toBe(SIZE)
  })

  it('passes it again on the next request', async () => {
    expect(await readSlowly('/mcp/large')).toBe(SIZE)
  })
})

describe("the app's own dev server settings", () => {
  it('send /api, /mcp and /.well-known through one keep-alive agent', () => {
    const proxy = config.server?.proxy as Record<string, { agent?: unknown }>
    const agent = proxy['/api'].agent
    expect(agent).toBeInstanceOf(Agent)
    expect((agent as Agent & { keepAlive: boolean }).keepAlive).toBe(true)
    expect(proxy['/mcp'].agent).toBe(agent)
    expect(proxy['/.well-known'].agent).toBe(agent)
  })
})
