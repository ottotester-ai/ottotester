/**
 * The `tests/downloads.ts` helper: the virus check on every downloaded
 * file, and `readZip` / `readPdfText`. Tested as emitted:
 * `DOWNLOAD_HELPER_SOURCE` is written to a file and imported, as the
 * number helper's test does, so a fault in the escaping of the template
 * literal shows up here and not in a customer's run.
 *
 * The server's scan route is a stand-in `fetch`. The route itself is
 * tested in `routes/runtime/__tests__/scan.test.ts`, and the two together
 * in a real Playwright run in `downloadHelper.realRun.test.ts`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { strToU8, zipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import JSZip from 'jszip'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { DOWNLOAD_CHECK_LIMIT_ENV, DOWNLOAD_HELPER_SOURCE, downloadCheckLimitBytes } from '../runtime.js'

/** Playwright's test, reduced to what the helper uses. Outside a test,
 * info() throws as the real one does, so by default the helper adds no
 * steps. Steps are recorded by title, with the failure if any, and the
 * hooks watchDownloads() adds are kept so a test can run them. */
const playwright = vi.hoisted(() => ({
  inTest: false,
  steps: [] as Array<{ title: string; failure?: unknown }>,
  beforeAll: [] as Array<(args: unknown) => Promise<void>>,
  afterEach: [] as Array<() => Promise<void>>,
  afterAll: [] as Array<() => Promise<void>>,
}))
vi.mock('@playwright/test', () => ({
  test: {
    info: () => {
      if (!playwright.inTest) throw new Error('test.info() can only be called while test is running')
      return {}
    },
    step: async (title: string, body: () => Promise<void>) => {
      try {
        await body()
        playwright.steps.push({ title })
      } catch (failure) {
        playwright.steps.push({ title, failure })
        throw failure
      }
    },
    beforeAll: (fn: (args: unknown) => Promise<void>) => { playwright.beforeAll.push(fn) },
    afterEach: (fn: () => Promise<void>) => { playwright.afterEach.push(fn) },
    afterAll: (fn: () => Promise<void>) => { playwright.afterAll.push(fn) },
  },
}))

const here = path.dirname(fileURLToPath(import.meta.url))
const generatedPath = path.join(here, '__generated_download_helper.ts')
const smallLimitsPath = path.join(here, '__generated_download_helper_small.ts')

type Source = unknown
interface Helper {
  readZip(source: Source, name?: string): Promise<Record<string, Uint8Array>>
  readPdfText(source: Source, name?: string): Promise<string>
  watchDownloads(): void
  checkDownloads(): void
}
let helper: Helper
/** The same helper with its zip limits cut to 1 MB and 5 files, so the
 * limits can be passed without building 200 MB in a unit test. */
let small: Helper

/** The scan route's stand-in. Each call records the request and answers
 * with the next reply, clean by default. */
let scans: Array<{ url: string; auth: string | null; bytes: Uint8Array }>
let reply: () => Response
const clean = () => new Response(JSON.stringify({ verdict: 'clean' }), { status: 200 })
const infected = () => new Response(JSON.stringify({ verdict: 'infected', signatures: ['Eicar-Test-Signature'] }), { status: 200 })

let dir: string

beforeAll(async () => {
  fs.writeFileSync(generatedPath, DOWNLOAD_HELPER_SOURCE, 'utf-8')
  helper = await import(pathToFileURL(generatedPath).href)
  const cut = DOWNLOAD_HELPER_SOURCE
    .replace('const MAX_UNPACKED_BYTES = 200 * 1024 * 1024', 'const MAX_UNPACKED_BYTES = 1024 * 1024')
    .replace('const MAX_ZIP_FILES = 10000', 'const MAX_ZIP_FILES = 5')
    .replace('const SCAN_TIME_LIMIT_MS = 60 * 1000', 'const SCAN_TIME_LIMIT_MS = 1000')
  expect(cut.match(/MAX_UNPACKED_BYTES = 1024 \* 1024|MAX_ZIP_FILES = 5|SCAN_TIME_LIMIT_MS = 1000/g)).toHaveLength(3)
  fs.writeFileSync(smallLimitsPath, cut, 'utf-8')
  small = await import(pathToFileURL(smallLimitsPath).href)
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-download-helper-'))
})

