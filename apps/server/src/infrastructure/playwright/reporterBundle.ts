/**
 * The run folder's Playwright reporter, as the text written to
 * `results-reporter.cjs`.
 *
 * It is the `ResultsReporter` class bundled into one CommonJS file
 * (`resultsReporterBundle.cjs` beside this file holds the bundle options), so the
 * reporter a run loads is the code the tests check. It replaced a
 * hand-kept copy of the class written as a string, which drifted from it.
 *
 * Production runs `dist/index.js`, and the build writes the bundle beside
 * it, the same way it ships `dist/data/` and `dist/assets/`. The runtime
 * image has production packages only, so the bundler is never loaded
 * there. When the server runs from source (dev, tests), the bundle is
 * always built here, in memory, on first use and kept for the life of the
 * process. It never reads a built file beside the source, so one left by
 * a hand-run build can't stand in for the code as it is now. `tsx watch`
 * restarts the process when the reporter's source changes, so the next
 * run gets a fresh bundle.
 *
 * Its own module, not part of `resultsReporter.ts`, so the bundle built
 * from that file never holds the code that builds it.
 */
import * as fs from 'fs'
import * as path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

/** The bundle's file name, in `dist/` and in each run folder. Matches
 * `RESULTS_REPORTER_FILE` in the bundle script. */
export const RESULTS_REPORTER_FILE = 'results-reporter.cjs'

let cached: string | undefined

/** The reporter bundle's source text. Throws when the server runs from a
 * build that left the bundle out, rather than starting a run whose
 * results would never be saved. */
export function resultsReporterSource(): string {
  if (cached !== undefined) return cached
  const here = path.dirname(fileURLToPath(import.meta.url))
  // Running from source: the bundle options sit beside this file, in
  // src/infrastructure/playwright/. The build never copies them to dist/.
  const script = path.join(here, 'resultsReporterBundle.cjs')
  if (fs.existsSync(script)) {
    const serverRoot = path.resolve(here, '..', '..', '..')
    const { buildResultsReporterSource } = createRequire(import.meta.url)(script) as {
      buildResultsReporterSource(root: string): string
    }
    cached = buildResultsReporterSource(serverRoot)
    return cached
  }
  // Built: this module is part of dist/index.js, with the bundle beside it.
  const built = path.join(here, RESULTS_REPORTER_FILE)
  if (!fs.existsSync(built)) {
    throw new Error(`The run reporter is missing: no ${RESULTS_REPORTER_FILE} beside ${here}. Rebuild the server.`)
  }
  cached = fs.readFileSync(built, 'utf-8')
  return cached
}
