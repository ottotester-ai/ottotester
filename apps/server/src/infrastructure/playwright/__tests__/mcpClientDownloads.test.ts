/**
 * Files the app downloads while an agent explores it. The agents' browser
 * saves each one in its `.playwright-mcp` folder in the run folder, where
 * nothing reads it and nothing checked it for viruses, and reports it in
 * the tool result. The client deletes each one as soon as it is reported.
 *
 * The tool result below is the browser's own wording, captured from a
 * real `run-test-mcp-server` session clicking a download link. The SDK
 * client is replaced so the test controls that result.
 */
import { noRunUser } from './_runUser.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const sdk = vi.hoisted(() => ({ text: '', undeletable: new Set<string>() }))

// The real file system, except that a path in `sdk.undeletable` can't be
// deleted, as a file another program holds open can't on some systems.
// The client removes a file through its folder's open handle
// (`removeUnder`, `/proc/self/fd/<n>/<name>` on Linux), so the path is
// matched as the folder it really is.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const nodePath = await import('node:path')
  const realName = (p: string) => {
    try {
      return nodePath.join(actual.realpathSync(nodePath.dirname(p)), nodePath.basename(p))
    } catch {
      return p
    }
  }
  const rmSync = (p: import('fs').PathLike, o?: import('fs').RmOptions) => {
    if (sdk.undeletable.has(String(p)) || sdk.undeletable.has(realName(String(p)))) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    return actual.rmSync(p, o)
  }
  return { ...actual, default: { ...actual, rmSync }, rmSync }
})

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    async close() {}
  },
}))

vi.mock('@modelcontextprotocol/sdk/client', () => ({
  Client: class {
    async connect() {}
    async listTools() { return { tools: [] } }
    async close() {}
    async callTool() { return { content: [{ type: 'text', text: sdk.text }] } }
  },
}))

const { PlaywrightMcpClient, downloadedFilesIn, browserOwnFilesIn, startedDownloadsIn, savedDownloadName, inlineSnapshotLinks } = await import('../mcpClient.js')

/** A click result as the browser writes it, naming one download. */
const clickResult = (saved: string) => [
  '### Ran Playwright code',
  '```js',
  "await page.getByRole('link', { name: 'Get report' }).click();",
  '```',
  '### Events',
  '- Downloading file report.csv ...',
  `- Downloaded file report.csv to "${saved}"`,
].join('\n')

let runDir: string
/** The browser's working folder: the run folder (the fence is off in
 * tests, so the browser saves there, as it does without the fence). */
let browserDir: string
beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-downloads-'))
  browserDir = runDir
  fs.mkdirSync(path.join(browserDir, '.playwright-mcp'), { recursive: true })
})
afterEach(() => {
  sdk.undeletable.clear()
  fs.rmSync(runDir, { recursive: true, force: true })
})

describe('downloadedFilesIn', () => {
  it('reads the saved path, relative to the browser folder or full, with either separator', () => {
    expect(downloadedFilesIn(clickResult('.playwright-mcp\\report.csv'), browserDir)).toEqual([path.join(browserDir, '.playwright-mcp', 'report.csv')])
    expect(downloadedFilesIn(clickResult('.playwright-mcp/report.csv'), browserDir)).toEqual([path.join(browserDir, '.playwright-mcp', 'report.csv')])
    const full = path.join(browserDir, '.playwright-mcp', 'a b.pdf')
    expect(downloadedFilesIn(clickResult(full), browserDir)).toEqual([full])
  })

  it('never names a file outside the browser folder', () => {
    expect(downloadedFilesIn(clickResult('tests/seed.spec.ts'), browserDir)).toEqual([])
    expect(downloadedFilesIn(clickResult('.playwright-mcp/../playwright.config.ts'), browserDir)).toEqual([])
    expect(downloadedFilesIn(clickResult('.playwright-mcp/sub/x.csv'), browserDir)).toEqual([])
    expect(downloadedFilesIn(clickResult('.playwright-mcp'), browserDir)).toEqual([])
    // Another folder that happens to share the name, reached up and out or
    // named in full, isn't this browser's.
    expect(downloadedFilesIn(clickResult('../../other/.playwright-mcp/secret'), browserDir)).toEqual([])
    expect(downloadedFilesIn(clickResult(path.join(os.tmpdir(), '.playwright-mcp', 'secret')), browserDir)).toEqual([])
    // A download that only started has no saved path yet.
    expect(downloadedFilesIn('- Downloading file report.csv ...', browserDir)).toEqual([])
  })
})