afterAll(() => {
  fs.rmSync(generatedPath, { force: true })
  fs.rmSync(smallLimitsPath, { force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  playwright.inTest = false
  playwright.steps.length = 0
  scans = []
  reply = clean
  vi.stubEnv('OTTOTESTER_BACKEND_URL', 'http://otto.test/')
  vi.stubEnv('OTTOTESTER_RUN_ID', 'run-1')
  vi.stubEnv('OTTOTESTER_RUN_TOKEN', 'a'.repeat(64))
  vi.stubEnv(DOWNLOAD_CHECK_LIMIT_ENV, '')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
    scans.push({ url, auth: init.headers.Authorization ?? null, bytes: init.body })
    return reply()
  }))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

/** Write bytes to a fresh file in the temp folder and return its path. */
let fileCount = 0
function saved(bytes: Uint8Array, name = 'file.bin'): string {
  const sub = path.join(dir, String(fileCount++))
  fs.mkdirSync(sub)
  const p = path.join(sub, name)
  fs.writeFileSync(p, bytes)
  return p
}

/** A Playwright download, as far as the helpers use one. */
function download(filePath: string | Promise<string>, suggested: string) {
  return { path: async () => filePath, suggestedFilename: () => suggested }
}

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf-8')

async function pdfWith(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const lines of pages) {
    const page = doc.addPage([400, 400])
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 350 - i * 20, size: 12, font }))
  }
  return doc.save()
}

/** A zip of the given files in order, built one file at a time, so it
 * can hold names an object of files can't: the same path twice, or
 * `__proto__`. */
function zipOf(entries: Array<[string, string]>): Uint8Array {
  const parts: Uint8Array[] = []
  const zip = new Zip((err, chunk) => {
    if (err) throw err
    parts.push(chunk)
  })
  for (const [name, body] of entries) {
    const file = new ZipPassThrough(name)
    zip.add(file)
    file.push(strToU8(body), true)
  }
  zip.end()
  return Buffer.concat(parts)
}

