/**
 * Checking downloaded files, against real Playwright in a real browser.
 *
 * A local page offers a zip holding a PDF and an XML file, a CSV, and the
 * EICAR test file every virus scanner flags. The run folder is laid out
 * the way a run lays it out: the helper file beside the specs, and the
 * executor's own `applyDownloadWatch` adding the watcher to each spec. The
 * specs call back to the real scan route, served here behind the real run
 * token check, with the scanner set to `MockScanner`, which flags EICAR.
 *
 * What only a real run shows: that a download's file is still there when
 * the check reads it, that the hooks the watcher adds see downloads from
 * the test's page, a popup, and a context the test makes itself, and
 * where the steps land in the report and the trace.
 *
 * A second, separate run holds a spec that only calls an API, in a run that
 * can't start a browser at all: it passes only because the watcher starts
 * none.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import express from 'express'
import JSZip from 'jszip'
import { strToU8, zipSync } from 'fflate'
import { PDFDocument, StandardFonts } from 'pdf-lib'

const TOKEN = 'c'.repeat(64)
const RUN_ID = 'run-downloads-1'

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: async (runId: string) => (runId === RUN_ID ? { workspaceId: 'ws-1', subprocessToken: TOKEN } : null),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: async () => 'org-1',
}))

const { DOWNLOAD_HELPER_SOURCE } = await import('../runtime.js')
const { scanRuntimeRouter } = await import('@server/routes/runtime/scan.js')
const { resetVirusScannerForTests } = await import('@server/infrastructure/virusScanning/index.js')
const { applyDownloadWatch } = await import('@server/infrastructure/playwright/downloadWatch.js')
const { ensureNodeModulesLink } = await import('@server/infrastructure/playwright/executor.js')

/** The EICAR test file, built here so this source never holds it whole. */
const EICAR = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join('')

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 1,
  retries: 0,
  reporter: [['json', { outputFile: 'results.json' }]],
  use: { trace: 'on', headless: true, baseURL: process.env.APP_URL },
})
`

/** Click a link and wait for the download it starts. */
const DOWNLOAD = `async function download(page: import('@playwright/test').Page, link: string) {
  const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: link }).click()])
  return d
}
`

const SPECS: Record<string, string> = {
  'files.spec.ts': `import { test, expect } from '@playwright/test'
import { readZip, readPdfText } from './downloads'
${DOWNLOAD}
test('opens the submission package', async ({ page }) => {
  await page.goto('/')
  const files = await readZip(await download(page, 'Download package'))
  expect(Object.keys(files).sort(), 'submission.zip holds the form and its data').toEqual(['application.pdf', 'application.xml'])
  expect(await readPdfText(files['application.pdf'], 'application.pdf'), 'application.pdf shows the applicant').toContain('Applicant: Jane Doe')
  expect(Buffer.from(files['application.xml']).toString('utf-8'), 'application.xml holds the case number').toContain('<case>42</case>')
})

test('misses a file the package should hold', async ({ page }) => {
  await page.goto('/')
  const files = await readZip(await download(page, 'Download package'))
  expect(files['manifest.txt'], 'submission.zip holds a manifest').toBeDefined()
})
`,
  'unopened.spec.ts': `import { test, expect } from '@playwright/test'
${DOWNLOAD}
test('downloads a report it never opens', async ({ page }) => {
  await page.goto('/')
  await download(page, 'Download report')
})

test('downloads from a popup and from a context it makes itself', async ({ page, browser }) => {
  await page.goto('/')
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Open in a new tab' }).click()])
  await download(popup, 'Download report')
  const own = await browser.newContext({ baseURL: process.env.APP_URL })
  const ownPage = await own.newPage()
  await ownPage.goto('/')
  await download(ownPage, 'Download summary')
  await own.close()
})

test('downloads the virus test file', async ({ page }) => {
  await page.goto('/')
  await download(page, 'Download tool')
})
`,
  // The spec's own hooks are added before the watcher's check and after
  // its start, so a file either one downloads is checked too.
  'hooks.spec.ts': `import { test } from '@playwright/test'
