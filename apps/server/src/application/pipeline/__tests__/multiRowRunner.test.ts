/**
 * runMultiRowExecution — the "run against all rows" loop.
 *
 * Pins the behavioral core: for an N-row set the loop runs the extra
 * iterations (rows 1..N-1, since row 0 is the main pass), each pinning a
 * DISTINCT `OTTOTESTER_DATA_ROW_INDEX` on the Playwright env so the
 * spec's `readData` returns that row — no spec rewrite, no consumption.
 * `runPlaywright` is mocked; the run dir is a real temp dir.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const hoisted = vi.hoisted(() => ({
  findByTestCaseIds: vi.fn<(...a: unknown[]) => unknown>(),
  findByIds: vi.fn<(...a: unknown[]) => unknown>(),
  resolveRowLabels: vi.fn<(...a: unknown[]) => unknown>(),
  runPlaywright: vi.fn<(...a: unknown[]) => unknown>(),
  caseFindByIds: vi.fn<(...a: unknown[]) => unknown>(),
  findProvidersForVariant: vi.fn<(...a: unknown[]) => unknown>(),
  writeRunStepConfig: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseIds: hoisted.findByTestCaseIds,
  findByIds: hoisted.findByIds,
}))
vi.mock('@server/domain/testScripts/provenanceHeader.js', () => ({
  ensureProvenanceHeader: (code: string) => code,
}))
vi.mock('@server/application/runs/runtimeDataResolver.js', () => ({
  resolveRowLabels: hoisted.resolveRowLabels,
}))
vi.mock('@server/infrastructure/playwright/index.js', () => ({
  runPlaywright: hoisted.runPlaywright,
}))
vi.mock('../runArtifacts.js', () => ({ writeRunStepConfig: hoisted.writeRunStepConfig }))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: { findByIds: hoisted.caseFindByIds, findProvidersForVariant: hoisted.findProvidersForVariant },
}))

const { runMultiRowExecution, rowTags, CHAINED_ROW_SKIP_REASON, ROW_NOT_SET_UP_REASON } = await import('../multiRowRunner.js')
const { dedupeAndWarn, summarizeResults } = await import('../resultDedup.js')
const { UnsafeSpecFileError } = await import('@server/domain/testScripts/index.js')

let runDir: string

beforeEach(() => {
  for (const m of Object.values(hoisted)) m.mockReset()
  hoisted.runPlaywright.mockResolvedValue(undefined)
  hoisted.writeRunStepConfig.mockResolvedValue({ signsInFor: [] })
  hoisted.findProvidersForVariant.mockResolvedValue([])
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrr-'))
  fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
})
afterEach(() => {
  fs.rmSync(runDir, { recursive: true, force: true })
})

function makeCtx(over: Record<string, unknown> = {}) {
  return {
    runId: 'run-1',
    runDir,
    runUser: noRunUser, request: {} as never,
    browserConfig: {} as never,
    progress: { results: [] } as never,
    variantId: 'var-1',
    configFile: 'playwright.config.ts',
    mcpTestCases: [{ _id: 'tc-1', name: 'My Test', file: 'tests/my.spec.ts' }] as never,
    replayScriptIdByName: new Map<string, string>(),
    isCancelled: () => false,
    onProgress: vi.fn(),
    log: vi.fn(),
    extraEnv: { AUTH_X: 'secret' },
    ...over,
  }
}

describe('runMultiRowExecution — all-rows env pinning', () => {
  it('runs N-1 extra iterations, each pinning a distinct OTTOTESTER_DATA_ROW_INDEX', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    // 3-row set (rows 1 and 2 run here; row 0 = main pass). N is derived
    // from the labels array length.
    hoisted.resolveRowLabels.mockResolvedValue([undefined, 'Shipping: express', 'Shipping: overnight'])

    await runMultiRowExecution(makeCtx())

    // Two extra iterations.
    expect(hoisted.runPlaywright).toHaveBeenCalledTimes(2)
    const indices = hoisted.runPlaywright.mock.calls.map(
      (c) => (c[0] as { extraEnv: Record<string, string> }).extraEnv.OTTOTESTER_DATA_ROW_INDEX,
    )
    expect(indices).toEqual(['1', '2'])
    // The credential env is preserved alongside the row pin.
    const firstEnv = (hoisted.runPlaywright.mock.calls[0][0] as { extraEnv: Record<string, string> }).extraEnv
    expect(firstEnv.AUTH_X).toBe('secret')
    // N was sourced from the UNIFIED resolver, not legacy getRowCounts.
    expect(hoisted.resolveRowLabels).toHaveBeenCalledWith('run-1', 'tc-1')
  })

  it('writes each row\'s config from the specs that row left in the folder, before it runs', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([
      { testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' },
      { testCaseId: 'tc-2', name: 'Other Test', scriptCode: '//spec' },
    ])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }, { _id: 'tc-2', file: 'tests/other.spec.ts' }])
    // My Test has three rows; Other Test has two.
    hoisted.resolveRowLabels.mockImplementation(async (_run: unknown, id: unknown) => (id === 'tc-1' ? [undefined, undefined, undefined] : [undefined, undefined]))
    const order: string[] = []
    hoisted.writeRunStepConfig.mockImplementation(async (dir: unknown) => { order.push(`config: ${fs.readdirSync(path.join(dir as string, 'tests')).sort().join(' ')}`); return { signsInFor: [] } })
    hoisted.runPlaywright.mockImplementation(async () => { order.push('run') })

    const ctx = makeCtx({ request: { id: 'run-1' } as never, browserConfig: { type: 'chromium' } as never })
    await runMultiRowExecution(ctx)

    expect(order).toEqual(['config: my.spec.ts other.spec.ts', 'run', 'config: my.spec.ts', 'run'])
    expect(hoisted.writeRunStepConfig.mock.calls[0]!.slice(0, 3)).toEqual([runDir, ctx.request, ctx.browserConfig])
  })

  it('never runs a row under another row\'s config: its tests fail with a plain reason, and the next row still runs', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined, undefined])
    hoisted.writeRunStepConfig.mockRejectedValueOnce(new Error('database unreachable')).mockResolvedValue({ signsInFor: [] })
    const progress = { results: [] as Array<{ name: string; status: string; error?: string }>, summary: undefined as unknown }
    const ctx = makeCtx({ progress: progress as never })
    const reports = await runMultiRowExecution(ctx)

    expect(hoisted.runPlaywright.mock.calls.map(c => (c[0] as { extraEnv: Record<string, string> }).extraEnv.OTTOTESTER_DATA_ROW_INDEX)).toEqual(['2'])
    expect(progress.results).toEqual([expect.objectContaining({ name: 'My Test [row 2]', status: 'failed', error: ROW_NOT_SET_UP_REASON })])
    expect(progress.summary).toMatchObject({ total: 1, failed: 1 })
    const said = (ctx.log as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1])
    const errors = (ctx.log as ReturnType<typeof vi.fn>).mock.calls.filter(c => c[0] === 'error').map(c => c[1])
    expect(errors).toEqual(["run · error · couldn't work out who data row 2 signs in as, so it didn't run"])
    expect(said).toContain("run · failed · test: My Test [row 2] · OttoTester couldn't set this data row up, so this test didn't run for it")
    // The raw error stays off the tester's lines.
    expect((ctx.log as ReturnType<typeof vi.fn>).mock.calls.filter(c => c[0] !== 'debug').map(c => c[1]).join('\n')).not.toContain('database unreachable')
    // The row that never ran still starts and ends, its failure counted.
    expect(said).toContain('run · started · running 1 test on data row 2 of 3')
    expect(said).toContain('run · done · data row 2 of 3 · 1 test: 0 passed, 1 failed, 0 skipped')
    // No report to open for a row that never ran.
    expect(reports.map(r => r.row)).toEqual([1, 3])
  })

  it('is a no-op for a single-row (or no-data) set — no extra iterations', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined])

    await runMultiRowExecution(makeCtx())
    expect(hoisted.runPlaywright).not.toHaveBeenCalled()
  })

  it('tags each iteration result with its class label, falling back to [row N]', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    // Row 1 has a class label; row 2 does not (→ [row 3] fallback).
    hoisted.resolveRowLabels.mockResolvedValue([undefined, 'Shipping: express', undefined])
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      ;(opts as { onTestComplete: (r: unknown) => void }).onTestComplete({
        name: 'My Test',
        status: 'passed',
        duration: 1000,
      })
    })

    const ctx = makeCtx()
    await runMultiRowExecution(ctx)

    const names = (ctx.progress as unknown as { results: { name: string }[] }).results.map((r) => r.name)
    expect(names).toEqual(['My Test [Shipping: express]', 'My Test [row 3]'])
  })

  it('keeps the live counts current as each row result lands, leaving sign-in steps out', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined])
    // What the progress card saw each time a result was published.
    const seen: unknown[] = []
    const ctx = makeCtx({
      onProgress: vi.fn((p: { summary?: unknown }) => { seen.push(p.summary) }),
    })
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      const done = (opts as { onTestComplete: (r: unknown) => void }).onTestComplete
      done({ name: 'Login as admin', status: 'passed', duration: 1, file: `${runDir}/tests/_fixtures/admin.spec.ts`, setupStep: true })
      done({ name: 'My Test', status: 'failed', duration: 1, file: `${runDir}/tests/my.spec.ts` })
    })

    await runMultiRowExecution(ctx)

    expect(seen).toContainEqual({ total: 1, passed: 0, failed: 1, skipped: 0 })
    expect((ctx.progress as unknown as { summary: unknown }).summary).toEqual({ total: 1, passed: 0, failed: 1, skipped: 0 })
  })
})

describe('runMultiRowExecution — the test in progress, for the live run card', () => {
  it('runs each pass in the run step and names its tests, even right after a fix round', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, 'a', 'b'])
    const ctx = makeCtx({ progress: { results: [], phase: 'verifying' } })
    const progress = ctx.progress as unknown as { phase?: string; currentTest?: unknown }
    const atStart: Array<{ phase?: string; currentTest?: unknown }> = []
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      // What the card would show as this pass's first helper starts.
      atStart.push({ phase: progress.phase, currentTest: progress.currentTest })
      ;(opts as { onTestBegin: (t: unknown) => void }).onTestBegin({ name: 'My Test', position: 1, total: 1 })
    })

    await runMultiRowExecution(ctx)

    expect(atStart).toEqual([
      { phase: 'executing', currentTest: undefined },
      // The second pass does not open on the first pass's test.
      { phase: 'executing', currentTest: undefined },
    ])
    expect(progress.currentTest).toBeUndefined()
  })
})

describe('runMultiRowExecution — tests linked to a prerequisite test (ADR 0041)', () => {
  it('says a later row\'s sign-in before its run line, and counts a failed one in its end, as the first pass does', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file: 'tests/my.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined])
    hoisted.writeRunStepConfig.mockResolvedValue({ signsInFor: [{ role: 'librarian', tests: 1 }] })
    // Row 2's sign-in fails, so its test is skipped and never begins.
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      const { onTestComplete } = opts as { onTestComplete: (r: unknown) => void }
      onTestComplete({ id: 's', name: 'Sign in as librarian', status: 'failed', setupStep: true, duration: 3000, steps: [], category: 'crud', file: 'tests/_fixtures/librarian.setup.ts' })
      onTestComplete({ id: 't', name: 'My Test', status: 'skipped', duration: 0, steps: [], category: 'crud', file: 'tests/my.spec.ts' })
    })
    const ctx = makeCtx({ progress: { results: [] } as never })
    await runMultiRowExecution(ctx)

    const said = (ctx.log as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1] as string)
    const at = (line: string) => said.findIndex(l => l.startsWith(line))
    expect(at('setup · started · signing in first as librarian, for 1 test')).toBeGreaterThan(-1)
    expect(at('setup · started')).toBeLessThan(at('setup · failed · test: Sign in as librarian'))
    expect(at('setup · failed · test: Sign in as librarian')).toBeLessThan(at('run · started'))
    expect(said).toContain('run · done · data row 2 of 2 · 1 test: 0 passed, 0 failed, 1 skipped · 1 setup step failed')
    // No plain ✗ line for the sign-in step.
    expect(said.some(l => l.startsWith('✗ Sign in'))).toBe(false)
  })

  it('runs only the unlinked tests on a later row, and records the linked ones as skipped with the reason', async () => {
    // "Make the employee active" has one row; "Terminate an employee",
    // which requires it, and "Search the directory" have two.
    const scripts = [
      { testCaseId: 'tc-active', name: 'Make the employee active', scriptCode: '//active' },
      { testCaseId: 'tc-terminate', name: 'Terminate an employee', scriptCode: '//terminate' },
      { testCaseId: 'tc-search', name: 'Search the directory', scriptCode: '//search' },
    ]
    hoisted.findByTestCaseIds.mockResolvedValue(scripts)
    hoisted.caseFindByIds.mockResolvedValue([
      { _id: 'tc-active', stateId: 'employee:active', file: 'tests/make-the-employee-active.spec.ts' },
      { _id: 'tc-terminate', dependencies: ['tc-active'], file: 'tests/terminate-an-employee.spec.ts' },
      { _id: 'tc-search', file: 'tests/search-the-directory.spec.ts' },
    ])
    hoisted.findProvidersForVariant.mockResolvedValue([{ _id: 'tc-active' }])
    hoisted.resolveRowLabels.mockImplementation(async (_run: unknown, tcId: unknown) =>
      tcId === 'tc-active' ? [undefined] : [undefined, undefined])
    const onDisk: string[][] = []
    hoisted.runPlaywright.mockImplementation(async () => {
      onDisk.push(fs.readdirSync(path.join(runDir, 'tests')).filter(f => f.endsWith('.spec.ts')).sort())
    })
    const ctx = makeCtx({
      mcpTestCases: [{ _id: 'tc-active' }, { _id: 'tc-terminate' }, { _id: 'tc-search' }],
    })

    await runMultiRowExecution(ctx)

    expect(hoisted.runPlaywright).toHaveBeenCalledTimes(1)
    expect(onDisk).toEqual([['search-the-directory.spec.ts']])
    const results = (ctx.progress as unknown as { results: Array<{ name: string; status: string; error?: string }> }).results
    expect(results).toEqual([expect.objectContaining({
      name: 'Terminate an employee [row 2]', status: 'skipped', error: CHAINED_ROW_SKIP_REASON,
    })])
    expect(CHAINED_ROW_SKIP_REASON).toBe('Prerequisite tests, and tests that need one, run only their first row for now.')
    // The row starts with every test it has, and its end counts the skipped one.
    const said = (ctx.log as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1])
    expect(said).toContain('run · started · running 2 tests on data row 2 of 2')
    expect(said).toContain('run · done · data row 2 of 2 · 1 test: 0 passed, 0 failed, 1 skipped')
  })
})

describe('runMultiRowExecution — clearing the folder between rows', () => {
  it('removes a left-out test from a sub-folder too, and keeps setup steps', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([
      { testCaseId: 'tc-nested', name: 'Admin report', scriptCode: '//nested' },
      { testCaseId: 'tc-top', name: 'Search', scriptCode: '//top' },
    ])
    hoisted.caseFindByIds.mockResolvedValue([
      { _id: 'tc-nested', file: 'tests/admin/report.spec.ts' },
      { _id: 'tc-top', file: 'tests/search.spec.ts' },
    ])
    // The nested test has one row, so row 2 leaves it out.
    hoisted.resolveRowLabels.mockImplementation(async (_run: unknown, tcId: unknown) => (tcId === 'tc-nested' ? [undefined] : [undefined, undefined]))
    // What the first pass left on disk.
    for (const f of ['tests/admin/report.spec.ts', 'tests/search.spec.ts', 'tests/_fixtures/login.spec.ts']) {
      fs.mkdirSync(path.dirname(path.join(runDir, f)), { recursive: true })
      fs.writeFileSync(path.join(runDir, f), '//x')
    }
    const seen: boolean[] = []
    hoisted.runPlaywright.mockImplementation(async () => {
      seen.push(fs.existsSync(path.join(runDir, 'tests/admin/report.spec.ts')), fs.existsSync(path.join(runDir, 'tests/_fixtures/login.spec.ts')))
    })

    await runMultiRowExecution(makeCtx({ mcpTestCases: [{ _id: 'tc-nested' }, { _id: 'tc-top' }] }))

    expect(seen).toEqual([false, true])
  })

})

describe('runMultiRowExecution — links test code leaves between rows', () => {
  // Real files and links: each row's pass stands in for test code that
  // plants a link pointing at a file the server must never write.
  let outside: string
  beforeEach(() => {
    outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrr-outside-')), 'server-file.txt')
    fs.writeFileSync(outside, 'keep')
  })
  afterEach(() => {
    fs.rmSync(path.dirname(outside), { recursive: true, force: true })
  })

  function threeRows(file: string) {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', file }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined, undefined])
  }

  it('writes nothing through a link planted in the output folder: a test with its file there stops the run', async () => {
    threeRows('out/my.spec.ts')
    // Planted before the later rows, as the first row's test code could.
    fs.mkdirSync(path.join(runDir, 'out'))
    fs.symlinkSync(outside, path.join(runDir, 'out/my.spec.ts'))

    await expect(runMultiRowExecution(makeCtx())).rejects.toBeInstanceOf(UnsafeSpecFileError)

    expect(fs.readFileSync(outside, 'utf8')).toBe('keep')
    expect(hoisted.runPlaywright).not.toHaveBeenCalled()
  })

  it('replaces a link left at a spec\'s name between rows, and writes nothing through it', async () => {
    threeRows('tests/my.spec.ts')
    hoisted.runPlaywright.mockImplementation(async () => {
      fs.rmSync(path.join(runDir, 'tests/my.spec.ts'), { force: true })
      fs.symlinkSync(outside, path.join(runDir, 'tests/my.spec.ts'))
    })

    await runMultiRowExecution(makeCtx())

    expect(hoisted.runPlaywright).toHaveBeenCalledTimes(2)
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep')
    expect(fs.lstatSync(path.join(runDir, 'tests/my.spec.ts')).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(path.join(runDir, 'tests/my.spec.ts'), 'utf8')).toBe('//spec')
  })

  it('writes nothing when a folder on the way to a spec is swapped for a link between rows', async () => {
    threeRows('tests/admin/my.spec.ts')
    const elsewhere = path.dirname(outside)
    hoisted.runPlaywright.mockImplementation(async () => {
      fs.rmSync(path.join(runDir, 'tests/admin'), { recursive: true, force: true })
      fs.symlinkSync(elsewhere, path.join(runDir, 'tests/admin'))
    })

    await expect(runMultiRowExecution(makeCtx())).rejects.toThrow()

    expect(fs.readdirSync(elsewhere)).toEqual(['server-file.txt'])
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep')
  })
})

describe('runMultiRowExecution — each row keeps its own report', () => {
  const patentCase = () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-patent', name: 'Download A Patent PDF', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-patent', file: 'tests/patent.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined, undefined])
  }
  const firstRowResults = () => ({ results: [{ id: 'r1', name: 'Download A Patent PDF', status: 'passed', duration: 20_000 }] })

  it("runs each later row into its own report folder and returns each row's failed count, row 1 included", async () => {
    patentCase()
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      const done = (opts as { onTestComplete: (r: unknown) => void }).onTestComplete
      done({ name: 'Login as applicant', status: 'passed', duration: 1, setupStep: true })
      // A failed attempt and a retry that failed again count once.
      done({ name: 'Download A Patent PDF', status: 'failed', duration: 1, error: "Locator: getByText('US-6285999-B1')" })
      done({ name: 'Download A Patent PDF', status: 'failed', duration: 1, error: "Locator: getByText('US-6285999-B1')" })
    })

    const rows = await runMultiRowExecution(makeCtx({ progress: firstRowResults() }))

    const dirs = hoisted.runPlaywright.mock.calls.map(c => (c[0] as { reportDir?: string }).reportDir)
    expect(dirs).toEqual(['rows/row-2', 'rows/row-3'])
    expect(rows).toEqual([{ row: 1, failed: 0 }, { row: 2, failed: 1 }, { row: 3, failed: 1 }])
  })

  it("counts each row's issues once its pass is over, before the next row runs", async () => {
    patentCase()
    const order: string[] = []
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      order.push(`pass ${(opts as { extraEnv: Record<string, string> }).extraEnv.OTTOTESTER_DATA_ROW_INDEX}`)
    })

    await runMultiRowExecution(makeCtx({
      progress: firstRowResults(),
      onRowPassFinished: async (dataRowIndex: number) => { order.push(`issues ${dataRowIndex}`) },
    }))

    expect(order).toEqual(['pass 1', 'issues 1', 'pass 2', 'issues 2'])
  })

  it('returns no rows for a one-row Set, so the run shows no picker', async () => {
    patentCase()
    hoisted.resolveRowLabels.mockResolvedValue([undefined])
    expect(await runMultiRowExecution(makeCtx({ progress: firstRowResults() }))).toEqual([])
  })

  it('returns no rows when no later row ran', async () => {
    patentCase()
    expect(await runMultiRowExecution(makeCtx({ progress: firstRowResults(), isCancelled: () => true }))).toEqual([])
  })
})

describe('rowTags', () => {
  it("keeps each later row's label, or its number when it has none", () => {
    expect(rowTags([undefined, 'Shipping: express', undefined])).toEqual(['row 1', 'Shipping: express', 'row 3'])
  })

  it('adds the row number to a label two later rows share, and only to that one', () => {
    expect(rowTags([undefined, 'Shipping: express', 'Shipping: express', 'Shipping: overnight']))
      .toEqual(['row 1', 'Shipping: express, row 2', 'Shipping: express, row 3', 'Shipping: overnight'])
  })

  it("tells apart a label that reads like another row's number", () => {
    const tags = rowTags([undefined, 'row 3', undefined])
    expect(new Set(tags.slice(1)).size).toBe(2)
  })

  it('cleans a label of brackets, control characters and extra spaces', () => {
    expect(rowTags([undefined, '  [Shipping]\n  express '])).toEqual(['row 1', 'Shipping express'])
  })
})

// The run's results keep one entry per name when the run is saved, so two
// rows with one label must not share a name.
describe('runMultiRowExecution — two rows with the same label', () => {
  it('keeps each row its own line and error through the final save', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-patent', name: 'Download A Patent PDF', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-patent', file: 'tests/patent.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, 'Utility patent', 'Utility patent'])
    const errors = ["Locator: getByText('US-6285999-B1')", "Locator: getByText('US-0174465-B2')"]
    let pass = 0
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      const error = errors[pass++]
      ;(opts as { onTestComplete: (r: unknown) => void }).onTestComplete({ id: `r-${pass}`, name: 'Download A Patent PDF', status: 'failed', duration: 1, error })
    })
    const ctx = makeCtx({ progress: { results: [{ id: 'r-0', name: 'Download A Patent PDF', status: 'passed', duration: 1 }] } })

    await runMultiRowExecution(ctx)

    const saved = dedupeAndWarn((ctx.progress as unknown as { results: Array<{ name: string; status: string; error?: string }> }).results, () => {})
    expect(saved.map(r => [r.name, r.error])).toEqual([
      ['Download A Patent PDF', undefined],
      ['Download A Patent PDF [Utility patent, row 2]', errors[0]],
      ['Download A Patent PDF [Utility patent, row 3]', errors[1]],
    ])
    expect(summarizeResults(saved as never)).toMatchObject({ total: 3, passed: 1, failed: 2 })
  })
})

describe('runMultiRowExecution — the line for a test that failed', () => {
  it('names the plan step that failed and why in fixed words, with the error under them', async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', name: 'My Test', file: 'tests/my.spec.ts', mcpSteps: [{ perform: 'Open the page' }, { perform: 'Click Save' }] }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined])
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      const done = (opts as { onTestComplete: (r: unknown) => void }).onTestComplete
      done({ name: 'My Test', status: 'failed', duration: 1, error: "Expected 's3cret'", failedStep: 'Click Save', failureKind: 'assertion-failure' })
    })
    const log = vi.fn()

    await runMultiRowExecution(makeCtx({ log }))

    const lines = log.mock.calls.map(c => c[1] as string)
    const at = lines.findIndex(l => l.startsWith('run · failed · test: My Test [row 2]'))
    // The run's own logger masks secrets in it (`maskForRunLog`).
    expect(lines[at]).toBe("run · failed · test: My Test [row 2] · step 2: Click Save · a check didn't hold · compare what step 2 checks with what the app shows\nExpected 's3cret'")
    // With its words, as data, after the other arguments.
    expect(log.mock.calls[at]![5]).toEqual({ stage: 'run', result: 'failed', test: 'My Test [row 2]', stepNumber: 2, stepWords: 'Click Save' })
  })
})

describe("runMultiRowExecution — a later row's file that didn't compile", () => {
  it("reads each row's own report as its pass ends and hands the run what didn't compile", async () => {
    hoisted.findByTestCaseIds.mockResolvedValue([{ testCaseId: 'tc-1', name: 'My Test', scriptCode: '//spec' }])
    hoisted.caseFindByIds.mockResolvedValue([{ _id: 'tc-1', name: 'My Test', file: 'tests/my.spec.ts' }])
    hoisted.resolveRowLabels.mockResolvedValue([undefined, undefined, undefined])
    // Each pass writes its report to its own row folder. Only the last
    // row's report names a file that didn't compile.
    hoisted.runPlaywright.mockImplementation(async (opts: unknown) => {
      const { reportDir, extraEnv } = opts as { reportDir: string; extraEnv: Record<string, string> }
      const dir = path.join(runDir, 'out', reportDir)
      fs.mkdirSync(dir, { recursive: true })
      const errors = extraEnv.OTTOTESTER_DATA_ROW_INDEX === '2'
        ? [{ message: 'SyntaxError: Unexpected token', location: { file: path.join(runDir, 'tests', 'my.spec.ts'), line: 3, column: 1 } }]
        : []
      fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ suites: [], errors }))
    })
    const found: unknown[][] = []

    await runMultiRowExecution(makeCtx({ onLoadErrors: (errors: unknown[]) => found.push(errors) }))

    expect(found).toEqual([[{ message: 'SyntaxError: Unexpected token', file: 'tests/my.spec.ts', line: 3, column: 1 }]])
  })
})
