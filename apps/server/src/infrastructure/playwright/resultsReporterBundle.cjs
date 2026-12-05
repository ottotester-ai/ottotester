/**
 * Builds the run folder's Playwright reporter (`results-reporter.cjs`) from
 * the `ResultsReporter` class, as one self-contained CommonJS file.
 *
 * The Playwright process a run starts can't load the server's TypeScript or
 * resolve its `@server/*` paths, so it gets the class bundled, every import
 * included, and the file needs nothing beyond Node. It never needs the
 * database driver: the reporter saves through the server, since that
 * process also runs test code a model wrote and is never given the
 * database. `mongoose` is still marked external, so a value import of it
 * that crept back in would show as a `require` in the bundle, which the
 * reporter tests refuse, instead of quietly bundling the driver.
 *
 * The one set of bundle options, used by both places that make the file:
 * `scripts/build.mjs` writes it into `dist/` for production, and
 * `reporterBundle.ts` beside this file builds it on first use when the
 * server runs from source. CommonJS so the server can `require` it while
 * it runs, and the ESM build script can import it. It sits in `src/`, not
 * `scripts/`, because the dev container mounts `src/` and not `scripts/`;
 * the production build stage copies both.
 */
const path = require('node:path')
const { buildSync } = require('esbuild')

/** The bundle's file name, in `dist/` and in each run folder. */
const RESULTS_REPORTER_FILE = 'results-reporter.cjs'

/** The reporter bundle's source text, built from `serverRoot`. */
function buildResultsReporterSource(serverRoot) {
  const result = buildSync({
    absWorkingDir: serverRoot,
    entryPoints: [path.join('src', 'infrastructure', 'playwright', 'resultsReporter.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    tsconfig: 'tsconfig.json',
    external: ['mongoose'],
    write: false,
    logLevel: 'warning',
  })
  return result.outputFiles[0].text
}

module.exports = { buildResultsReporterSource, RESULTS_REPORTER_FILE }