describe('PlaywrightMcpClient — files the agents\' browser downloads', () => {
  it('deletes each downloaded copy once the browser reports it, and leaves its other files', async () => {
    const saved = path.join(browserDir, '.playwright-mcp', 'report.csv')
    const snapshot = path.join(browserDir, '.playwright-mcp', 'page-2026-11-18T23-08-27-693Z.yml')
    fs.writeFileSync(saved, 'a,b\n1,2\n')
    fs.writeFileSync(snapshot, '- link "Get report"')
    sdk.text = clickResult('.playwright-mcp\\report.csv')
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const result = await client.callTool('browser_click', { target: 'e2' })
    expect(result.isError).toBe(false)
    expect(fs.existsSync(saved)).toBe(false)
    expect(fs.existsSync(snapshot)).toBe(true)
  })

  it('carries on when the copy is already gone', async () => {
    sdk.text = clickResult('.playwright-mcp\\gone.csv')
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    expect((await client.callTool('browser_click', { target: 'e2' })).isError).toBe(false)
  })
})

describe('what the browser says about its files', () => {
  it("reads its own linked files and console log, inside its folder only", () => {
    const result = [
      '### Snapshot',
      // The browser writes its own platform's separator.
      '- [Snapshot](.playwright-mcp\\page-2026-11-18T23-08-27-693Z.yml)',
      '- [Screenshot of viewport](.playwright-mcp/page-2026-11-18T23-08-28-001Z.png)',
      '### Events',
      '- New console entries: .playwright-mcp/console-2026-11-18T23-08-20-000Z.log#L1-L4',
      '- [Elsewhere](tests/seed.spec.ts)',
    ].join('\n')
    expect(browserOwnFilesIn(result, browserDir).sort()).toEqual([
      path.join(browserDir, '.playwright-mcp', 'console-2026-11-18T23-08-20-000Z.log'),
      path.join(browserDir, '.playwright-mcp', 'page-2026-11-18T23-08-27-693Z.yml'),
      path.join(browserDir, '.playwright-mcp', 'page-2026-11-18T23-08-28-001Z.png'),
    ])
  })

  it('names a started download by the file the browser will save it as', () => {
    expect(savedDownloadName('Q3 report (final).csv')).toBe('Q3-report-final-.csv')
    expect(startedDownloadsIn('- Downloading file Q3 report (final).csv ...', browserDir)).toEqual([
      path.join(browserDir, '.playwright-mcp', 'Q3-report-final-.csv'),
    ])
  })
})

