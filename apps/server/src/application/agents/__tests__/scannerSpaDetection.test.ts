/**
 * The scanner can see a client-rendered SPA.
 *
 * **What was wrong.** A Vite-built React portal scanned as
 * `framework: ""`, `renderingType: "server-rendered"` and
 * `scanLimited: false` — three outputs, one cause. The page serves a
 * 719-byte shell: a mount point and one module script. Everything else is
 * inside the bundle.
 *
 * The framework was blank because rules that read the page match response
 * headers, inline markers like `data-reactroot`, and recognizable script
 * URLs such as a CDN's `react.production.min.js`. A content-hashed chunk
 * is none of those, so the start of the bundle is read for names the
 * minifier cannot rename.
 *
 * `renderingType` was backwards because every pattern it tested for was a
 * SERVER-rendering fingerprint, so a page with none fell through to
 * `server-rendered`. And `scanLimited` missed because `isLoginWalled`
 * needs two auth fields — it detects a login wall, which is one reason a
 * page can be thin, not an empty shell, which is the other.
 *
 * `scanLimited` is the one that changes behavior: the orchestrator skips
 * its context inference when a scan is limited, so the planner explores
 * the app itself rather than trusting a reading of 719 bytes.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  detectTechnologiesInBundle,
  mergeDetections,
} from '@server/infrastructure/frameworkDetection/index.js'
// Imported once, statically. A dynamic import per test with
// `vi.resetModules()` re-runs the scanner's module graph, which
// re-registers the Mongoose models it pulls in transitively and fails with
// "Cannot overwrite `Prompt` model once compiled".
import {
  isClientRenderedShellForTests as looksLikeShell,
  readBundleHeadForTests,
} from '@server/application/agents/scanner.js'

/** The shape that started this: a mount point and one module script. */
const SHELL = `<!doctype html><html><head><title>FOIA</title></head>
<body><div id="root"></div>
<script type="module" crossorigin src="/assets/index-YWThFnou.js"></script>
</body></html>`

describe('detectTechnologiesInBundle', () => {
  it('finds React by the hook name a minifier cannot rename', () => {
    // `__REACT_DEVTOOLS_GLOBAL_HOOK__` is a global property a browser
    // extension looks up by name, so React must emit it verbatim.
    const found = detectTechnologiesInBundle('var a=1;window.__REACT_DEVTOOLS_GLOBAL_HOOK__;')

    expect(found.map(t => t.displayName)).toEqual(['React'])
  })

  it('does not match on a renameable identifier', () => {
    // `useState` matched the real bundle too, and is deliberately not a
    // signature: it is a local identifier that survives by luck.
    expect(detectTechnologiesInBundle('function useState(){}')).toEqual([])
  })

  it('reports nothing for a bundle with no interop symbol', () => {
    // Blank stays possible. The goal is to stop being blind to a class of
    // builds, not to guarantee a non-empty answer.
    expect(detectTechnologiesInBundle('console.log("hello")')).toEqual([])
  })
})

describe('mergeDetections', () => {
  it('keeps the ruleset answer when both find the same tech', () => {
    // The ruleset carries a version where it has one; a bundle signature
    // never does, so losing it would be a downgrade.
    const merged = mergeDetections(
      [{ slug: 'react', displayName: 'React', version: '18.2.0', confidence: 100, categories: [] }],
      [{ slug: 'react', displayName: 'React', confidence: 100, categories: [] }],
    )

    expect(merged).toHaveLength(1)
    expect(merged[0]!.version).toBe('18.2.0')
  })

  it('keeps both when they find different things', () => {
    const merged = mergeDetections(
      [{ slug: 'vite', displayName: 'Vite', confidence: 100, categories: [] }],
      [{ slug: 'react', displayName: 'React', confidence: 100, categories: [] }],
    )

    expect(merged.map(t => t.slug).sort()).toEqual(['react', 'vite'])
  })
})

/**
 * The shell predicate, through the module's own exports.
 *
 * Driving the REAL predicate, exported for the purpose. Each case is a
 * shape it deliberately declines, because "an empty page with a script"
 * would fire on pages nobody has reasoned about — and a passing scan can
 * never demonstrate a decline. A mirrored copy here would test the copy.
 */