describe('readZip', () => {
  it('returns every file by its path inside the zip, leaving folders out', async () => {
    const zip = zipSync({
      'application.pdf': strToU8('%PDF-1.7 pretend'),
      'data/': new Uint8Array(0),
      'data/application.xml': strToU8('<application id="42"/>'),
      'empty.txt': new Uint8Array(0),
    })
    const files = await helper.readZip(saved(zip, 'submission.zip'))
    expect(Object.keys(files).sort()).toEqual(['application.pdf', 'data/application.xml', 'empty.txt'])
    expect(text(files['data/application.xml'])).toBe('<application id="42"/>')
    expect(files['empty.txt']).toHaveLength(0)
  })

  it('reads zips from other makers, including ones that write sizes after the data', async () => {
    const jszip = new JSZip()
    jszip.file('manifest.txt', 'three files')
    const fromJsZip = await jszip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', streamFiles: true })
    expect(text((await helper.readZip(fromJsZip, 'a.zip'))['manifest.txt'])).toBe('three files')

    const parts: Uint8Array[] = []
    const streamed = new Zip((err, chunk) => { if (err) throw err; parts.push(chunk) })
    const entry = new ZipDeflate('report.csv', { level: 6 })
    streamed.add(entry)
    entry.push(strToU8('a,b\n1,2\n'), true)
    streamed.end()
    expect(text((await helper.readZip(Buffer.concat(parts), 'b.zip'))['report.csv'])).toBe('a,b\n1,2\n')
  })

  it('returns no files for an empty zip', async () => {
    expect(Object.keys(await helper.readZip(zipSync({}), 'empty.zip'))).toEqual([])
  })

  it('keeps a file named __proto__ as an ordinary file', async () => {
    const files = await helper.readZip(zipOf([['__proto__', 'x']]), 'odd.zip')
    expect(Object.keys(files)).toEqual(['__proto__'])
    expect(Object.getPrototypeOf(files)).toBeNull()
  })

  it('fails naming the file when it is not a zip', async () => {
    await expect(helper.readZip(saved(strToU8('just text'), 'notes.zip'))).rejects.toThrow("notes.zip isn't a zip file.")
  })

  it('fails naming a path the zip holds twice', async () => {
    await expect(helper.readZip(zipOf([['form.pdf', 'first'], ['form.pdf', 'second']]), 'twice.zip'))
      .rejects.toThrow('twice.zip holds form.pdf more than once')
  })

  it('stops a zip that unpacks past the limit, counting what it unpacks, not what the zip claims', async () => {
    const bomb = zipSync({ 'zeros.bin': new Uint8Array(8 * 1024 * 1024) }, { level: 9 })
    await expect(small.readZip(bomb, 'bomb.zip')).rejects.toThrow('bomb.zip unpacks to more than 200 MB, too much to open.')
    // The same zip, claiming its file is one byte unpacked, in both the
    // file's own header and the zip's list of files.
    const lying = Buffer.from(bomb)
    lying.writeUInt32LE(1, 22)
    const central = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    lying.writeUInt32LE(1, central + 24)
    await expect(small.readZip(lying, 'lying.zip')).rejects.toThrow('unpacks to more than 200 MB')
    // Just under the limit opens.
    const fits = zipSync({ 'zeros.bin': new Uint8Array(1024 * 1024) }, { level: 9 })
    expect((await small.readZip(fits, 'fits.zip'))['zeros.bin']).toHaveLength(1024 * 1024)
  })

  it('stops a zip that holds more files than the limit', async () => {
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, strToU8('x')]))
    await expect(small.readZip(zipSync(files), 'many.zip')).rejects.toThrow('many.zip holds more than 5 files, too many to open.')
    delete files['f5.txt']
    expect(Object.keys(await small.readZip(zipSync(files), 'five.zip'))).toHaveLength(5)
  })

  it('says a zip cut short could not be unpacked', async () => {
    const zip = zipSync({ 'big.txt': strToU8('x'.repeat(50_000)) }, { level: 0 })
    await expect(helper.readZip(zip.subarray(0, 20_000), 'cut.zip')).rejects.toThrow("cut.zip couldn't be unpacked")
  })

  it('keeps the limits the issue sets in the shipped source', () => {
    expect(DOWNLOAD_HELPER_SOURCE).toContain('const MAX_UNPACKED_BYTES = 200 * 1024 * 1024')
    expect(DOWNLOAD_HELPER_SOURCE).toContain('const MAX_ZIP_FILES = 10000')
  })

  it('writes nothing to disk, so a path in a zip can never land outside a folder', async () => {
    const files = await helper.readZip(zipSync({ '../../escape.txt': strToU8('x') }), 'paths.zip')
    expect(Object.keys(files)).toEqual(['../../escape.txt'])
    // The helper reads from disk and never writes to it.
    expect(DOWNLOAD_HELPER_SOURCE).toContain("import { readFile, stat } from 'node:fs/promises'")
    expect(DOWNLOAD_HELPER_SOURCE).not.toMatch(/writeFile|createWriteStream|mkdir|from 'node:fs'|from 'fs'/)
  })
})

describe('readPdfText', () => {
  it('returns every page, joined, with spaces and line breaks run together', async () => {
    const pdf = await pdfWith([['Applicant:   Jane   Doe', 'Case 42'], ['Signed by Jane Doe']])
    const got = await helper.readPdfText(saved(pdf, 'application.pdf'))
    expect(got).toMatch(/^Applicant: Jane Doe Case 42 Signed by Jane Doe$/)
  })

  it('fails naming the file when the PDF has no readable text', async () => {
    const doc = await PDFDocument.create()
    doc.addPage([200, 200]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 })
    await expect(helper.readPdfText(await doc.save(), 'scan.pdf'))
      .rejects.toThrow('scan.pdf has no readable text. It may be a scanned image.')
  })

  it('fails naming the file when it is not a PDF', async () => {
    await expect(helper.readPdfText(strToU8('hello'), 'note.pdf')).rejects.toThrow("note.pdf couldn't be read as a PDF")
  })
})

