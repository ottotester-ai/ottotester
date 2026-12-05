/**
 * The agents' browser, started for a test the way the planner starts it.
 *
 * A test helper, not a test. The tests that drive the real browser tool
 * (`playwright run-test-mcp-server`) all need the same setup: a run folder
 * the tool can start in, a client on it, and the folder removed again
 * afterwards without following its `node_modules` link into the app's own
 * packages. It lived in two test files; a third, the agent instructions
 * checker, needed it too, so it is here once (AGENTS.md: rule of three,
 * and test code is code).
 *
 * Two modes:
 *  - Tools only (`openAgentBrowser(prefix)`): a folder and a client. The
 *    tool lists its tools without opening a browser, so Chromium isn't
 *    needed.
 *  - With a page (`openAgentBrowser(prefix, { page: true })`): the folder
 *    also gets the seed test the setup tool runs, and the client opens the
 *    page with `planner_setup_page`. Serve the page with `servePage`, and
 *    read an action's linked page snapshot with `linkedSnapshot`.
 *
 * Call `removeRunFolders` in `afterAll`.
 */
import { noRunUser } from './_runUser.js'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { PlaywrightMcpClient, type PlaywrightMcpOptions } from '../mcpClient.js'
import { makeToolServerFolder, removeToolServerFolder } from '../toolServerFolder.js'

/** Whether to run the tests that open a page. CI installs Chromium, so
 * there a missing one fails rather than skips. */
export const chromiumHere = fs.existsSync(chromium.executablePath()) || Boolean(process.env.CI)

const folders: string[] = []

/** A run folder the browser tool can start in, recorded for
 * `removeRunFolders`. */
function runFolder(prefix: string, seed: boolean): string {
  const dir = makeToolServerFolder(prefix, { seed })
  folders.push(dir)
  return dir
}

export interface AgentBrowser {
  /** The run folder; the browser's own files go in `.playwright-mcp/` under it. */
  dir: string
  client: PlaywrightMcpClient
}

/** Start the agents' browser tool in a fresh run folder. With `page`, the
 * page is set up too, so browser tools can be called straight away.
 * `client` passes other client options, such as `inlineActionSnapshots`. */
export async function openAgentBrowser(
  prefix: string,
  opts: { page?: boolean; client?: Pick<PlaywrightMcpOptions, 'inlineActionSnapshots'> } = {},
): Promise<AgentBrowser> {
  const dir = runFolder(prefix, Boolean(opts.page))
  const client = await PlaywrightMcpClient.create({ runUser: noRunUser, ...opts.client, cwd: dir, configPath: path.join(dir, 'playwright.config.ts'), headless: true, timeout: 60_000 })
  if (opts.page) await client.callTool('planner_setup_page', { project: 'Chromium' })
  return { dir, client }
}

/** A local page server on a free port, closed with `close()`. */
export async function servePage(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return { url, close: () => new Promise<void>((r) => server.close(() => r())) }
}

/** The page snapshot a tool's reply links to (`- [Snapshot](….yml)`), read
 * from the run folder, or '' when the reply links none. */
export function linkedSnapshot(dir: string, reply: string): string {
  const link = /\]\(([^)]+\.yml)\)/.exec(reply)?.[1]
  return link ? fs.readFileSync(path.resolve(dir, link), 'utf-8') : ''
}

/** Remove every run folder this file made (`removeToolServerFolder`). */
export function removeRunFolders(): void {
  for (const dir of folders.splice(0)) removeToolServerFolder(dir)
}
