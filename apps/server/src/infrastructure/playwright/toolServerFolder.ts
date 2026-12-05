/**
 * A throwaway folder the agents' browser tool server
 * (`playwright run-test-mcp-server`) can start in, outside any test run:
 * a Playwright config, the `node_modules` link a run folder has, and,
 * when asked, the seed test the setup tool runs first.
 *
 * Two users. The server lists its browser tools once, for the prompt
 * screen's save checks (`browserToolList.ts`), and the tests that drive
 * the real tool start it the same way (`agentBrowserHarness.ts`). It was
 * in the test harness alone until the server needed it too, so it moved
 * here once and the harness imports it back.
 *
 * Removed with `removeToolServerFolder`, which takes the link out first,
 * as `folderLink.ts` asks, so cleanup never follows it into the server's
 * own packages.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ensureNodeModulesLink } from './executor.js'

/** Make a fresh folder under the system temp folder, named from
 * `prefix`. With `seed`, it also holds the seed test the setup tool
 * runs first. */
export function makeToolServerFolder(prefix: string, opts: { seed?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  ensureNodeModulesLink(dir)
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test'
export default defineConfig({ testDir: './tests', projects: [{ name: 'Chromium', use: { browserName: 'chromium', headless: true } }] })
`)
  if (opts.seed) {
    fs.mkdirSync(path.join(dir, 'tests'))
    fs.writeFileSync(path.join(dir, 'tests', 'seed.spec.ts'), `import { test } from '@playwright/test'
test('seed', async ({ page }) => { await page.goto('about:blank') })
`)
  }
  return dir
}

/** Remove a folder `makeToolServerFolder` made. The link first, never
 * recursing through it into the server's own packages; the folder only
 * once the link is gone. Best effort: on Windows the browser's files can
 * stay locked for a moment. */
export function removeToolServerFolder(dir: string): void {
  const link = path.join(dir, 'node_modules')
  try { fs.unlinkSync(link) } catch { /* checked below */ }
  if (fs.existsSync(link)) return
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
}
