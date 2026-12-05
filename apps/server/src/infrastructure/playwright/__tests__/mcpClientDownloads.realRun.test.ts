/**
 * The agents' browser, for real: no download is left once the session
 * closes, whether it finished after the last tool call or was still
 * running at close, and the browser's own page snapshots stay.
 *
 * The real browser tool runs (`playwright run-test-mcp-server`), as the
 * planner starts it. A local page offers downloads whose name looks
 * exactly like one of the browser's own page snapshots, so only what the
 * browser said about each file can tell them apart.
 *
 * Chromium: CI installs it. Locally the file is skipped when Playwright's
 * Chromium isn't installed, and it fails in CI.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { PlaywrightMcpClient } from '../mcpClient.js'
import { chromiumHere, linkedSnapshot, openAgentBrowser, removeRunFolders, servePage } from './agentBrowserHarness.js'

/** The app's download, named like a snapshot the browser writes. */
const LOOKALIKE = 'page-2026-01-01T00-00-00-000Z.yml'
/** How long the slow download takes, and the late one. */
const SLOW_MS = 6_000
const LATE_MS = 2_000

let page: Awaited<ReturnType<typeof servePage>> | undefined
let url = ''

/** Open the page and click the link, as an agent would. Returns the
 * run folder, the client and the click's result. */
async function clickDownload(link: string, inline: boolean): Promise<{ dir: string; client: PlaywrightMcpClient; clickResult: string }> {
  const { dir, client } = await openAgentBrowser('agent-browser-download', { page: true, client: { inlineActionSnapshots: inline } })
  const nav = await client.callTool('browser_navigate', { url, intent: 'Open the page' })
  // The browser writes its page snapshot to a file and links it; with
  // snapshots inline, the reply holds it.
  const snapshot = inline ? nav.content : linkedSnapshot(dir, nav.content)
  const ref = new RegExp(`${link}.*?\\[ref=(e\\d+)\\]`).exec(snapshot)?.[1]
  const clickResult = (await client.callTool('browser_click', { element: link, ref, target: ref, intent: 'Start the download' })).content
  return { dir, client, clickResult }
}

// With action snapshots inline too: the snapshot files are still recorded,
// so they are kept, and the downloads still go.
describe.skipIf(!chromiumHere).each([false, true])('the agents\' browser and its downloads at close (snapshots inline: %s)', (inline) => {
  beforeAll(async () => {
    page = await servePage((req, res) => {
      const wait = req.url === '/late' ? LATE_MS : req.url === '/slow' ? SLOW_MS : -1
      if (wait >= 0) {
        res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="${LOOKALIKE}"` })
        res.write('a,b\n')
        setTimeout(() => res.end('1,2\n'), wait)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<a href="/late">Get the report</a> <a href="/slow">Get the archive</a>')
    })
    url = page.url
  })

  afterAll(async () => {
    await page?.close()
    removeRunFolders()
  })

  it('deletes a download that finished after the last tool call, and keeps the snapshots', async () => {
    const { dir, client, clickResult } = await clickDownload('Get the report', inline)
    const folder = path.join(dir, '.playwright-mcp')
    // Reported as started, never as finished: no tool call comes after it.
    expect(clickResult).toContain(`Downloading file ${LOOKALIKE}`)
    expect(clickResult).not.toContain('Downloaded file')
    for (let i = 0; i < 100 && !fs.existsSync(path.join(folder, LOOKALIKE)); i += 1) await new Promise((r) => setTimeout(r, 100))
    const before = fs.readdirSync(folder)
    expect(before).toContain(LOOKALIKE)

    expect(await client.close()).toEqual([])
    const after = fs.readdirSync(folder)
    expect(after).not.toContain(LOOKALIKE)
    const snapshots = before.filter((f) => f !== LOOKALIKE)
    expect(snapshots.length).toBeGreaterThan(0)
    expect(after.sort()).toEqual(snapshots.sort())
  }, 120_000)

  it('leaves nothing from a download still running at close, even after it would have finished', async () => {
    const { dir, client, clickResult } = await clickDownload('Get the archive', inline)
    const folder = path.join(dir, '.playwright-mcp')
    expect(clickResult).toContain(`Downloading file ${LOOKALIKE}`)
    const snapshots = fs.readdirSync(folder)

    expect(await client.close()).toEqual([])
    // The browser has stopped, so the download can't be saved later.
    await new Promise((r) => setTimeout(r, SLOW_MS + 2_000))
    expect(fs.readdirSync(folder).sort()).toEqual(snapshots.sort())
  }, 120_000)
})