describe('the shell predicate', () => {
  it('accepts the shape that started this', () => {
    expect(looksLikeShell(SHELL)).toBe(true)
  })

  it('declines a page with real content', () => {
    const ssr = `<html><body>${'Real content about FOIA requests. '.repeat(80)}
      <script type="module" src="/a.js"></script></body></html>`

    expect(looksLikeShell(ssr)).toBe(false)
  })

  it('declines two module scripts', () => {
    // Not a shape this has been reasoned about, so it declines rather than
    // guesses which one is the entry.
    const two = SHELL.replace('</body>', '<script type="module" src="/b.js"></script></body>')

    expect(looksLikeShell(two)).toBe(false)
  })

  it('declines an inline module script', () => {
    // No `src`, so there is no bundle to go and read.
    const inline = `<html><body><div id="root"></div>
      <script type="module">import('./x.js')</script></body></html>`

    expect(looksLikeShell(inline)).toBe(false)
  })

  it('ignores modulepreload links, which are hints rather than the entry', () => {
    const withPreload = SHELL.replace(
      '<div id="root"></div>',
      '<link rel="modulepreload" href="/assets/vendor.js"><div id="root"></div>',
    )

    expect(looksLikeShell(withPreload)).toBe(true)
  })
})

/**
 * The read cap, proven against a body larger than it.
 *
 * The criterion is about bytes off the wire, not about a substring. A
 * read that downloads the whole chunk and then slices would satisfy
 * "256KB scanned" while missing the point — the cap
 * exists so a large bundle does not cost a large download on every scan
 * (caught in Codex review).
 */
describe('the bundle read cap', () => {
  // A real loopback server and the scan's real guarded download. The
  // scan's address rule allows this machine, so no test exemption is
  // needed, and what is measured is bytes off a real socket.
  const servers: Server[] = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  })

  function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
    return new Promise((resolve) => {
      const server = createServer(handler)
      servers.push(server)
      server.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/bundle.js`)
      })
    })
  }

  const CAP = 256 * 1024

  it('stops pulling once the cap is reached, and closes the connection', async () => {
    let closed = false
    const url = await serve((req, res) => {
      req.socket.on('close', () => {
        closed = true
      })
      // Endless: if the read does not stop itself, this test times out
      // rather than passing slowly.
      const chunk = Buffer.alloc(64 * 1024, 0x61)
      const pump = () => {
        if (res.destroyed || res.writableEnded) return
        if (res.write(chunk)) setImmediate(pump)
        else res.once('drain', pump)
      }
      pump()
    })

    const text = await readBundleHeadForTests(url)

    expect(text).toHaveLength(CAP)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(closed, 'the read must close the connection, not just stop keeping bytes').toBe(true)
  })

  it('returns null when the bundle cannot be read, leaving the scan intact', async () => {
    // A port nothing listens on.
    const url = await serve(() => {})
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()))

    expect(await readBundleHeadForTests(url)).toBeNull()
  })

  it('returns null for a bundle on a cloud metadata address, without connecting', async () => {
    expect(await readBundleHeadForTests('http://169.254.169.254/assets/index.js')).toBeNull()
  })

  it('trims a single chunk larger than the cap instead of taking it whole', async () => {
    // Keeping the chunk and then checking the total would let a 1MB
    // first chunk through entire (caught in Codex review).
    const url = await serve((_req, res) => {
      res.end(Buffer.alloc(1024 * 1024, 0x61))
    })

    expect(await readBundleHeadForTests(url)).toHaveLength(CAP)
  })

  it('does not drop a character split across the cap boundary', async () => {
    // The cap trims at an exact byte count, which can land mid-character.
    // The stray byte must come back as one replacement character, not
    // vanish along with whatever straddled the boundary.
    const head = Buffer.from('a'.repeat(CAP - 1))
    const url = await serve((_req, res) => {
      res.end(Buffer.concat([head, Buffer.from('é')]))
    })

    // CAP-1 filler plus one character for the half-decoded byte.
    expect(await readBundleHeadForTests(url)).toHaveLength(CAP)
  })

  it('asks for only the bytes it will read', async () => {
    // A server that honors Range never sends the rest, which is the
    // difference between a cap and a download followed by a slice.
    let range: string | undefined
    const url = await serve((req, res) => {
      range = req.headers.range
      res.end('ok')
    })

    await readBundleHeadForTests(url)

    expect(range).toBe(`bytes=0-${CAP - 1}`)
  })

  it('gives up on a bundle that never responds', async () => {
    // The page download's timer is cleared in its own `finally`, so
    // reusing that signal here would mean no timeout at all and a hanging
    // bundle server would hang the scan.
    //
    // Timers fire at once rather than after the real five seconds: what
    // is under test is that a deadline exists and stops the read, not how
    // long it is (caught in Copilot review).
    const url = await serve(() => {
      // Never answers.
    })
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof globalThis.setTimeout
    try {
      await expect(readBundleHeadForTests(url)).resolves.toBeNull()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  })
})