describe('naming the file', () => {
  it('names a download by its suggested file name, since its own path is a random name', async () => {
    playwright.inTest = true
    const zip = zipSync({ 'a.txt': strToU8('a') })
    await helper.readZip(download(saved(zip, '7c3a9e01-guid'), 'submission.zip'))
    expect(playwright.steps.map(s => s.title)).toEqual([
      'Checked submission.zip for viruses: clean',
      'Open submission.zip: 1 file: a.txt',
    ])
  })

  it('names a path by its file name', async () => {
    playwright.inTest = true
    await helper.readZip(saved(zipSync({}), 'empty.zip'))
    expect(playwright.steps.map(s => s.title)).toContain('Open empty.zip: no files')
  })

  it('requires a name with bytes', async () => {
    await expect(helper.readZip(zipSync({}))).rejects.toThrow('readZip needs the file name with the bytes')
    await expect(helper.readPdfText(new Uint8Array([1]))).rejects.toThrow('readPdfText needs the file name with the bytes')
  })
})

describe('what the report shows', () => {
  it('lists at most 10 file names for a zip, and how many more there are', async () => {
    playwright.inTest = true
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`page-${String(i + 1).padStart(2, '0')}.txt`, strToU8('x')]))
    await helper.readZip(zipSync(files), 'pages.zip')
    expect(playwright.steps.at(-1)!.title).toBe(
      'Open pages.zip: 12 files: page-01.txt, page-02.txt, page-03.txt, page-04.txt, page-05.txt, ' +
      'page-06.txt, page-07.txt, page-08.txt, page-09.txt, page-10.txt, and 2 more',
    )
  })

  it("shows a PDF's pages and characters, never its text or a folder path", async () => {
    playwright.inTest = true
    const file = saved(await pdfWith([['Secret applicant data'], ['More']]), 'application.pdf')
    await helper.readPdfText(file)
    const titles = playwright.steps.map(s => s.title)
    expect(titles).toEqual(['Checked application.pdf for viruses: clean', 'Read application.pdf: 2 pages, 26 characters'])
    for (const title of titles) {
      expect(title).not.toContain('Secret')
      expect(title).not.toContain(path.dirname(file))
    }
  })
})

