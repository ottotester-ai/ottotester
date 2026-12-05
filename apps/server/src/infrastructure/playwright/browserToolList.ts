/**
 * The agents' browser tools, as the installed tool server lists them,
 * loaded once in the background and kept for the life of the process.
 *
 * The prompt screen's save checks need each tool's name and fields to
 * flag a tool that doesn't exist or an example call the tool would reject.
 * Starting the tool server costs seconds, so it never happens inside a
 * save. `startLoadingBrowserTools` starts it the first time a prompt's
 * page is opened, and a save reads whatever `browserToolsIfReady` has. A
 * save before the list is ready, or after loading failed, is told so,
 * and the screen says the check couldn't finish. Listing the tools opens
 * no browser.
 *
 * The server is closed as soon as the list is read, and its folder is
 * removed. Loading gives up after a minute, and giving up closes the
 * server too, even one that started but never listed its tools. After a failure the next page
 * open tries again, so one slow start doesn't last until a restart.
 *
 * Not started at boot: most installs never open the prompt screen.
 */
import { reserveRunUser, type RunUserLease } from './testUser.js'
import * as path from 'node:path'
import { PlaywrightMcpClient } from './mcpClient.js'
import { makeToolServerFolder, removeToolServerFolder } from './toolServerFolder.js'

/** The tool list as the client gives it to the agents. */
type ToolSchemas = ReturnType<PlaywrightMcpClient['getSdkToolSchemas']>

/** How long loading may take before it gives up. */
export const BROWSER_TOOL_LIST_TIMEOUT_MS = 60_000

export type BrowserToolList =
  | { status: 'ready'; tools: ToolSchemas }
  | { status: 'not ready'; reason: 'loading' | 'not started' | 'failed' }

type State =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; tools: ToolSchemas }
  | { status: 'failed' }

let state: State = { status: 'idle' }

/** How the tool list is read. The real server by default; tests swap in
 * their own (`setBrowserToolLoaderForTests`). */
let loader: (signal: AbortSignal) => Promise<ToolSchemas> = listFromToolServer

/** Start loading the tool list in the background, unless it is loaded or
 * loading already. Never throws and never waits. */
export function startLoadingBrowserTools(): void {
  if (state.status === 'loading' || state.status === 'ready') return
  state = { status: 'loading' }
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), BROWSER_TOOL_LIST_TIMEOUT_MS)
  // Failed only once the attempt has stopped and closed its server, so a
  // retry never runs beside it.
  void loader(stop.signal)
    .then(tools => { state = { status: 'ready', tools } })
    .catch(err => {
      const why = stop.signal.aborted ? `gave up after ${BROWSER_TOOL_LIST_TIMEOUT_MS / 1000} seconds` : err instanceof Error ? err.message : String(err)
      console.warn('[browserToolList] could not list the browser tools:', why)
      state = { status: 'failed' }
    })
    .finally(() => clearTimeout(timer))
}

/** The tool list when it is loaded; otherwise why not. */
export function browserToolsIfReady(): BrowserToolList {
  switch (state.status) {
    case 'ready': return { status: 'ready', tools: state.tools }
    case 'loading': return { status: 'not ready', reason: 'loading' }
    case 'failed': return { status: 'not ready', reason: 'failed' }
    case 'idle': return { status: 'not ready', reason: 'not started' }
  }
}

/** Start the tool server in a throwaway folder, read its tool list, then
 * close it and remove the folder, whatever happened. */
async function listFromToolServer(signal: AbortSignal): Promise<ToolSchemas> {
  const dir = makeToolServerFolder('browser-tool-list')
  let client: PlaywrightMcpClient | null = null
  // Outside any run, so a user id of its own, given back with the folder.
  let runUser: RunUserLease | null = null
  try {
    runUser = await reserveRunUser()
    client = await PlaywrightMcpClient.create({ cwd: dir, runUser, configPath: path.join(dir, 'playwright.config.ts'), headless: true, timeout: BROWSER_TOOL_LIST_TIMEOUT_MS, signal })
    return client.getSdkToolSchemas()
  } finally {
    if (client) await client.close().catch(() => undefined)
    await runUser?.release()
    removeToolServerFolder(dir)
  }
}

/** Tests only: replace how the list is read, and start over. */
export function setBrowserToolLoaderForTests(next: ((signal: AbortSignal) => Promise<ToolSchemas>) | null): void {
  loader = next ?? listFromToolServer
  state = { status: 'idle' }
}
