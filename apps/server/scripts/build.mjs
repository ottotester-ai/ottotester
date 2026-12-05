// Bundle the server into a single ESM file the dev-environment image
// runs as `node dist/index.js`. Bundling collapses workspace deps
// (@ottotester/permissions, @ottotester/shared-types) into the output so
// Node never has to load .ts at runtime, and resolves npm subpath
// imports (e.g. @modelcontextprotocol/sdk/client/stdio.js) at bundle
// time so Node's strict-ESM resolver doesn't choke on the SDK's
// wildcard exports map.
//
// Local dev (tsx watch via docker-compose.dev.yml) does NOT use this
// path — it runs source directly. This script is for the dev-env
// image and any future ECR push.

import { build } from 'esbuild'
import { rm, mkdir, cp, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import reporterBundle from '../src/infrastructure/playwright/resultsReporterBundle.cjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const serverRoot = path.resolve(here, '..')
const distDir = path.join(serverRoot, 'dist')

await rm(distDir, { recursive: true, force: true })
await mkdir(distDir, { recursive: true })

// Mirror the vendored data directory into dist. The
// boot-time pricing seeder resolves the path from its own module
// URL — at runtime that URL is dist/index.js, so the seed file
// must live alongside the bundle. Without this copy, the seeder's
// readFile() fails and the warn-and-continue branch fires,
// silently degrading to "no rates" until the next deploy.
// `recursive: true` handles future additions to the data dir
// without needing to enumerate files here.
const dataSrc = path.join(serverRoot, 'data')
const dataDst = path.join(distDir, 'data')
try {
  await cp(dataSrc, dataDst, { recursive: true })
  console.log('copied data/ → dist/data/')
} catch (err) {
  // Missing data dir is a warning, not a hard failure — the seeder
  // already handles the missing-file case.
  console.warn(`data/ copy skipped: ${err instanceof Error ? err.message : String(err)}`)
}

// Mirror `src/assets/` into `dist/assets/`. The PDF renderer reads
// the wordmark from this directory at module init to embed as a
// base64 data URL in the PDF header template — Chromium's header /
// footer rendering context can't reliably load external resources,
// so the asset has to ship next to the bundle. Same anchor pattern
// as the `data/` mirror above (module URL → dist path at runtime).
const assetsSrc = path.join(serverRoot, 'src', 'assets')
const assetsDst = path.join(distDir, 'assets')
try {
  await cp(assetsSrc, assetsDst, { recursive: true })
  console.log('copied src/assets/ → dist/assets/')
} catch (err) {
  console.warn(`src/assets/ copy skipped: ${err instanceof Error ? err.message : String(err)}`)
}

/** Shared esbuild options. The server and the admin scripts differ only
 * in what they point at and where the output lands. */
const common = {
  absWorkingDir: serverRoot,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: 'external',
  logLevel: 'info',
  // Resolve `@server/*` aliases via tsconfig paths. esbuild
  // reads `compilerOptions.paths` from tsconfig when this option points
  // at the file; without this, alias-based imports fail bundling.
  tsconfig: 'tsconfig.json',
  // Playwright family stays external: native binaries + browser
  // executables resolved relative to node_modules at runtime.
  external: ['playwright', '@playwright/test', '@playwright/mcp'],
  // ESM bundler in Node mode needs shims for the CommonJS globals
  // (`require`, `__filename`, `__dirname`) that bundled dependencies
  // still reference. mongoose's driver calls `require()`; the
  // `typescript` package (pulled in transitively by the auditor's
  // anti-pattern stage) calls `__filename` from
  // `isFileSystemCaseSensitive`. Without these shims the bundle
  // loads fine until that import resolves and the process crashes
  // with `ReferenceError: __filename is not defined in ES module
  // scope` at runtime.
  banner: {
    js: [
      `import { createRequire as __cr } from 'node:module';`,
      `import { fileURLToPath as __ftu } from 'node:url';`,
      `import { dirname as __dn } from 'node:path';`,
      `const require = __cr(import.meta.url);`,
      `const __filename = __ftu(import.meta.url);`,
      `const __dirname = __dn(__filename);`,
    ].join('\n'),
  },
}

await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/index.js' })
console.log('bundled dist/index.js')

// The run folder's Playwright reporter, built from the `ResultsReporter`
// class. It goes beside dist/index.js, where `resultsReporterSource()` reads
// it, so the runtime image never needs the bundler.
await writeFile(path.join(distDir, reporterBundle.RESULTS_REPORTER_FILE), reporterBundle.buildResultsReporterSource(serverRoot))
console.log(`bundled dist/${reporterBundle.RESULTS_REPORTER_FILE}`)

/**
 * Admin scripts that have to run where the data is.
 *
 * The runtime image carries `dist/` and production dependencies only —
 * no TypeScript, no `tsx`. A one-off correction written as
 * `src/scripts/*.ts` can therefore be run from a developer's checkout
 * and nowhere else, which is the wrong way round: the corpus that needs
 * correcting lives in the deployed environments.
 *
 * Bundling them means the same command works everywhere:
 *   docker compose exec backend node dist/scripts/<name>.js <args>
 *
 * Add an entry when a script needs to run against a real deployment.
 * Scripts that only make sense against a local checkout do not belong
 * here — every entry is weight in the image.
 */
const ADMIN_SCRIPTS = ['cleanupHints', 'resetPasswordLink', 'version', 'seedWorkspace', 'checkTokenCounts']

for (const name of ADMIN_SCRIPTS) {
  await build({
    ...common,
    entryPoints: [`src/scripts/${name}.ts`],
    outfile: `dist/scripts/${name}.js`,
  })
  console.log(`bundled dist/scripts/${name}.js`)
}