describe('the virus check before a read', () => {
  it('sends the file to the run\'s scan route with the run token, once per file', async () => {
    const zip = zipSync({ 'a.txt': strToU8('a') })
    const file = saved(zip, 'a.zip')
    await helper.readZip(file)
    await helper.readZip(download(file, 'a.zip'))
    expect(scans).toHaveLength(1)
    expect(scans[0].url).toBe('http://otto.test/api/runtime/runs/run-1/scan')
    expect(scans[0].auth).toBe('Bearer ' + 'a'.repeat(64))
    expect(Buffer.from(scans[0].bytes).equals(Buffer.from(zip))).toBe(true)
  })

  it('does not send a file again that came out of a zip that was checked', async () => {
    const zip = zipSync({ 'application.pdf': await pdfWith([['Hello']]) })
    const files = await helper.readZip(zip, 'submission.zip')
    expect(await helper.readPdfText(files['application.pdf'], 'application.pdf')).toBe('Hello')
    expect(scans).toHaveLength(1)
  })

  it('fails naming the file and the virus, and never opens it', async () => {
    reply = infected
    playwright.inTest = true
    await expect(helper.readZip(saved(strToU8('not even a zip'), 'evil.zip')))
      .rejects.toThrow('evil.zip has a virus (Eicar-Test-Signature), so it was not opened.')
    expect(playwright.steps).toEqual([
      expect.objectContaining({ title: 'Checked evil.zip for viruses: found Eicar-Test-Signature', failure: expect.any(Error) }),
    ])
  })

  it("fails saying the file couldn't be checked when the scanner is down", async () => {
    reply = () => new Response(JSON.stringify({ error: 'scanner-unavailable', message: 'down' }), { status: 503 })
    await expect(helper.readPdfText(strToU8('%PDF'), 'form.pdf'))
      .rejects.toThrow("form.pdf couldn't be checked for viruses, so it was not opened. The virus scanner is not available.")
  })

  it("fails saying the file couldn't be checked when the server doesn't answer", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    await expect(helper.readZip(zipSync({}), 'a.zip')).rejects.toThrow("a.zip couldn't be checked for viruses, so it was not opened. The OttoTester server did not answer.")
  })

  it("fails saying the file couldn't be checked when the server takes it and never answers", async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    })))
    const started = Date.now()
    await expect(small.readZip(zipSync({}), 'slow.zip'))
      .rejects.toThrow("slow.zip couldn't be checked for viruses, so it was not opened. The OttoTester server did not answer within 1 second.")
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(DOWNLOAD_HELPER_SOURCE).toContain('const SCAN_TIME_LIMIT_MS = 60 * 1000')
  })

  it("fails saying the file couldn't be checked outside an OttoTester run", async () => {
    vi.stubEnv('OTTOTESTER_RUN_TOKEN', '')
    await expect(helper.readZip(zipSync({}), 'a.zip')).rejects.toThrow('This test is not running inside an OttoTester run.')
    expect(scans).toHaveLength(0)
  })

  it('fails saying the file is too large when the server refuses it', async () => {
    reply = () => new Response(JSON.stringify({ error: 'too-large', message: 'too large' }), { status: 413 })
    await expect(helper.readZip(zipSync({}), 'big.zip')).rejects.toThrow('big.zip is too large to check for viruses, so it was not opened.')
  })

  it('refuses a file over the run\'s limit without reading or sending it', async () => {
    vi.stubEnv(DOWNLOAD_CHECK_LIMIT_ENV, '10')
    await expect(helper.readZip(saved(new Uint8Array(11), 'big.zip'))).rejects.toThrow('big.zip is too large to check')
    expect(scans).toHaveLength(0)
  })
})

/** A browser, a context and pages, as far as the watcher uses them. */
function fakeBrowser() {
  class FakePage extends EventEmitter {
    constructor(private readonly owner: FakeContext) { super() }
    context() { return this.owner }
    download(file: string | undefined, name: string) {
      const d = { path: async () => { if (file === undefined) throw new Error('download canceled'); return file }, suggestedFilename: () => name }
      this.emit('download', d)
    }
  }
  class FakeContext extends EventEmitter {
    open: FakePage[] = []
    closedAfter: number[] = []
    pages() { return this.open }
    newPage() {
      const page = new FakePage(this)
      this.open.push(page)
      this.emit('page', page)
      return page
    }
    async close() { this.closedAfter.push(scans.length) }
  }
  const browser = {
    async newContext() { return new FakeContext() },
    async newPage() { return (await browser.newContext()).newPage() },
  }
  const original = { newContext: browser.newContext, newPage: browser.newPage }
  return { browser, original }
}

/** Playwright's playwright object, as far as the watcher uses it: each
 * browser kind's launch and connect hand back the given browser and count
 * the starts. */
function fakePlaywright(browser: ReturnType<typeof fakeBrowser>['browser']) {
  const starts = { count: 0 }
  const kind = () => ({
    async launch() { starts.count += 1; return browser },
    async connect() { starts.count += 1; return browser },
  })
  const kinds = { chromium: kind(), firefox: kind(), webkit: kind() }
  const original = { launch: kinds.chromium.launch, connect: kinds.chromium.connect }
  return { kinds, starts, original }
}

