/**
 * The hints for `browser_run_code_unsafe` against the real tool.
 *
 * Each hint rule is kept or removed on the error the real tool actually
 * returns, recorded here, and each kept hint's own example is run to show
 * the advice works. The tool takes its code as a function of the page,
 * `async (page) => { ... }`. The rules once suggested wrapping code in an
 * immediately-called function, which the real tool refuses.
 *
 * CI installs Chromium; locally this is skipped when it isn't installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/mcpClient.js'
import { chromiumHere, openAgentBrowser, removeRunFolders, servePage } from '@server/infrastructure/playwright/__tests__/agentBrowserHarness.js'
import { RUN_CODE_EXPECT_HINT, RUN_CODE_STATEMENTS_HINT, matchPattern } from '../patternMatcher.js'

let browser: PlaywrightMcpClient | undefined
let page: Awaited<ReturnType<typeof servePage>> | undefined

/** The tool's reply to `code`, and the error line when it failed. */
async function run(code: string): Promise<{ reply: string; error: string | null }> {
  const reply = (await browser!.callTool('browser_run_code_unsafe', { code, intent: 'Check the hint' })).content
  const error = /### Error\s*\n([^\n]+)/.exec(reply)?.[1] ?? null
  return { reply, error }
}

/** The example a hint gives, from `async (page) =>` to the end. */
const exampleOf = (hint: string) => /async \(page\) => .*$/.exec(hint)![0]

describe.skipIf(!chromiumHere)('the run-code hints, on the real tool', () => {
  beforeAll(async () => {
    page = await servePage((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<title>Hints page</title><h1>Hello</h1>')
    })
    browser = (await openAgentBrowser('run-code-hints', { page: true })).client
    await browser.callTool('browser_navigate', { url: page.url, intent: 'Open the page' })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await page?.close()
    removeRunFolders()
  })

  it('keeps the statements hint: bare `const` gives its error, and its example runs', async () => {
    const { error } = await run('const x = 1; return x')
    expect(error).toBe("SyntaxError: Unexpected token 'const'")
    expect(matchPattern(error!)?.text).toBe(RUN_CODE_STATEMENTS_HINT)
    expect((await run(exampleOf(RUN_CODE_STATEMENTS_HINT))).reply).toContain('### Result\n1')
  }, 60_000)

  it('leaves `let` and `var` to no hint: their error is the generic one any syntax error gives', async () => {
    // Matching it would hand this advice to unrelated failures.
    const { error } = await run('let y = 2')
    expect(error).toBe("SyntaxError: Unexpected identifier 'y'")
    expect(matchPattern(error!)).toBeNull()
  }, 60_000)

  it('keeps the expect hint: `expect` is missing, top level or inside the function, and its example runs', async () => {
    const top = await run("await expect(page).toHaveTitle('Hints page')")
    expect(top.error).toBe("SyntaxError: Unexpected identifier 'expect'")
    expect(matchPattern(top.error!)?.text).toBe(RUN_CODE_EXPECT_HINT)
    const inside = await run("async (page) => { await expect(page).toHaveTitle('Hints page') }")
    expect(inside.error).toBe('ReferenceError: expect is not defined')
    expect(matchPattern(inside.error!)?.text).toBe(RUN_CODE_EXPECT_HINT)
    expect((await run(exampleOf(RUN_CODE_EXPECT_HINT))).reply).toContain('### Result\nfalse')
  }, 60_000)

  it('drops the top-level await hint: the tool no longer gives its error', async () => {
    const { error } = await run('await page.title()')
    expect(error).toBe("SyntaxError: Unexpected identifier 'page'")
    expect(error).not.toContain("Unexpected identifier 'await'")
  }, 60_000)

  it('refuses the immediately-called function the old hints suggested', async () => {
    expect((await run('(async () => { const x = 1; return x })()')).error).toBe('TypeError: __fn__ is not a function')
  }, 60_000)
})