describe('a snapshot put inline', () => {
  const SNAPSHOT = '- button "Go" [ref=e3]\n- link "Home" [ref=e4]'
  const writeSnapshot = (name: string) => fs.writeFileSync(path.join(browserDir, '.playwright-mcp', name), `${SNAPSHOT}\n`)
  const reply = (link: string) => ['### Page', '- Page URL: https://app.test/', '### Snapshot', link, '### Events', '- New console entries: .playwright-mcp/console.log#L1'].join('\n')

  it('replaces only the Snapshot link with the snapshot, as browser_snapshot shows it, leaving the rest', () => {
    writeSnapshot('page-1.yml')
    expect(inlineSnapshotLinks(reply('- [Snapshot](.playwright-mcp/page-1.yml)'), browserDir)).toBe(
      ['### Page', '- Page URL: https://app.test/', '### Snapshot', '```yaml', SNAPSHOT, '```', '### Events', '- New console entries: .playwright-mcp/console.log#L1'].join('\n'),
    )
  })

  it('leaves screenshot and download links, links outside the folder, and a reply with no link as they are', () => {
    writeSnapshot('page-1.yml')
    const others = [
      '- [Screenshot of viewport](.playwright-mcp/page-1.png)',
      '- [Snapshot](tests/page-1.yml)',
      '- Downloaded file report.csv to ".playwright-mcp/report.csv"',
    ].join('\n')
    expect(inlineSnapshotLinks(others, browserDir)).toBe(others)
    expect(inlineSnapshotLinks('### Result\nDone', browserDir)).toBe('### Result\nDone')
  })

  it("keeps the link when its file can't be read, and keeps a tool error", () => {
    const missing = reply('- [Snapshot](.playwright-mcp/page-gone.yml)')
    expect(inlineSnapshotLinks(missing, browserDir)).toBe(missing)
    writeSnapshot('page-2.yml')
    const withError = `### Error\nTimeoutError: locator.click\n${reply('- [Snapshot](.playwright-mcp/page-2.yml)')}`
    expect(inlineSnapshotLinks(withError, browserDir)).toContain('### Error\nTimeoutError: locator.click')
    expect(inlineSnapshotLinks(withError, browserDir)).toContain(SNAPSHOT)
  })

  it('inlines only when the client is asked to, and still records the file to keep', async () => {
    writeSnapshot('page-3.yml')
    sdk.text = reply('- [Snapshot](.playwright-mcp/page-3.yml)')
    const off = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    expect((await off.callTool('browser_click', {})).content).toBe(sdk.text)
    await off.close()
    const on = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, inlineActionSnapshots: true })
    expect((await on.callTool('browser_click', {})).content).toContain(SNAPSHOT)
    // Recorded as the browser's own, so the sweep at close keeps it.
    await on.close()
    expect(fs.existsSync(path.join(browserDir, '.playwright-mcp', 'page-3.yml'))).toBe(true)
  })
})

