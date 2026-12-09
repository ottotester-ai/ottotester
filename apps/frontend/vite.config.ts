import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { readFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { execSync } from 'node:child_process'
import { Agent } from 'node:http'
import { sentryVitePlugin } from '@sentry/vite-plugin'
// The change-list generator. Shared with the
// dev-stack wrapper and the server route's bundled equivalent — one
// parse/group/cap implementation, so every surface derives an identical
// change list from the same commit history.
import { computeChangeList } from '../../scripts/build-metadata.mjs'

// Read the frontend package.json version once at config load. Used as
// the LAST-resort fallback for the build version — only reached when
// VITE_BUILD_VERSION is unset AND git is unavailable.
const pkg = JSON.parse(
  readFileSync(path.resolve(__dirname, './package.json'), 'utf8'),
) as { version?: string }

// Build version — `git describe --tags --dirty`:
// `v0.4.0` on a release-tagged commit, `v0.4.0-7-g<sha>` seven commits
// past it, `-dirty` when the working tree has uncommitted edits. In CI
// the deploy workflow injects VITE_BUILD_VERSION (computed once for the
// whole build); for a local `pnpm dev` / `pnpm build` it's unset, so
// compute it on the spot from the working tree. Only if git is
// unavailable (a source tarball with no .git) fall through to the
// package.json version. Mirrors resolveBuildNumber below.
function resolveBuildVersion(): string {
  const fromEnv = process.env.VITE_BUILD_VERSION?.trim()
  if (fromEnv) return fromEnv
  try {
    const out = execSync('git describe --tags --dirty', {
      cwd: __dirname,
      encoding: 'utf8',
    }).trim()
    if (out) return out
  } catch {
    // git unavailable — fall through
  }
  return pkg.version || 'dev'
}

// Build number — the total commit count. In CI the
// deploy workflow injects VITE_BUILD_NUMBER (computed from the
// full-history checkout). For a local `pnpm dev` / `pnpm build` it's
// unset, so compute it on the spot from the working tree's git
// history; if git is unavailable (e.g. a source tarball with no .git)
// fall back to '0'. Whatever it resolves to, localhost and the
// pipeline derive the same monotonic value from the same commit.
function resolveBuildNumber(): string {
  // Accept a non-negative integer only — the value is a git commit
  // count. A malformed VITE_BUILD_NUMBER (whitespace, non-digits,
  // negative) or unexpected git output falls back to '0' rather than
  // baking a bad value into the bundle.
  const fromEnv = process.env.VITE_BUILD_NUMBER?.trim()
  if (fromEnv && /^\d+$/.test(fromEnv)) return fromEnv
  try {
    const out = execSync('git rev-list --count HEAD', {
      cwd: __dirname,
      encoding: 'utf8',
    }).trim()
    if (/^\d+$/.test(out)) return out
  } catch {
    // git unavailable — fall through
  }
  return '0'
}

// Build change list — the auto-generated release notes. In CI the deploy workflow injects VITE_BUILD_CHANGES (the
// JSON-stringified change list, computed once for the whole build); for
// a local `pnpm dev` / `pnpm build` it's unset, so compute it on the
// spot from the working tree's git history via the shared
// computeChangeList(). On a `.git`-less tree computeChangeList() yields
// an empty list, which the Version panel simply renders as nothing.
// Returns the JSON string the `define` block bakes in as a literal —
// the frontend JSON.parses __BUILD_CHANGES__ at module load. Mirrors
// resolveBuildVersion / resolveBuildNumber above.
function resolveBuildChanges(): string {
  const fromEnv = process.env.VITE_BUILD_CHANGES?.trim()
  if (fromEnv) return fromEnv
  try {
    return JSON.stringify(computeChangeList())
  } catch {
    // git unavailable or compute failed — empty change list.
    return JSON.stringify({
      since: '',
      groups: { new: [], fixed: [], other: [] },
      overflow: 0,
    })
  }
}

// Resolve the release identifier used by BOTH the source-map upload
// plugin AND the runtime SDK (via VITE_SENTRY_RELEASE → import.meta.env)
// so events and uploaded maps share the same `release` value. A
// mismatch would cause browser stack traces to fall back to minified
// lines because Sentry wouldn't find a release-matched source-map
// bundle. Order of precedence: `VITE_SENTRY_RELEASE` (operator-set
// explicit override) → `SENTRY_RELEASE` (build-time env, also used
// by the backend SDK) → `VITE_BUILD_VERSION` (the `git describe`
// result the existing build pipeline already injects).
const SENTRY_RELEASE =
  process.env.VITE_SENTRY_RELEASE ||
  process.env.SENTRY_RELEASE ||
  process.env.VITE_BUILD_VERSION ||
  ''

// Bake the resolved release back into VITE_SENTRY_RELEASE so the
// runtime SDK (which reads `import.meta.env.VITE_SENTRY_RELEASE`)
// agrees with the value the source-map upload plugin used. Without
// this, an operator who set only `SENTRY_RELEASE` (the conventional
// CI build-env name shared with the backend) would see uploaded maps
// keyed on `SENTRY_RELEASE` but runtime events keyed on `undefined`,
// breaking symbolication. Setting on process.env is sufficient
// because Vite reads `VITE_*` from there at build time.
if (SENTRY_RELEASE) {
  process.env.VITE_SENTRY_RELEASE = SENTRY_RELEASE
}

// Source-map upload to Sentry. Gated on `SENTRY_AUTH_TOKEN`
// being set, so a build without it skips the upload step entirely. The
// plugin needs the org/project/URL to know where to push the maps; URL
// defaults to Sentry SaaS. Failing the upload is non-fatal — the build
// still ships, the only loss is browser stack traces pointing at
// minified line numbers instead of TypeScript source.
//
// Source maps exist only for this upload. They hold the full text of
// every source file, and the build output is served to anyone who visits
// a hosted server or pulls the public image, so they are never left in
// it: no token, no maps; with a token, `removeSourceMaps` deletes them
// once the upload has run, whether or not it worked.
const uploadSourceMaps = !!process.env.SENTRY_AUTH_TOKEN

/** Deletes every `.map` file from the build output when the build ends.
 * Runs in `closeBundle`, which comes after every plugin's `writeBundle`,
 * so the Sentry upload above has finished (or failed) by then. */
function removeSourceMaps(): Plugin {
  let outDir = ''
  return {
    name: 'ottotester:remove-source-maps',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      // A build that failed before writing has no output folder; say
      // nothing and let its own error stand. Any other read error is
      // raised, since it could leave maps behind.
      const entries = await readdir(outDir, { recursive: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [] as string[]
        throw err
      })
      const maps = entries.filter((f) => f.endsWith('.map'))
      await Promise.all(maps.map((f) => rm(path.join(outDir, f), { force: true })))
    },
  }
}