describe('watchDownloads and checkDownloads', () => {
  /** Register the hooks as a spec does, then run one test's worth of them
   * in Playwright's order: the file's beforeAll, the browser start when the
   * test first asks for it (Playwright's browser fixture calls launch), the
   * test's own context, which Playwright opens through browser.newContext,
   * then the test, its afterEach and the file's afterAll.
   *
   * With 'an earlier file', a spec file before this one in the same test
   * process started the browser, so this file's tests reuse it and nothing
   * starts it again. */
  async function runTest(
    body: (b: ReturnType<typeof fakeBrowser> & { context: any; page: any }) => Promise<void>,
    startedBy: 'this file' | 'an earlier file' = 'this file',
  ) {
    playwright.beforeAll.length = 0
    playwright.afterEach.length = 0
    playwright.afterAll.length = 0
    helper.watchDownloads()
    helper.checkDownloads()
    const b = fakeBrowser()
    const p = fakePlaywright(b.browser)
    playwright.inTest = true
    if (startedBy === 'an earlier file') {
      await playwright.beforeAll[0]({ playwright: p.kinds })
      await p.kinds.chromium.launch()
      await playwright.afterAll[0]()
    }
    await playwright.beforeAll[0]({ playwright: p.kinds })
    const browser = startedBy === 'this file' ? await p.kinds.chromium.launch() : b.browser
    const context = await browser.newContext()
    const page = context.newPage()
    await body({ ...b, context, page })
    let failure: unknown
    try { await playwright.afterEach[0]() } catch (err) { failure = err }
    await playwright.afterAll[0]()
    return { ...b, playwright: p, context, page, failure }
  }

  it('adds one hook to start watching, and the check and the clean-up as the last ones', () => {
    playwright.beforeAll.length = 0
    playwright.afterEach.length = 0
    playwright.afterAll.length = 0
    helper.watchDownloads()
    expect([playwright.beforeAll.length, playwright.afterEach.length, playwright.afterAll.length]).toEqual([1, 0, 0])
    helper.checkDownloads()
    expect([playwright.beforeAll.length, playwright.afterEach.length, playwright.afterAll.length]).toEqual([1, 1, 1])
  })

  it('checks a file the test downloads and never opens', async () => {
    const file = saved(strToU8('a,b'), 'guid-1')
    const { failure } = await runTest(async ({ page }) => page.download(file, 'report.csv'))
    expect(failure).toBeUndefined()
    expect(scans).toHaveLength(1)
    expect(playwright.steps.map(s => s.title)).toEqual(['Checked report.csv for viruses: clean'])
  })

  it('checks downloads from a new tab, a popup and a context the test made itself', async () => {
    const { failure } = await runTest(async ({ browser, context }) => {
      context.newPage().download(saved(strToU8('1'), 'g'), 'tab.csv')
      const own = await browser.newContext()
      own.newPage().download(saved(strToU8('2'), 'g'), 'own-context.csv')
      ;(await browser.newPage()).download(saved(strToU8('3'), 'g'), 'new-page.csv')
    })
    expect(failure).toBeUndefined()
    expect(playwright.steps.map(s => s.title).sort()).toEqual([
      'Checked new-page.csv for viruses: clean',
      'Checked own-context.csv for viruses: clean',
      'Checked tab.csv for viruses: clean',
    ])
  })

  it('fails the test naming the file and the virus', async () => {
    reply = infected
    const { failure } = await runTest(async ({ page }) => page.download(saved(strToU8('x'), 'g'), 'eicar.com'))
    expect((failure as Error).message).toBe('eicar.com has a virus (Eicar-Test-Signature), so it was not opened.')
    expect(playwright.steps).toEqual([
      expect.objectContaining({ title: 'Checked eicar.com for viruses: found Eicar-Test-Signature', failure: expect.any(Error) }),
    ])
  })

  it("fails the test when a file is too large or couldn't be checked", async () => {
    vi.stubEnv(DOWNLOAD_CHECK_LIMIT_ENV, '2')
    const { failure } = await runTest(async ({ page }) => page.download(saved(strToU8('large'), 'g'), 'big.iso'))
    expect((failure as Error).message).toBe('big.iso is too large to check for viruses, so it was not opened.')
  })

  it('skips a download that failed or was canceled', async () => {
    const { failure } = await runTest(async ({ page }) => page.download(undefined, 'cancelled.pdf'))
    expect(failure).toBeUndefined()
    expect(scans).toHaveLength(0)
    expect(playwright.steps).toEqual([])
  })

  it('does not check or report again a file a read already checked', async () => {
    const zip = saved(zipSync({ 'a.txt': strToU8('a') }), 'guid-2')
    const { failure } = await runTest(async ({ page }) => {
      page.download(zip, 'submission.zip')
      await helper.readZip(download(zip, 'submission.zip'))
    })
    expect(failure).toBeUndefined()
    expect(scans).toHaveLength(1)
    expect(playwright.steps.map(s => s.title)).toEqual([
      'Checked submission.zip for viruses: clean',
      'Open submission.zip: 1 file: a.txt',
    ])
  })

  it('makes a context the test closes wait for its checks, and gives the browser back as it was', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    reply = clean
    vi.stubGlobal('fetch', vi.fn(async () => { await held; scans.push({ url: '', auth: null, bytes: new Uint8Array() }); return clean() }))
    const { browser, original } = await runTest(async ({ browser }) => {
      const own = await browser.newContext()
      own.newPage().download(saved(strToU8('1'), 'g'), 'slow.csv')
      const closing = own.close()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(own.closedAfter).toEqual([])
      release()
      await closing
      expect(own.closedAfter).toEqual([1])
    })
    expect(browser.newContext).toBe(original.newContext)
    expect(browser.newPage).toBe(original.newPage)
  })

  it('starts no browser for a spec whose tests never ask for one', async () => {
    playwright.beforeAll.length = 0
    playwright.afterEach.length = 0
    playwright.afterAll.length = 0
    helper.watchDownloads()
    helper.checkDownloads()
    const p = fakePlaywright(fakeBrowser().browser)
    playwright.inTest = true
    await playwright.beforeAll[0]({ playwright: p.kinds })
    await playwright.afterEach[0]()
    await playwright.afterAll[0]()
    expect(p.starts.count).toBe(0)
    expect(scans).toHaveLength(0)
  })

  it('checks downloads in a browser an earlier spec file started', async () => {
    const { failure } = await runTest(async ({ browser, page }) => {
      page.download(saved(strToU8('1'), 'g'), 'report.csv')
      const own = await browser.newContext()
      own.newPage().download(saved(strToU8('2'), 'g'), 'own-context.csv')
    }, 'an earlier file')
    expect(failure).toBeUndefined()
    expect(playwright.steps.map(s => s.title).sort()).toEqual([
      'Checked own-context.csv for viruses: clean',
      'Checked report.csv for viruses: clean',
    ])
  })

  it('watches a browser Playwright connects to, as well as one it launches', async () => {
    playwright.beforeAll.length = 0
    playwright.afterEach.length = 0
    playwright.afterAll.length = 0
    helper.watchDownloads()
    helper.checkDownloads()
    const b = fakeBrowser()
    const p = fakePlaywright(b.browser)
    playwright.inTest = true
    await playwright.beforeAll[0]({ playwright: p.kinds })
    const browser = await p.kinds.webkit.connect()
    ;(await browser.newContext()).newPage().download(saved(strToU8('1'), 'g'), 'remote.csv')
    await playwright.afterEach[0]()
    await playwright.afterAll[0]()
    expect(playwright.steps.map(s => s.title)).toEqual(['Checked remote.csv for viruses: clean'])
  })

  it('gives the browser kinds back as they were', async () => {
    const { playwright: p } = await runTest(async () => {})
    expect(p.kinds.chromium.launch).toBe(p.original.launch)
    expect(p.kinds.chromium.connect).toBe(p.original.connect)
  })
})

