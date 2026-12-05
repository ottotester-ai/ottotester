/**
 * The code of the team's test a saved test was made from, read from its
 * document's saved files. Everything but the database and the model catalog
 * is real: the suite reader, the pick of the code and the words a test keeps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  findById: vi.fn(),
  findReferenceDoc: vi.fn(),
  listReferenceDocFiles: vi.fn(),
  listModelPricing: vi.fn(),
}))
vi.mock('@server/domain/candidateTests/candidateTestRepository.js', () => ({ findById: hoisted.findById }))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({ findReferenceDoc: hoisted.findReferenceDoc }))
vi.mock('@server/domain/applications/referenceDocFiles.js', () => ({ listReferenceDocFiles: hoisted.listReferenceDocFiles }))
vi.mock('@server/infrastructure/bi/index.js', () => ({ getMetricsRepository: () => ({ listModelPricing: hoisted.listModelPricing }) }))

import { invalidateModelCapabilitiesCache } from '@server/application/agents/getModelCapabilities.js'
import { openSavedSuites } from '../savedSuites.js'

const MODEL = 'openai:gpt-4o'
const FILES = {
  'e2e/a.spec.ts': [
    "import { test } from '@playwright/test'",
    "import { open } from '@steps/open'",
    "test.beforeEach(async ({ page }) => { await page.goto('/') })",
    "test('first', async ({ page }) => { await open(page, 'Status') })",
    "test('second', async ({ page }) => { await open(page, 'Eligibility') })",
  ].join('\n'),
  'steps/open.ts': "export async function open(page, name) { if (await isShut(page, name)) await page.getByRole('button', { name }).click() }\nconst isShut = async (page, name) => true\n",
  'playwright.config.ts': "export default { testDir: './e2e' }",
  'tsconfig.json': '{ "compilerOptions": { "paths": { "@steps/*": ["./steps/*"] } } }',
}
const docFiles = (files: Record<string, string>) => Object.entries(files).map(([path, content]) => ({ path, content, encoding: 'utf8' }))
const saved = (over: Record<string, unknown> = {}) => ({
  name: 'Opens a section', candidateTestId: 'cand-1',
  mcpSteps: [{ perform: 'Open it', expect: [{ kind: 'freeform' as const, text: 'It is open' }] }],
  ...over,
})
const proposed = (over: Record<string, unknown> = {}) => ({
  _id: 'cand-1', applicationId: 'app-1', referenceDocId: 'doc-1', sourcePartId: 'part-1', name: 'Opens a section',
  steps: [{ expect: [{ kind: 'freeform', description: 'It is open' }] }],
  sourceTest: { file: 'e2e/a.spec.ts', checks: [{ words: 'It is open', code: 'expect(x).toBeVisible()' }] },
  ...over,
})
const doc = (sourceTest: Record<string, unknown> | undefined = { file: 'e2e/a.spec.ts' }, over: Record<string, unknown> = {}) =>
  ({ doc: { id: 'doc-1', contents: 'existing-tests', parts: [{ id: 'part-0' }, { id: 'part-1', ...(sourceTest ? { sourceTest } : {}) }], ...over } })
const takes = (maxInputTokens?: number) => {
  invalidateModelCapabilitiesCache()
  hoisted.listModelPricing.mockResolvedValue([{ namePattern: MODEL, provider: null, imageInput: true, inputCentsPer1M: 1, outputCentsPer1M: 1, ...(maxInputTokens ? { maxInputTokens } : {}) }])
}

let logs: string[]
const open = (agent: 'generator' | 'healer' = 'generator') => openSavedSuites({ agent, model: MODEL, log: (_level, message) => { logs.push(message) } })

const before = { cap: process.env.MAX_TEAM_CODE_CHARS, answer: process.env.MAX_COMPLETION_TOKENS }
beforeEach(() => {
  logs = []
  delete process.env.MAX_TEAM_CODE_CHARS
  delete process.env.MAX_COMPLETION_TOKENS
  vi.clearAllMocks()
  hoisted.findById.mockResolvedValue(proposed())
  hoisted.findReferenceDoc.mockResolvedValue(doc())
  hoisted.listReferenceDocFiles.mockResolvedValue(docFiles(FILES))
  takes(1_000_000)
})
afterEach(() => {
  for (const [name, was] of [['MAX_TEAM_CODE_CHARS', before.cap], ['MAX_COMPLETION_TOKENS', before.answer]] as const) {
    if (was === undefined) delete process.env[name]
    else process.env[name] = was
  }
})

describe("a saved test's team code", () => {
  it("is its part's file and what that reaches, through the suite's own tsconfig, and the log says how much", async () => {
    const { text } = (await open()(saved(), 0))!
    expect(text).toContain("await open(page, 'Status')")
    expect(text).toContain("await open(page, 'Eligibility')")
    expect(text).toContain('// steps/open.ts\nexport async function open(page, name) {')
    expect(text).toContain('const isShut = async (page, name) => true;')
    expect(logs).toEqual([`The team's own code shown for "Opens a section": ${text.length} characters`])
    expect(hoisted.findReferenceDoc).toHaveBeenCalledWith('app-1', 'doc-1')
  })

  it('says which half it is of a test split for running signed in and signed out, and nothing for any other', async () => {
    hoisted.findReferenceDoc.mockResolvedValue(doc({ file: 'e2e/a.spec.ts', signedIn: false }))
    expect((await open()(saved(), 0))!.signedIn).toBe(false)
    hoisted.findReferenceDoc.mockResolvedValue(doc())
    expect(await open()(saved(), 0)).not.toHaveProperty('signedIn')
  })

  it("is one test of its file, with the file's hooks, where the part is one test", async () => {
    hoisted.findReferenceDoc.mockResolvedValue(doc({ file: 'e2e/a.spec.ts', block: 1 }))
    const { text } = (await open()(saved(), 0))!
    expect(text).toContain('Eligibility')
    expect(text).toContain("page.goto('/')")
    expect(text).not.toContain('Status')
  })

  it('is read from a folder the zip wraps the suite in', async () => {
    hoisted.listReferenceDocFiles.mockResolvedValue(docFiles({
      'e2e/a.spec.ts': "import { open } from 'suite/steps/open'\nopen()",
      'steps/open.ts': "export const open = () => 'found'",
    }))
    hoisted.findReferenceDoc.mockResolvedValue(doc({ file: 'e2e/a.spec.ts' }, { topFolder: 'suite' }))
    expect((await open()(saved(), 0))!.text).toContain("'found'")
  })

  it("doesn't read a file that isn't text as code", async () => {
    hoisted.listReferenceDocFiles.mockResolvedValue(docFiles(FILES).map(f => (f.path === 'steps/open.ts' ? { ...f, encoding: 'base64' } : f)))
    expect((await open()(saved(), 0))!.text).not.toContain('isShut')
  })

  it('opens a document once for a run, and again for the next', async () => {
    const of = open()
    await Promise.all([of(saved(), 0), of(saved({ name: 'Another' }), 0)])
    expect(hoisted.listReferenceDocFiles).toHaveBeenCalledTimes(1)
    await open('healer')(saved(), 0)
    expect(hoisted.listReferenceDocFiles).toHaveBeenCalledTimes(2)
  })

  it("is told from its proposed test's checks by their words, or by the words their typed check is saved with", async () => {
    hoisted.findById.mockResolvedValue(proposed({ sourceTest: { checks: [{ words: 'It is open', code: 'x', check: { kind: 'visible', target: 'the list', value: true } }] } }))
    expect(await open()(saved({ mcpSteps: [{ expect: [{ kind: 'visible', target: 'the list', value: true }] }] }), 0)).toBeDefined()
    expect(await open()(saved(), 0)).toBeDefined()
  })

  it("is shown for a test planned before its checks' code was read, which has words of its own", async () => {
    hoisted.findById.mockResolvedValue(proposed({ sourceTest: { file: 'e2e/a.spec.ts' } }))
    expect(await open()(saved({ mcpSteps: [{ expect: [{ kind: 'freeform', text: 'The section is open' }] }] }), 0)).toBeDefined()
  })

  it('has a test with no checks, as one made from a test that has none', async () => {
    hoisted.findById.mockResolvedValue(proposed({ steps: [], sourceTest: { file: 'e2e/a.spec.ts' } }))
    expect(await open()(saved({ mcpSteps: [] }), 0)).toBeDefined()
  })
})

describe('where there is none, the log says which test and why', () => {
  const none = async (why: string, t = saved()) => {
    expect(await open()(t, 0)).toBeUndefined()
    expect(logs).toEqual([`The team's own code isn't shown for "Opens a section": ${why}`])
  }

  it('for a test with no link, with no read at all', async () => {
    await none("its proposed test isn't there", saved({ candidateTestId: undefined }))
    expect(hoisted.findById).not.toHaveBeenCalled()
    expect(hoisted.findReferenceDoc).not.toHaveBeenCalled()
  })
  it('for a proposed test that is gone, or has no document or part', async () => {
    for (const row of [null, proposed({ referenceDocId: undefined }), proposed({ sourcePartId: undefined })]) {
      logs = []
      hoisted.findById.mockResolvedValue(row)
      await none("its proposed test isn't there")
    }
  })
  it("for a copy that has another test's link", async () => {
    await none('it shares no check with its proposed test', saved({ mcpSteps: [{ expect: [{ kind: 'freeform', text: 'Something else' }] }] }))
  })
  it('for a document that is gone, has no files left, or is of another kind, and for a part that is gone', async () => {
    const gone = "the zip it came from isn't there"
    for (const set of [
      () => hoisted.findReferenceDoc.mockResolvedValue(null),
      () => hoisted.findReferenceDoc.mockResolvedValue(doc(undefined, { contents: 'requirements' })),
      () => { hoisted.findReferenceDoc.mockResolvedValue(doc()); hoisted.listReferenceDocFiles.mockResolvedValue([]) },
      () => { hoisted.findReferenceDoc.mockResolvedValue(doc(undefined, { parts: [{ id: 'part-0' }] })); hoisted.listReferenceDocFiles.mockResolvedValue(docFiles(FILES)) },
    ]) {
      logs = []
      set()
      await none(gone)
    }
  })
  it("for a part whose file isn't there", async () => {
    hoisted.findReferenceDoc.mockResolvedValue(doc({ file: 'e2e/gone.spec.ts' }))
    await none("its own code is missing, or doesn't fit in the prompt")
  })
  it('for files that can\'t be read, and the test is written all the same', async () => {
    hoisted.listReferenceDocFiles.mockRejectedValue(new Error('the disk is full'))
    await none("it couldn't be read: the disk is full")
  })
  it('for a setting of 0', async () => {
    process.env.MAX_TEAM_CODE_CHARS = '0'
    await none('MAX_TEAM_CODE_CHARS is 0, or the prompt has no room for it')
    expect(hoisted.listReferenceDocFiles).not.toHaveBeenCalled()
  })
})

describe('how much is shown', () => {
  const big = { ...FILES, 'steps/open.ts': Array.from({ length: 200 }, (_, i) => `export function ${i === 0 ? 'open' : `f${i}`}() { ${i < 199 ? `f${i + 1}()` : ''}; return '${'x'.repeat(1_000)}' }`).join('\n') }
  const shown = async (beside: number, agent: 'generator' | 'healer' = 'generator') => {
    hoisted.listReferenceDocFiles.mockResolvedValue(docFiles(big))
    return (await open(agent)(saved(), beside))?.text.length ?? 0
  }

  it('is up to 60,000 characters, and up to the setting where one is set', async () => {
    expect(await shown(0)).toBeGreaterThan(58_000)
    expect(await shown(0)).toBeLessThanOrEqual(60_000)
    process.env.MAX_TEAM_CODE_CHARS = '9000'
    expect(await shown(0)).toBeGreaterThan(7_500)
    expect(await shown(0)).toBeLessThanOrEqual(9_000)
    for (const bad of ['', 'many', '-1', '60k', '9,000', '1.5', '1e5']) {
      process.env.MAX_TEAM_CODE_CHARS = bad
      expect(await shown(0)).toBeGreaterThan(58_000)
    }
  })

  it('is what the model has room for, less the answer, what is sent beside it, and the names left out', async () => {
    // 128,000 tokens, less 32,768 for the answer, at 2.5 characters a token.
    takes(128_000)
    const room = 238_080
    const n = await shown(room - 6_000 - 30_000)
    expect(n).toBeGreaterThan(28_000)
    expect(n).toBeLessThanOrEqual(30_000)
    // 64,000 tokens leave 78,080 characters: nothing, beside a log that
    // keeps 100,000.
    takes(64_000)
    expect(await shown(100_000)).toBe(0)
    expect(logs.at(-1)).toContain('the prompt has no room for it')
  })

  it("takes a model of no known size for the smallest its agent is meant for", async () => {
    takes()
    const [writer, healer] = [await shown(0), await shown(0, 'healer')]
    expect(writer).toBeGreaterThan(58_000)
    expect(healer).toBeGreaterThan(58_000)
    process.env.MAX_COMPLETION_TOKENS = '100000'
    // The healer's 128,000 leaves 70,000 characters.
    expect(await shown(50_000, 'healer')).toBeLessThanOrEqual(16_000)
  })
})
