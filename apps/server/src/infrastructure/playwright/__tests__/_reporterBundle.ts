/**
 * The run reporter bundle, loaded for a test as a run loads it.
 * A typed door to the loader in `_reporterBundle.cjs`, which a
 * Playwright-loaded harness requires directly (`REPORTER_BUNDLE_LOADER`).
 */
import * as path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import type { ResultsReporter } from '../resultsReporter.js'
import { resultsReporterSource } from '../reporterBundle.js'

/** The loader's file, for a harness that runs outside vitest. */
export const REPORTER_BUNDLE_LOADER = path.join(path.dirname(fileURLToPath(import.meta.url)), '_reporterBundle.cjs')

const { loadReporterBundle: load } = createRequire(import.meta.url)(REPORTER_BUNDLE_LOADER) as {
  loadReporterBundle(code: string): { default: typeof ResultsReporter }
}

/** The bundle's default export, the class Playwright makes the reporter
 * from. It saves with the global `fetch`, as the class does. */
export function loadReporterBundle(): typeof ResultsReporter {
  return load(resultsReporterSource()).default
}