describe('packages', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(here, '../../../../package.json'), 'utf-8')) as {
    name: string
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }

  it('ships fflate and unpdf with the server, not only in development', () => {
    expect(pkg.name).toBe('@ottotester/server')
    for (const name of ['fflate', 'unpdf']) {
      expect(pkg.dependencies?.[name], name).toBeDefined()
      expect(pkg.devDependencies?.[name], name).toBeUndefined()
    }
  })

  it('imports only packages the released image installs', () => {
    // The production image installs `dependencies` only, so a package
    // from anywhere else resolves in development and fails there.
    const specifiers = [...DOWNLOAD_HELPER_SOURCE.matchAll(/(?:from|import\()\s*'([^']+)'/g)].map(m => m[1])
    expect(specifiers.length).toBeGreaterThan(0)
    for (const spec of specifiers) {
      if (spec.startsWith('node:')) continue
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      expect(pkg.dependencies?.[name], spec).toBeDefined()
    }
  })
})

describe('the run folder', () => {
  it('gets the helper file from both writers: the generation scaffold, and the replay and heal seam', () => {
    // The executor adds the watcher's import to every spec, so a run folder
    // without the file runs no tests. The replay seam's write is tested in
    // scriptWriter.helpers.test.ts; the generation scaffold sits inside the
    // orchestrator's run, which no unit test drives, so its source is read.
    const write = /writeFileSync\(path\.join\(runDir, 'tests', 'downloads\.ts'\), DOWNLOAD_HELPER_SOURCE\)/
    for (const writer of ['../../pipeline/orchestrator.ts', '../../pipeline/runArtifacts.ts']) {
      expect(fs.readFileSync(path.resolve(here, writer), 'utf-8'), writer).toMatch(write)
    }
  })
})

