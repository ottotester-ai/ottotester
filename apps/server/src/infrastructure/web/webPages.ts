/**
 * Serve the built web pages from the server itself.
 *
 * Why this exists: a self-hosted install runs one app container, with no
 * separate web server in front of it, so the server has to hand out the
 * web pages as well as the API. The image sets `WEB_PAGES_DIR`. Local
 * development leaves it unset and serves the pages through Vite. Where a
 * web server in front already serves the pages, as in our own hosted
 * deploys, page requests never reach this, and if one did it would get
 * the same `index.html`.
 *
 * Lives in `infrastructure/web/` because it is a plain mechanical
 * primitive (static files plus a fallback), not something this product
 * decides.
 *
 * The fallback: the web pages route on the client, so an address like
 * `/runs/abc` has no file behind it. Any GET for a non-API address that
 * matches no file gets `index.html`, and the page's router takes it from
 * there. API addresses (`/api/...`) and the live-update socket (`/ws`)
 * never fall back, so a mistyped API call still gets the API's own 404
 * rather than a web page.
 *
 * The docs: the self-hosted image also carries its own copy of the docs
 * site, built for `/docs/`, in a `docs/` folder beside the pages. When that
 * folder is there, `/docs/` is the docs site's own: folder addresses serve
 * their `index.html`, and an address there that matches nothing gets the
 * docs' own "page not found", never the app. So the help works with no
 * internet, and describes the release the install runs.
 */
import { existsSync } from 'fs'
import * as path from 'path'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'

/** Addresses that belong to the server, never to the web pages: the API,
 * the live-update socket, and `/.well-known/`, where the sign-in service
 * publishes its discovery documents. Those are mounted at startup, after
 * this, so a page answer here would hide them. */
function isServerAddress(urlPath: string): boolean {
  return ['/api', '/ws', '/.well-known'].some((prefix) => urlPath === prefix || urlPath.startsWith(`${prefix}/`))
}

/** Where the image's copy of the docs is served: the folder of that name
 * in the web pages, at this address. */
const DOCS_PATH = '/docs'

/** Cache rules shared by the pages and the docs: a built file named by its
 * content (Vite's `assets/`, Astro's `_astro/`) never changes and is cached
 * for good; anything else is checked every time. */
function cacheHeaders(hashedDir: string) {
  return (res: Response, filePath: string) => {
    res.setHeader('Cache-Control', filePath.startsWith(hashedDir + path.sep) ? 'public, max-age=31536000, immutable' : 'no-cache')
  }
}

/**
 * Serve the docs copy at `/docs/`. `express.static` with folder index pages
 * also redirects a folder address without its trailing slash, `/docs`
 * included, to the one with it, which is how the docs site's own links are
 * written. Anything left over is the docs' "page not found".
 */
function serveDocs(app: Express, docsRoot: string): void {
  const files = express.static(docsRoot, { index: 'index.html', redirect: true, setHeaders: cacheHeaders(path.join(docsRoot, '_astro')) })
  const notFound = path.join(docsRoot, '404.html')
  app.use(DOCS_PATH, files, (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    res.status(404).setHeader('Cache-Control', 'no-cache')
    if (existsSync(notFound)) res.sendFile(notFound)
    else res.type('text/plain').send('Not found')
  })
}

/**
 * Mount the web pages on `app` when `dir` holds a built `index.html`.
 * Returns whether they were mounted, so boot can log it. Must be mounted
 * after the API routes that exist at that point; API routes added later
 * still work, because the fallback never answers an API address.
 */
export function serveWebPages(app: Express, dir: string | undefined): boolean {
  if (!dir || dir.trim().length === 0) return false
  const root = path.resolve(dir)
  const indexFile = path.join(root, 'index.html')
  if (!existsSync(indexFile)) {
    console.warn(`WEB_PAGES_DIR is set to ${root}, but it has no index.html. Not serving web pages.`)
    return false
  }

  // Before the pages, so nothing under /docs/ ever falls back to the app.
  const docsRoot = path.join(root, 'docs')
  if (existsSync(path.join(docsRoot, 'index.html'))) serveDocs(app, docsRoot)

  // Vite names built files by their content, so a file under assets/
  // never changes and can be cached for good. index.html is the one file
  // that must always be fresh, because it names the current assets.
  const files = express.static(root, { index: false, setHeaders: cacheHeaders(path.join(root, 'assets')) })

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isServerAddress(req.path)) return next()
    files(req, res, next)
  })

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    if (isServerAddress(req.path)) return next()
    res.setHeader('Cache-Control', 'no-cache')
    res.sendFile(indexFile)
  })

  return true
}
