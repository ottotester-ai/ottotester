/**
 * Verifies that the generated `playwright.config.ts` wires the results
 * reporter alongside the existing reporters.
 *
 * Why a dedicated test? The reporter array is what tells Playwright to
 * load `./results-reporter.cjs` at runtime. If this line is ever lost in
 * a refactor, the data plane silently stops capturing — no error, no
 * warning, just an empty `TestExecution` collection. A focused test
 * here serves as a tripwire.
 */
import { describe, it, expect } from 'vitest'
import { generatePlaywrightConfig } from '@server/infrastructure/playwright/configGenerator.js'
import { RUN_OUTPUT_FOLDER } from '@server/infrastructure/playwright/runFolderNames.js'

describe('generatePlaywrightConfig — results reporter wiring', () => {
  it('includes the streaming reporter (regression guard)', () => {
    const cfg = generatePlaywrightConfig({ baseUrl: 'https://example.com' })
    expect(cfg).toContain("./streaming-reporter.cjs")
  })

  it('includes the results reporter', () => {
    const cfg = generatePlaywrightConfig({ baseUrl: 'https://example.com' })
    expect(cfg).toContain("./results-reporter.cjs")
  })

  it('includes results reporter when the run signs in', () => {
    const cfg = generatePlaywrightConfig({ baseUrl: 'https://example.com', signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }] })
    expect(cfg).toContain("./results-reporter.cjs")
  })

  it('includes both json and html reporters too (unchanged)', () => {
    const cfg = generatePlaywrightConfig({ baseUrl: 'https://example.com' })
    expect(cfg).toContain(`['json', { outputFile: '${RUN_OUTPUT_FOLDER}/results.json' }]`)
    expect(cfg).toContain(`['html', { outputFolder: '${RUN_OUTPUT_FOLDER}/html-report'`)
  })
})