${DOWNLOAD}
// Runs before any test, in a context of its own: watched only because the
// watcher starts on the spec's first line, ahead of this hook.
test.beforeAll(async ({ browser }) => {
  const own = await browser.newContext({ baseURL: process.env.APP_URL })
  const page = await own.newPage()
  await page.goto('/')
  await download(page, 'Download package')
  await own.close()
})

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await download(page, 'Download report')
})

test.afterEach(async ({ page }) => {
  await download(page, 'Download summary')
})

test('downloads in its own setup and teardown hooks', async () => {})
`,
  '_fixtures/sign-in.spec.ts': `import { test } from '@playwright/test'
${DOWNLOAD}
test('a sign-in step that downloads a file', async ({ page }) => {
  await page.goto('/')
  await download(page, 'Download summary')
})
`,
}

/** A run where any browser start fails, because the browser it would
 * start isn't there. A test that only calls an API passes in it only if
 * nothing started a browser. `needs-browser.spec.ts` is the control: it
 * asks for a page, so it must fail, which shows the run really can't start
 * one. */
const noBrowserConfig = (dir: string) => `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 1,
  retries: 0,
  reporter: [['json', { outputFile: 'results.json' }]],
  use: { headless: true, launchOptions: { executablePath: ${JSON.stringify(path.join(dir, 'no-browser-here'))} } },
})
`

const NO_BROWSER_SPECS: Record<string, string> = {
  'api.spec.ts': `import { test, expect } from '@playwright/test'
test('calls the API without a browser', async ({ request }) => {
  const res = await request.get(process.env.APP_URL + '/files/report.csv')
  expect(await res.text()).toContain('Jane')
})
`,
  'needs-browser.spec.ts': `import { test } from '@playwright/test'