const sentryPlugins = uploadSourceMaps
  ? [
      sentryVitePlugin({
        org: process.env.SENTRY_ORG || 'ottotester',
        project: process.env.SENTRY_PROJECT || 'frontend',
        url: process.env.SENTRY_URL,
        authToken: process.env.SENTRY_AUTH_TOKEN,
        release: {
          name: SENTRY_RELEASE,
        },
        sourcemaps: {
          // Vite writes the maps to `dist/` when `build.sourcemap` is
          // on (below, only while this upload runs). The plugin picks
          // them up and uploads with the matching release.
          assets: ['./dist/**'],
        },
        // Don't fail the build if the upload errors — the bundle is
        // still valid, we just lose source-mapped stack traces.
        errorHandler: (err) => {
          // eslint-disable-next-line no-console
          console.warn('[sentry-vite-plugin] source-map upload failed:', err.message)
        },
      }),
    ]
  : []

/**
 * The dev server's proxy to the backend at `host` (such as
 * `localhost:3002`), so the SPA can use same-origin relative URLs.
 *
 * Each HTTP route gets one keep-alive agent. Without an agent, Vite's
 * proxy asks the backend to close the connection after each answer
 * (`connection: close`). On Node 26, an answer over about 128 KB sent
 * that way stops partway and never finishes: the proxy's socket stops
 * reading at 128,000 bytes once the browser's side has pushed back
 * once. A plain Node proxy does the same, so the cause is Node, not
 * Vite. A kept-alive connection doesn't stall.
 */
export function devProxy(host: string) {
  const agent = new Agent({ keepAlive: true })
  const http = { target: `http://${host}`, changeOrigin: true, agent }
  return {
    '/api': http,
    '/ws': {
      target: `ws://${host}`,
      ws: true,
      changeOrigin: true,
    },
    // The coding-agent endpoint, so an agent set up with the app's own
    // address reaches it here as it does on a self-hosted install.
    '/mcp': http,
    // Where a coding agent learns how to sign in: the protected-resource
    // and sign-in provider documents, served by the backend.
    '/.well-known': http,
  }
}

