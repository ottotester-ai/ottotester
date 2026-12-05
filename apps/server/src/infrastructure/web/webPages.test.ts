/**
 * The web pages are served only when their folder is set and built, and
 * the page fallback never swallows an API address.
 */
import { promises as fsp } from 'fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'os'
import * as path from 'path'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { serveWebPages } from './webPages.js'

let dir: string
let server: Server | null = null

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'otto-webpages-'))
  await fsp.mkdir(path.join(dir, 'assets'))
  await fsp.writeFile(path.join(dir, 'index.html'), '<html>app</html>')
  await fsp.writeFile(path.join(dir, 'assets', 'main-abc123.js'), 'console.log(1)')
  await fsp.writeFile(path.join(dir, 'favicon.svg'), '<svg/>')
})

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()))
  server = null
  await fsp.rm(dir, { recursive: true, force: true })
})

/** An app with one API route, the web pages, then the API's own 404. */
async function start(pagesDir: string | undefined): Promise<{ base: string; mounted: boolean }> {
  const app = express()
  app.get('/api/health', (_req, res) => { res.json({ ok: true }) })
  const mounted = serveWebPages(app, pagesDir)
  // Routes registered after the pages, like the auth and sign-in
  // discovery routes mounted at startup.
  app.get('/api/late', (_req, res) => { res.json({ late: true }) })
  app.get('/.well-known/oauth-authorization-server/api/auth', (_req, res) => { res.json({ issuer: 'test' }) })
  app.use('/api', (_req, res) => { res.status(404).json({ error: 'Not found' }) })
  server = createServer(app)
  await new Promise<void>((r) => server!.listen(0, r))
  return { base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, mounted }
}

describe('serveWebPages', () => {
  it('serves nothing when the folder is not set', async () => {
    const { base, mounted } = await start(undefined)
    expect(mounted).toBe(false)
    expect((await fetch(`${base}/`)).status).toBe(404)
  })

  it('serves nothing when the folder has no index.html', async () => {
    await fsp.rm(path.join(dir, 'index.html'))
    const { base, mounted } = await start(dir)
    expect(mounted).toBe(false)
    expect((await fetch(`${base}/`)).status).toBe(404)
  })

  it('serves files, and index.html for page addresses', async () => {
    const { base, mounted } = await start(dir)
    expect(mounted).toBe(true)

    const asset = await fetch(`${base}/assets/main-abc123.js`)
    expect(asset.status).toBe(200)
    expect(await asset.text()).toBe('console.log(1)')
    expect(asset.headers.get('cache-control')).toContain('immutable')

    for (const page of ['/', '/runs/abc', '/workspaces/w1/tests']) {
      const res = await fetch(`${base}${page}`)
      expect(res.status, page).toBe(200)
      expect(await res.text(), page).toBe('<html>app</html>')
      expect(res.headers.get('cache-control'), page).toBe('no-cache')
    }
  })

  it('never answers an API or discovery address with a page', async () => {
    const { base } = await start(dir)

    expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true })
    expect(await (await fetch(`${base}/api/late`)).json()).toEqual({ late: true })

    expect(await (await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`)).json()).toEqual({ issuer: 'test' })

    // A discovery address the server does not serve, such as the root
    // documents, stays a 404 rather than becoming the web app's page.
    for (const gone of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
      const res = await fetch(`${base}${gone}`)
      expect(res.status, gone).toBe(404)
      expect(await res.text(), gone).not.toBe('<html>app</html>')
    }

    const missing = await fetch(`${base}/api/no-such-thing`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'Not found' })
  })

  describe('with the docs copy the self-hosted image carries', () => {
    beforeEach(async () => {
      await fsp.mkdir(path.join(dir, 'docs', 'quickstart'), { recursive: true })
      await fsp.mkdir(path.join(dir, 'docs', 'help'), { recursive: true })
      await fsp.mkdir(path.join(dir, 'docs', '_astro'), { recursive: true })
      await fsp.writeFile(path.join(dir, 'docs', 'index.html'), '<html>docs home</html>')
      await fsp.writeFile(path.join(dir, 'docs', 'quickstart', 'index.html'), '<html>quickstart</html>')
      await fsp.writeFile(path.join(dir, 'docs', '404.html'), '<html>docs page not found</html>')
      await fsp.writeFile(path.join(dir, 'docs', 'help', 'variants.json'), '{"slug":"variants"}')
      await fsp.writeFile(path.join(dir, 'docs', '_astro', 'page-abc123.js'), 'console.log(2)')
    })

    it('serves its pages at /docs/, folder addresses included, and redirects /docs to /docs/', async () => {
      const { base } = await start(dir)
      const home = await fetch(`${base}/docs/`)
      expect(home.status).toBe(200)
      expect(await home.text()).toBe('<html>docs home</html>')
      expect(await (await fetch(`${base}/docs/quickstart/`)).text()).toBe('<html>quickstart</html>')

      for (const [from, to] of [['/docs', '/docs/'], ['/docs/quickstart', '/docs/quickstart/']]) {
        const res = await fetch(`${base}${from}`, { redirect: 'manual' })
        expect(res.status, from).toBe(301)
        expect(res.headers.get('location'), from).toBe(to)
      }

      const topic = await fetch(`${base}/docs/help/variants.json`)
      expect(await topic.json()).toEqual({ slug: 'variants' })
      expect((await fetch(`${base}/docs/_astro/page-abc123.js`)).headers.get('cache-control')).toContain('immutable')
    })

    it("answers an unknown docs address with the docs' page not found, never the app", async () => {
      const { base } = await start(dir)
      for (const gone of ['/docs/no-such-page/', '/docs/no-such-page', '/docs/help/nope.json']) {
        const res = await fetch(`${base}${gone}`)
        expect(res.status, gone).toBe(404)
        expect(await res.text(), gone).toBe('<html>docs page not found</html>')
      }
    })

    it('leaves the app pages, the API and addresses that only start with docs alone', async () => {
      const { base } = await start(dir)
      expect(await (await fetch(`${base}/runs/abc`)).text()).toBe('<html>app</html>')
      expect(await (await fetch(`${base}/docsearch`)).text()).toBe('<html>app</html>')
      expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true })
      expect((await fetch(`${base}/api/no-such-thing`)).status).toBe(404)
    })
  })

  it('without a docs copy, /docs/ is an app page as before', async () => {
    const { base } = await start(dir)
    expect(await (await fetch(`${base}/docs/quickstart/`)).text()).toBe('<html>app</html>')
  })
})