describe('the type check a generated spec goes through', () => {
  const runDirs: string[] = []
  afterAll(() => {
    for (const runDir of runDirs) {
      // Remove the node_modules link first, so deleting the folder can
      // never reach into the server's own node_modules through it.
      try { fs.unlinkSync(path.join(runDir, 'node_modules')) } catch { /* no link */ }
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('passes a spec that downloads a zip and reads the PDF inside it, and the helper file itself', async () => {
    const { typeCheckSpec } = await import('@server/infrastructure/playwright/typeCheck.js')
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'typecheck-downloads-'))
    runDirs.push(runDir)
    fs.mkdirSync(path.join(runDir, 'tests', 'forms'), { recursive: true })
    fs.writeFileSync(path.join(runDir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
    fs.writeFileSync(path.join(runDir, 'tests', 'forms', 'submit.spec.ts'), [
      "import { test, expect } from '@playwright/test'",
      "import { readZip, readPdfText } from '../downloads'",
      "test('Submit an application', async ({ page }) => {",
      "  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download' }).click()])",
      '  const files = await readZip(download)',
      "  expect(Object.keys(files), 'submission.zip holds the form').toContain('application.pdf')",
      "  expect(await readPdfText(files['application.pdf'], 'application.pdf'), 'application.pdf shows the applicant').toContain('Jane Doe')",
      "  expect(await readPdfText(await download.path()), 'the path works too').not.toBe('')",
      '})',
      '',
    ].join('\n'))
    const spec = await typeCheckSpec(runDir, 'tests/forms/submit.spec.ts')
    expect(spec.diagnostics).toEqual([])
    const helperFile = await typeCheckSpec(runDir, 'tests/downloads.ts')
    expect(helperFile.diagnostics).toEqual([])
  }, 120_000)
})

describe('downloadCheckLimitBytes', () => {
  it('reads MAX_DOWNLOAD_CHECK_MB, defaulting to 25 MB', () => {
    expect(downloadCheckLimitBytes({})).toBe(25 * 1024 * 1024)
    expect(downloadCheckLimitBytes({ MAX_DOWNLOAD_CHECK_MB: '100' })).toBe(100 * 1024 * 1024)
    expect(downloadCheckLimitBytes({ MAX_DOWNLOAD_CHECK_MB: ' 0.5 ' })).toBe(512 * 1024)
    for (const bad of ['', 'lots', '0', '-3']) {
      expect(downloadCheckLimitBytes({ MAX_DOWNLOAD_CHECK_MB: bad })).toBe(25 * 1024 * 1024)
    }
  })
})