export default defineConfig({
  plugins: [react(), ...sentryPlugins, removeSourceMaps()],
  // Read `.env` files from the repo root, not from this app's
  // directory. The root `.env` is the single source of truth for
  // every workspace — backend env vars, frontend `VITE_*` vars, and
  // operator toggles all live there, and `.env.example` documents
  // every knob in one place. Vite's default behavior is to read
  // `.env*` from the directory that hosts `vite.config.ts`, which
  // historically silently split operator config across the root
  // `.env` (read by the backend via docker-compose `env_file`) and a
  // per-app `.env.local` (read by Vite by default) — every operator
  // setting up Sentry / a feature flag / any other `VITE_*` knob had
  // to know about the split or the values disappeared into a no-op.
  //
  // The follow-up to that footgun (this line) makes the root `.env`
  // authoritative for Vite too. Do NOT create `.env*` files inside
  // this directory — they will be ignored. Put new vars in the root
  // `.env.example` so every contributor sees them.
  envDir: path.resolve(__dirname, '../..'),
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  // Build-time metadata baked into the bundle so the Settings page can
  // render version / SHA / built-at without a network call. Defaults
  // mirror the server's: missing SHA reads as 'local', missing
  // timestamp falls back to build time on disk.
  //
  // `deployedAt` is intentionally NOT baked here. The frontend bundle
  // is rebuilt every deploy today, so a baked value would be ~accurate,
  // but conceptually deploy time belongs to the *environment*, not the
  // bundle. VersionInfo fetches deployedAt from /api/build-info, which
  // sources it from the box's .env.deploy (written at SSM rollout).
  define: {
    __BUILD_VERSION__: JSON.stringify(resolveBuildVersion()),
    __BUILD_COMMIT__: JSON.stringify(process.env.VITE_BUILD_GIT_SHA || 'local'),
    __BUILD_TIMESTAMP__: JSON.stringify(
      process.env.VITE_BUILD_TIMESTAMP || new Date().toISOString(),
    ),
    __BUILD_NUMBER__: JSON.stringify(resolveBuildNumber()),
    // The change list arrives as a JSON *string* — resolveBuildChanges
    // returns the stringified payload, and JSON.stringify wraps it once
    // more so the bundled constant is a string literal the component
    // JSON.parses. (Baking the parsed object directly would make
    // __BUILD_CHANGES__ an object literal, diverging from how the
    // server route hands the same data through process.env.)
    __BUILD_CHANGES__: JSON.stringify(resolveBuildChanges()),
  },
  build: {
    // Source maps only while the Sentry upload runs, so its stack-frame
    // symbolicator can resolve minified frames back to TypeScript.
    // `hidden` writes separate `.map` files without the
    // `sourceMappingURL` comment, since `removeSourceMaps` deletes the
    // files afterwards; Sentry matches them by the debug IDs its plugin
    // injects. Without the upload there are no maps at all.
    sourcemap: uploadSourceMaps ? 'hidden' : false,
  },
  server: {
    port: 8090,
    strictPort: true,
    // Bind to 0.0.0.0 so other hosts on the local subnet can reach
    // the dev server (e.g. `http://<dev-machine-ip>:8090` from a
    // phone or another laptop). Default would be localhost-only.
    host: true,
    // Vite 5.1+ adds a host-header check on top of the bind address
    // (defense against DNS rebinding attacks). With `host: true` we
    // still need to whitelist incoming hostnames; `true` allows any
    // — fine for a trusted private LAN. Tighten to an explicit list
    // (`['mydevbox.local', '192.168.1.42']`) if the dev machine is
    // ever on an untrusted network.
    allowedHosts: true,
    // Proxy /api and /ws to the backend so the SPA can use same-origin
    // relative URLs in every environment (laptop dev via this proxy,
    // dev environment via Caddy on the host). Avoids the cross-origin
    // cookie dance and keeps the bundle free of env-specific URLs.
    // Backend port 3002 is what docker-compose.dev.yml host-maps to.
    // Proxy targets stay on `localhost` — Vite runs on the dev
    // machine, so the proxy reaches the backend on the same loopback
    // regardless of which IP the LAN client connects to.
    proxy: devProxy('localhost:3002'),
  },
})
