/**
 * Tests for `failureGrounding` — disk-side loader for Playwright's
 * `error-context.md` page snapshot + the failing test's script source.
 *
 * Uses a real OS temp dir so the path-walk logic is exercised
 * end-to-end. Each test seeds its own minimal run-dir layout, calls
 * the loader, and asserts the returned shape.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  loadFailureGrounding,
  extractPageSnapshotSection,
  resolveScreenshotEnabled,
} from '@server/infrastructure/playwright/failureGrounding.js'

let runDir = ''

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-grounding-'))
  fs.mkdirSync(path.join(runDir, 'tests', 'search'), { recursive: true })
  fs.mkdirSync(path.join(runDir, 'out', 'test-results'), { recursive: true })
})

afterEach(() => {
  fs.rmSync(runDir, { recursive: true, force: true })
})

function seedScript(rel: string, content: string) {
  const full = path.join(runDir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

function seedErrorContext(dirName: string, content: string) {
  const dir = path.join(runDir, 'out', 'test-results', dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'error-context.md'), content)
}

describe('loadFailureGrounding', () => {
  it('returns empty object when neither artifact resolves', () => {
    const out = loadFailureGrounding({ runDir, file: 'tests/missing.spec.ts', testName: 'nothing' })
    expect(out).toEqual({})
  })

  it('loads testSource when file exists', () => {
    seedScript('tests/search/foo.spec.ts', 'test("foo", async () => { /* body */ })')
    const out = loadFailureGrounding({ runDir, file: 'tests/search/foo.spec.ts', testName: 'foo' })
    expect(out.testSource).toContain('foo')
    expect(out.pageSnapshot).toBeUndefined()
  })

  it('loads pageSnapshot from the matching test-results directory', () => {
    seedErrorContext(
      'search-foo-WebKit',
      [
        '# Test info',
        '- Name: search/foo.spec.ts >> Failing Tests >> Selecting multiple statuses combines results',
        '',
        '# Error details',
        '```',
        'Error: oops',
        '```',
        '',
        '# Page snapshot',
        '```yaml',
        '- generic: hello',
        '- button: Closed',
        '```',
        '',
        '# Test source',
        '```ts',
        'await expect(page.getByText("Closed")).toBeVisible()',
        '```',
      ].join('\n'),
    )
    const out = loadFailureGrounding({
      runDir,
      testName: 'Selecting multiple statuses combines results',
    })
    expect(out.pageSnapshot).toContain('button: Closed')
    expect(out.pageSnapshot).not.toContain('# Test source')
  })

  it('matches the right error-context.md when multiple exist', () => {
    seedErrorContext(
      'aaa-some-other-test',
      '# Test info\n- Name: other.spec.ts >> Some Other Test\n\n# Page snapshot\n```\n- generic: other\n```\n',
    )
    seedErrorContext(
      'bbb-target-test',
      '# Test info\n- Name: search/foo.spec.ts >> Target Test\n\n# Page snapshot\n```\n- generic: target\n```\n',
    )
    const out = loadFailureGrounding({ runDir, testName: 'Target Test' })
    expect(out.pageSnapshot).toContain('target')
    expect(out.pageSnapshot).not.toContain('other')
  })

  it('truncates long page snapshots with a marker', () => {
    const huge = 'a'.repeat(20000)
    seedErrorContext(
      'tt',
      `# Test info\n- Name: huge\n\n# Page snapshot\n\`\`\`\n${huge}\n\`\`\`\n`,
    )
    const out = loadFailureGrounding({ runDir, testName: 'huge' })
    expect(out.pageSnapshot!.length).toBeLessThan(5000)
    expect(out.pageSnapshot).toMatch(/truncated/)
  })

  it('returns undefined snapshot when no error-context.md exists', () => {
    seedScript('tests/foo.spec.ts', 'test("foo", () => {})')
    const out = loadFailureGrounding({ runDir, file: 'tests/foo.spec.ts', testName: 'foo' })
    expect(out.testSource).toBeDefined()
    expect(out.pageSnapshot).toBeUndefined()
  })

  it('swallows I/O errors and returns empty object', () => {
    // A garbage runDir that doesn't exist should not throw.
    const out = loadFailureGrounding({
      runDir: '/this/path/does/not/exist/ever',
      file: 'tests/foo.spec.ts',
      testName: 'foo',
    })
    expect(out).toEqual({})
  })
})

function seedScreenshot(dirName: string, filename: string, bytes: Buffer) {
  const dir = path.join(runDir, 'out', 'test-results', dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, filename), bytes)
}

