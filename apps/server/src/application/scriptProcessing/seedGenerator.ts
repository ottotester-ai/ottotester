/**
 * SeedGenerator — writes the seed spec used by the generator agent's
 * `generator_setup_page` MCP tool.
 *
 * The seed file is a minimal Playwright test that navigates to the
 * variant's starting URL. The Playwright MCP server runs this seed
 * with `pauseAtEnd: true` (see `playwright/lib/mcp/test/testContext.js`),
 * which fires the worker's pause callback when the test function
 * returns. That hand-off is what gives the agent's MCP browser
 * control — no explicit `page.pause()` is required in the seed body.
 * The seed runs to completion, the runner pauses post-body, the agent
 * takes over.
 *
 * The same `pauseAtEnd: true` mechanism applies when the agent passes
 * any other spec as `seedFile` (e.g. a login fixture). So fixtures
 * authored without `page.pause()` still work as seedFiles — exactly
 * the symmetry the fixture-menu design relies on.
 */

export interface SeedOptions {
  /** A first line that marks the file as one OttoTester wrote for itself,
   * so it can be told from a real script and removed. */
  marker?: string
  /** The seed test's title. `seed` when not given. */
  testName?: string
  /** A saved session for the seed to load, such as `.auth/<role>.json`.
   * None when not given, so the seed runs signed out. */
  storageState?: string
}

/**
 * Generate the default seed file content — navigates to startUrl and
 * lets `pauseAtEnd` hand control to the MCP agent. With no options it is
 * the variant's plain seed; the generator's setup before exploring a test
 * (ADR 0041) adds a marker, the test's name and its role's saved session.
 */
export function generateDefaultSeed(startUrl: string, opts: SeedOptions = {}): string {
  return [
    ...(opts.marker ? [opts.marker] : []),
    "import { test } from '@playwright/test';",
    '',
    ...(opts.storageState ? [`test.use({ storageState: '${escapeString(opts.storageState)}' });`, ''] : []),
    `test('${escapeString(opts.testName ?? 'seed')}', async ({ page }) => {`,
    `  await page.goto('${escapeString(startUrl)}');`,
    '});',
    '',
  ].join('\n')
}

function escapeString(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
}