describe('PlaywrightMcpClient — the sweep when the session closes', () => {
  const folder = () => path.join(browserDir, '.playwright-mcp')
  const write = (name: string, where = folder()) => {
    const full = path.join(where, name)
    fs.writeFileSync(full, 'x')
    return full
  }

  it('deletes a download nobody reported, keeps the named own files, and leaves what was there before', async () => {
    const before = write('page-2026-01-01T00-00-00-000Z.yml')
    const outside = write('report.csv', browserDir)
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const snapshot = write('page-2026-11-18T23-08-27-693Z.yml')
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-08-27-693Z.yml)'
    await client.callTool('browser_snapshot', {})
    // Saved after the last tool result, never reported.
    const late = write('invoice.pdf')
    expect(await client.close()).toEqual([])
    expect(fs.existsSync(late)).toBe(false)
    expect(fs.existsSync(snapshot)).toBe(true)
    expect(fs.existsSync(before)).toBe(true)
    expect(fs.existsSync(outside)).toBe(true)
  })

  it("deletes a download named like one of the browser's own files", async () => {
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    sdk.text = '- Downloading file page-2026-11-18T23-08-27-693Z.yml ...'
    await client.callTool('browser_click', { target: 'e2' })
    const lookalike = write('page-2026-11-18T23-08-27-693Z.yml')
    // Even when a later result links a file of the same name as its own.
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-08-27-693Z.yml)'
    await client.callTool('browser_snapshot', {})
    await client.close()
    expect(fs.existsSync(lookalike)).toBe(false)
  })

  it.each([
    ['the one that named it closes first', true],
    ['the other one closes first', false],
  ])("keeps both overlapping sessions' snapshots when %s", async (_label, namerClosesFirst) => {
    const a = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const b = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const snapshotA = write('page-2026-11-18T23-09-00-000Z.yml')
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-09-00-000Z.yml)'
    await a.callTool('browser_snapshot', {})
    const snapshotB = write('page-2026-11-18T23-09-05-000Z.yml')
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-09-05-000Z.yml)'
    await b.callTool('browser_snapshot', {})
    const late = write('invoice.pdf')
    for (const client of namerClosesFirst ? [a, b] : [b, a]) await client.close()
    expect(fs.existsSync(snapshotA)).toBe(true)
    expect(fs.existsSync(snapshotB)).toBe(true)
    expect(fs.existsSync(late)).toBe(false)
  })

  it("leaves a file another open session hasn't named yet, until the last session closes", async () => {
    const a = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const b = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    // B's browser is still writing its snapshot; no result has named it yet.
    const inFlight = write('page-2026-11-18T23-10-00-000Z.yml')
    await a.close()
    expect(fs.existsSync(inFlight)).toBe(true)
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-10-00-000Z.yml)'
    await b.callTool('browser_snapshot', {})
    await b.close()
    expect(fs.existsSync(inFlight)).toBe(true)
  })

  it('deletes a download an early-closing session named, and leaves its unnamed files for the last close', async () => {
    const a = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const b = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    sdk.text = '- Downloading file report.csv ...'
    await a.callTool('browser_click', { target: 'e2' })
    const named = write('report.csv')
    const unnamed = write('invoice.pdf')
    await a.close()
    expect(fs.existsSync(named)).toBe(false)
    expect(fs.existsSync(unnamed)).toBe(true)
    await b.close()
    expect(fs.existsSync(unnamed)).toBe(false)
  })

  it('deletes a download saved over a file of the same name that was there before', async () => {
    const before = write('report.csv')
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    sdk.text = '- Downloading file report.csv ...'
    await client.callTool('browser_click', { target: 'e2' })
    // The browser saves the download under that name, over the old file.
    fs.writeFileSync(before, 'the app download')
    await client.close()
    expect(fs.existsSync(before)).toBe(false)
  })

  it('keeps a file that was there before when a download named after it was canceled', async () => {
    const snapshot = write('page-2026-11-18T23-00-00-000Z.yml')
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    sdk.text = '- Downloading file page-2026-11-18T23-00-00-000Z.yml ...'
    await client.callTool('browser_click', { target: 'e2' })
    // Canceled before it saved anything: the old file is untouched.
    await client.close()
    expect(fs.existsSync(snapshot)).toBe(true)
  })

  it('deletes an unreported download saved over a file that was there before', async () => {
    const before = write('report.csv')
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    // Saved after the last result, under an old file's name.
    fs.writeFileSync(before, 'a newer, longer app download')
    await client.close()
    expect(fs.existsSync(before)).toBe(false)
  })

  it('still deletes a download named like a snapshot another session owns', async () => {
    const a = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const b = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-09-00-000Z.yml)'
    await a.callTool('browser_snapshot', {})
    sdk.text = '- Downloading file page-2026-11-18T23-09-00-000Z.yml ...'
    await b.callTool('browser_click', { target: 'e2' })
    const clash = write('page-2026-11-18T23-09-00-000Z.yml')
    await b.close()
    expect(fs.existsSync(clash)).toBe(false)
    await a.close()
  })

  it("forgets a folder's snapshots once every overlapping session has closed", async () => {
    const a = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    sdk.text = '- [Snapshot](.playwright-mcp/page-2026-11-18T23-09-00-000Z.yml)'
    const old = write('page-2026-11-18T23-09-00-000Z.yml')
    await a.callTool('browser_snapshot', {})
    await a.close()
    // A later session found it at its start, so it stays; the record is gone.
    const later = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const late = write('invoice.pdf')
    await later.close()
    expect(fs.existsSync(old)).toBe(true)
    expect(fs.existsSync(late)).toBe(false)
  })

  it("reports a file it couldn't delete, and logs its name", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const stuck = write('held-open.zip')
    sdk.undeletable.add(stuck)
    expect(await client.close()).toEqual([stuck])
    expect(warn.mock.calls.flat().join(' ')).toContain('held-open.zip')
    warn.mockRestore()
  })

  it('does nothing when the browser never made its folder', async () => {
    fs.rmSync(folder(), { recursive: true, force: true })
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    expect(await client.close()).toEqual([])
  })
})