test('asks for a page', async ({ page }) => {
  await page.goto(process.env.APP_URL!)
})
`,
}

interface ReportResult { status: string; errors: Array<{ message?: string }>; attachments: Array<{ name: string; path?: string }> }
interface ReportSuite { specs: Array<{ title: string; tests: Array<{ results: ReportResult[] }> }>; suites?: ReportSuite[] }

/** Every test.step title in a result's trace, inside hooks too, with "!"
 * before the title of a failed one. The trace, not the JSON report: that
 * report leaves out the steps inside hooks, where the watcher reports a
 * file nobody opened. OttoTester's own reporter keeps them, as the trace
 * does. */
async function stepsOf(r: ReportResult): Promise<string[]> {
  const trace = r.attachments.find(a => a.name === 'trace')
  if (!trace?.path) throw new Error('no trace:\n' + output)
  const zip = await JSZip.loadAsync(fs.readFileSync(trace.path))
  const text = await zip.file('test.trace')!.async('string')
  const events = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  const failed = new Set(events.filter(e => e.type === 'after' && e.error).map(e => e.callId))
  return events
    .filter(e => e.type === 'before' && e.method === 'test.step')
    .map(e => (failed.has(e.callId) ? '!' : '') + (e.title as string))
}

/** On Windows, Defender gets to the EICAR file before the check does. It
 * either blocks the download, so the browser reports it failed and there
 * is nothing to check, or removes the saved file, so the check can't read
 * it. Either way the file is never reported clean or opened. Linux, where
 * CI and the released image run, gets the scanner's own answer. */
const DEFENDER_TAKES_EICAR = process.platform === 'win32'

let dir: string
let noBrowserDir: string
let server: http.Server
let scans = 0
let output = ''
let noBrowserOutput = ''
const results = new Map<string, ReportResult>()
const noBrowserResults = new Map<string, ReportResult>()

/** Lay out a run folder the way a run does: the helper file beside the
 * specs, and the executor's own `applyDownloadWatch` adding the watcher to
 * each spec. */
function layOut(runDir: string, config: string, specs: Record<string, string>): void {
  ensureNodeModulesLink(runDir)
  fs.mkdirSync(path.join(runDir, 'tests', '_fixtures'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'playwright.config.ts'), config)
  fs.writeFileSync(path.join(runDir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
  for (const [file, code] of Object.entries(specs)) fs.writeFileSync(path.join(runDir, 'tests', file), code)
  applyDownloadWatch(runDir)
}

/** Run Playwright in a run folder and collect each test's first result by
 * title. Spawned, not run in step, so this process keeps serving the page
 * and the scan route while the tests run. Returns what Playwright printed. */
async function runPlaywright(runDir: string, appUrl: string, into: Map<string, ReportResult>): Promise<string> {
  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
  const printed = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [cli, 'test'], {
      cwd: runDir,
      env: {
        ...process.env,
        APP_URL: appUrl,
        OTTOTESTER_BACKEND_URL: appUrl,
        OTTOTESTER_RUN_ID: RUN_ID,
        OTTOTESTER_RUN_TOKEN: TOKEN,
      },
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { out += d.toString() })
    child.on('close', () => resolve(out))
  })
  const reportPath = path.join(runDir, 'results.json')
  if (!fs.existsSync(reportPath)) throw new Error('Playwright wrote no report:\n' + printed)
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { suites: ReportSuite[] }
  const walk = (suites: ReportSuite[]) => {
    for (const suite of suites) {
      for (const spec of suite.specs) into.set(spec.title, spec.tests[0].results[0])
      walk(suite.suites ?? [])
    }
  }
  walk(report.suites)
  return printed
}

beforeAll(async () => {
  process.env.VIRUS_SCANNER = 'mock'
  resetVirusScannerForTests()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.addPage([400, 400]).drawText('Applicant: Jane Doe', { x: 40, y: 350, size: 12, font })
  const pdf = await doc.save()
  const files: Record<string, Buffer | Uint8Array | string> = {
    'submission.zip': zipSync({ 'application.pdf': pdf, 'application.xml': strToU8('<application><case>42</case></application>') }),
    'report.csv': 'name,total\nJane,3\n',
    'summary.txt': 'All good.\n',
    'tool.com': EICAR,
  }

  // The app and the server in one: the page with its downloads, and the
  // scan route the specs call back to.
  const app = express()
  app.use((req, _res, next) => { if (req.path.endsWith('/scan')) scans += 1; next() })
  app.use('/api/runtime/runs', scanRuntimeRouter)
  app.get('/files/:name', (req, res) => {
    const body = files[req.params.name]
    if (body === undefined) { res.status(404).end(); return }
    res.attachment(req.params.name).send(Buffer.from(body as Uint8Array))
  })
  app.get('/', (_req, res) => {
    res.type('html').send(`<a href="/files/submission.zip">Download package</a>