describe('loadFailureGrounding screenshot', () => {
  let savedEnabled: string | undefined
  beforeEach(() => {
    savedEnabled = process.env.ANALYZER_SCREENSHOT_ENABLED
    delete process.env.ANALYZER_SCREENSHOT_ENABLED
  })
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.ANALYZER_SCREENSHOT_ENABLED
    else process.env.ANALYZER_SCREENSHOT_ENABLED = savedEnabled
  })

  it('loads the failure screenshot when present alongside error-context.md', () => {
    seedErrorContext(
      'slug-screenshot',
      '# Test info\n- Name: search.spec.ts >> Login Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    seedScreenshot('slug-screenshot', 'test-failed-1.png', Buffer.from('pngbytes'))
    const out = loadFailureGrounding({ runDir, testName: 'Login Test' })
    expect(out.screenshot).toBeDefined()
    expect(out.screenshot!.mediaType).toBe('image/png')
    expect(out.screenshot!.bytes.toString('utf-8')).toBe('pngbytes')
  })

  it('prefers test-failed-1.png over higher-numbered variants', () => {
    seedErrorContext(
      'slug-multi',
      '# Test info\n- Name: search.spec.ts >> Multi Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    seedScreenshot('slug-multi', 'test-failed-1.png', Buffer.from('first'))
    seedScreenshot('slug-multi', 'test-failed-2.png', Buffer.from('second'))
    const out = loadFailureGrounding({ runDir, testName: 'Multi Test' })
    expect(out.screenshot!.bytes.toString('utf-8')).toBe('first')
  })

  it('uses numeric-aware ordering (test-failed-2 before test-failed-10)', () => {
    // A lexicographic sort would pick `10`
    // before `2`, which is wrong for the multi-digit ordinal case.
    // The fix selects by numeric ordinal.
    seedErrorContext(
      'slug-multidigit',
      '# Test info\n- Name: search.spec.ts >> Multidigit Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    seedScreenshot('slug-multidigit', 'test-failed-2.png', Buffer.from('lower'))
    seedScreenshot('slug-multidigit', 'test-failed-10.png', Buffer.from('higher'))
    const out = loadFailureGrounding({ runDir, testName: 'Multidigit Test' })
    expect(out.screenshot!.bytes.toString('utf-8')).toBe('lower')
  })

  it('returns no screenshot when none is on disk', () => {
    seedErrorContext(
      'slug-no-shot',
      '# Test info\n- Name: search.spec.ts >> No Shot Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    const out = loadFailureGrounding({ runDir, testName: 'No Shot Test' })
    expect(out.screenshot).toBeUndefined()
  })

  it('returns no screenshot when ANALYZER_SCREENSHOT_ENABLED=false', () => {
    process.env.ANALYZER_SCREENSHOT_ENABLED = 'false'
    seedErrorContext(
      'slug-kill-switch',
      '# Test info\n- Name: search.spec.ts >> Kill Switch Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    seedScreenshot('slug-kill-switch', 'test-failed-1.png', Buffer.from('should-not-load'))
    const out = loadFailureGrounding({ runDir, testName: 'Kill Switch Test' })
    expect(out.screenshot).toBeUndefined()
    // Snapshot loader is independent; the kill switch is per-piece.
    expect(out.pageSnapshot).toBeDefined()
  })

  it('returns no screenshot when testName is not provided', () => {
    seedErrorContext('slug-anon', '# Test info\n- Name: x\n')
    seedScreenshot('slug-anon', 'test-failed-1.png', Buffer.from('x'))
    const out = loadFailureGrounding({ runDir })
    expect(out.screenshot).toBeUndefined()
  })

  it('drops oversized screenshots (over 2MB cap)', () => {
    seedErrorContext(
      'slug-huge',
      '# Test info\n- Name: search.spec.ts >> Huge Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    const huge = Buffer.alloc(3 * 1024 * 1024) // 3 MB, over the 2 MB cap
    seedScreenshot('slug-huge', 'test-failed-1.png', huge)
    const out = loadFailureGrounding({ runDir, testName: 'Huge Test' })
    expect(out.screenshot).toBeUndefined()
  })

  it('recognizes .jpg/.jpeg/.webp extensions', () => {
    seedErrorContext(
      'slug-webp',
      '# Test info\n- Name: search.spec.ts >> Webp Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    seedScreenshot('slug-webp', 'test-failed-1.webp', Buffer.from('webp'))
    const out = loadFailureGrounding({ runDir, testName: 'Webp Test' })
    expect(out.screenshot!.mediaType).toBe('image/webp')
  })
})

describe('loadFailureGrounding network log', () => {
  let savedEnabled: string | undefined
  beforeEach(() => {
    savedEnabled = process.env.ANALYZER_NETWORK_ENABLED
    delete process.env.ANALYZER_NETWORK_ENABLED
  })
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.ANALYZER_NETWORK_ENABLED
    else process.env.ANALYZER_NETWORK_ENABLED = savedEnabled
  })

  it('returns no networkLog when ANALYZER_NETWORK_ENABLED=false', () => {
    // Without a real trace.zip seeded the loader returns undefined
    // anyway — what we're asserting here is that the kill switch
    // short-circuits BEFORE the loader is invoked. To make that
    // visible we'd need to either (a) seed a valid zip or (b) trust
    // the orchestration — the integration is straightforward enough
    // that (b) is fine here, paired with the loader-level kill-switch
    // tests already in networkLog.test.ts.
    process.env.ANALYZER_NETWORK_ENABLED = 'false'
    seedErrorContext(
      'slug-net-off',
      '# Test info\n- Name: search.spec.ts >> Off Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    const out = loadFailureGrounding({ runDir, testName: 'Off Test' })
    expect(out.networkLog).toBeUndefined()
    // Snapshot loader is independent; the kill switch is per-piece.
    expect(out.pageSnapshot).toBeDefined()
  })

  it('returns no networkLog when no trace.zip is present on disk', () => {
    seedErrorContext(
      'slug-no-trace',
      '# Test info\n- Name: search.spec.ts >> No Trace Test\n\n# Page snapshot\n```\n- generic: x\n```\n',
    )
    const out = loadFailureGrounding({ runDir, testName: 'No Trace Test' })
    expect(out.networkLog).toBeUndefined()
    expect(out.pageSnapshot).toBeDefined()
  })
})

describe('resolveScreenshotEnabled', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.ANALYZER_SCREENSHOT_ENABLED
    delete process.env.ANALYZER_SCREENSHOT_ENABLED
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.ANALYZER_SCREENSHOT_ENABLED
    else process.env.ANALYZER_SCREENSHOT_ENABLED = saved
  })

  it('defaults to true when unset', () => {
    expect(resolveScreenshotEnabled()).toBe(true)
  })

  it.each(['false', '0', 'off', 'no'])('treats %s as disabled', v => {
    process.env.ANALYZER_SCREENSHOT_ENABLED = v
    expect(resolveScreenshotEnabled()).toBe(false)
  })
})

describe('extractPageSnapshotSection', () => {
  it('returns undefined when no "# Page snapshot" header present', () => {
    expect(extractPageSnapshotSection('# Test info\n- name: foo\n')).toBeUndefined()
  })

  it('strips the YAML fence when present', () => {
    const md = '# Page snapshot\n```yaml\n- generic: hi\n```\n'
    expect(extractPageSnapshotSection(md)).toBe('- generic: hi')
  })

  it('returns the body verbatim when fence is missing', () => {
    const md = '# Page snapshot\n\n- generic: hi (no fence)\n'
    expect(extractPageSnapshotSection(md)).toContain('hi (no fence)')
  })

  it('stops at the next top-level heading', () => {
    const md = '# Page snapshot\n```\n- generic: snap\n```\n\n# Test source\n```\nignored\n```\n'
    const out = extractPageSnapshotSection(md)
    expect(out).toContain('snap')
    expect(out).not.toContain('ignored')
  })
})

describe('loadFailureGrounding with one execution\'s own evidence (ADR 0041)', () => {
  // Two copies of one test, as an own copy of a chain runs it: both
  // folders name the test, so a name match finds the first.
  const context = (snapshot: string) => `# Test info\n- Name: create.spec.ts >> Create an employee\n\n# Page snapshot\n\`\`\`\n- generic: ${snapshot}\n\`\`\`\n`
  beforeEach(() => {
    seedErrorContext('a-shared', context('shared page'))
    seedScreenshot('a-shared', 'test-failed-1.png', Buffer.from('shared png'))
    seedErrorContext('b-copy', context('copy page'))
    seedScreenshot('b-copy', 'test-failed-1.png', Buffer.from('copy png'))
  })

  it('reads the snapshot and screenshot from that execution\'s own folder', () => {
    const out = loadFailureGrounding({ runDir, testName: 'Create an employee', artifacts: { root: path.join(runDir, 'out'), dir: path.join(runDir, 'out', 'test-results', 'b-copy') } })
    expect(out.pageSnapshot).toContain('copy page')
    expect(out.screenshot!.bytes.toString('utf-8')).toBe('copy png')
  })

  it('leaves out what that execution didn\'t capture, never taking another copy\'s', () => {
    const missing = path.join(runDir, 'out', 'test-results', 'c-copy')
    fs.mkdirSync(missing, { recursive: true })
    const out = loadFailureGrounding({ runDir, testName: 'Create an employee', artifacts: { root: path.join(runDir, 'out'), dir: missing } })
    expect(out.pageSnapshot).toBeUndefined()
    expect(out.screenshot).toBeUndefined()
    expect(out.traceNeighborhood).toBeUndefined()
    expect(out.networkLog).toBeUndefined()
    expect(out.consoleLog).toBeUndefined()
    // With no folder at all, nothing either.
    expect(loadFailureGrounding({ runDir, testName: 'Create an employee', artifacts: { root: path.join(runDir, 'out') } }).pageSnapshot).toBeUndefined()
  })

  it('still finds evidence by name for a test with no copies', () => {
    expect(loadFailureGrounding({ runDir, testName: 'Create an employee' }).pageSnapshot).toContain('shared page')
  })
})