<a href="/files/report.csv">Download report</a>
<a href="/files/summary.txt">Download summary</a>
<a href="/files/tool.com">Download tool</a>
<a href="/" target="_blank">Open in a new tab</a>`)
  })
  server = http.createServer(app)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  dir = await mkdtemp(path.join(tmpdir(), 'otto-download-check-'))
  layOut(dir, CONFIG, SPECS)
  output = await runPlaywright(dir, appUrl, results)

  // A run of its own, so no other spec's page can start the browser.
  noBrowserDir = await mkdtemp(path.join(tmpdir(), 'otto-download-no-browser-'))
  layOut(noBrowserDir, noBrowserConfig(noBrowserDir), NO_BROWSER_SPECS)
  noBrowserOutput = await runPlaywright(noBrowserDir, appUrl, noBrowserResults)
}, 240_000)

afterAll(async () => {
  delete process.env.VIRUS_SCANNER
  resetVirusScannerForTests()
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  for (const runDir of [dir, noBrowserDir]) {
    if (!runDir) continue
    // Remove the link itself first, never recursing through it into the
    // app's real node_modules, then the folder.
    await unlink(path.join(runDir, 'node_modules')).catch(() => {})
    await rm(runDir, { recursive: true, force: true }).catch(() => {})
  }
})

const result = (title: string) => {
  const r = results.get(title)
  if (!r) throw new Error(`No result for "${title}":\n` + output)
  return r
}

describe('checking downloaded files in a real run', () => {
  it('opens a downloaded zip and the PDF and XML inside it, after one virus check', async () => {
    const r = result('opens the submission package')
    expect(r.status, output).toBe('passed')
    // Checked once: by the read, which the watcher then leaves alone.
    expect(await stepsOf(r)).toEqual([
      'Checked submission.zip for viruses: clean',
      'Open submission.zip: 2 files: application.pdf, application.xml',
      'Read application.pdf: 1 page, 19 characters',
    ])
  })

  it('fails when an expected file is missing from the zip', () => {
    const r = result('misses a file the package should hold')
    expect(r.status).toBe('failed')
    expect(r.errors.map(e => e.message ?? '').join('\n')).toContain('submission.zip holds a manifest')
  })

  it('checks a file the test downloads and never opens', async () => {
    const r = result('downloads a report it never opens')
    expect(r.status, output).toBe('passed')
    expect(await stepsOf(r)).toEqual(['Checked report.csv for viruses: clean'])
  })

  it('checks downloads from a popup and from a context the test made and closed itself', async () => {
    const r = result('downloads from a popup and from a context it makes itself')
    expect(r.status, output).toBe('passed')
    expect((await stepsOf(r)).sort()).toEqual([
      'Checked report.csv for viruses: clean',
      'Checked summary.txt for viruses: clean',
    ])
  })

  it("checks the files a spec's own setup and teardown hooks download", async () => {
    const r = result('downloads in its own setup and teardown hooks')
    expect(r.status, output).toBe('passed')
    expect((await stepsOf(r)).sort()).toEqual([
      'Checked report.csv for viruses: clean',
      'Checked submission.zip for viruses: clean',
      'Checked summary.txt for viruses: clean',
    ])
  })

  it('checks a download in a sign-in setup step', async () => {
    const r = result('a sign-in step that downloads a file')
    expect(r.status, output).toBe('passed')
    expect(await stepsOf(r)).toEqual(['Checked summary.txt for viruses: clean'])
  })

  it('fails the test naming the file and the virus', async () => {
    const r = result('downloads the virus test file')
    if (DEFENDER_TAKES_EICAR) {
      expect(await stepsOf(r)).not.toContain('Checked tool.com for viruses: clean')
      return
    }
    expect(r.status).toBe('failed')
    expect(r.errors.map(e => e.message ?? '').join('\n')).toContain('tool.com has a virus (Eicar-Test-Signature), so it was not opened.')
    expect(await stepsOf(r)).toEqual(['!Checked tool.com for viruses: found Eicar-Test-Signature'])
  })

  it('sent every downloaded file through the scan route, and the package once per test that read it', () => {
    // The package three times, the report three times, the summary three
    // times and the tool once; on Windows the tool only if Defender left it.
    if (DEFENDER_TAKES_EICAR) expect([9, 10]).toContain(scans)
    else expect(scans).toBe(10)
  })
})

describe('a spec whose tests only call an API, in a real run', () => {
  it('runs with the watcher added and starts no browser', () => {
    // The watcher really is in the spec, so passing isn't for lack of it.
    expect(fs.readFileSync(path.join(noBrowserDir, 'tests', 'api.spec.ts'), 'utf8')).toContain('watchDownloads()')
    const r = noBrowserResults.get('calls the API without a browser')
    expect(r?.status, noBrowserOutput).toBe('passed')
  })

  it('fails a spec that asks for a page in the same run, so no browser could have started', () => {
    const r = noBrowserResults.get('asks for a page')
    expect(r?.status, noBrowserOutput).toBe('failed')
    expect(r?.errors.map(e => e.message ?? '').join('\n'), noBrowserOutput).toContain('browserType.launch')
  })
})
