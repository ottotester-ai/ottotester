/**
 * Where a result is credited: the run's per-test execution record and its
 * health update use the one rule (`healthDestinationOf`), so a test whose
 * title matches a test in another file is credited to its own file's
 * test, never to the test with that name. No database:
 * the script-to-test lookup is passed in, and the spec files don't exist,
 * so no header is read.
 */
import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { healthDestinationOf, testCaseIdForResult } from '../healthUpdater.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'

const RUN_DIR = path.resolve('/run')
const OTHER_FILE = 'tests/cart.spec.ts'
const OURS_FILE = 'tests/add-an-item.spec.ts'

const maps = {
  replayScriptIdByName: new Map<string, string>(),
  // "Add an item" is a test's name, and also a test's title in another file.
  testNameToId: new Map([['Add an item', 'tc-ours']]),
  runDir: RUN_DIR,
  scriptIdByKey: new Map([
    [resultKeyOf(OTHER_FILE, 'Add an item'), 'sc-other'],
    [resultKeyOf(OURS_FILE, 'Add an item'), 'sc-ours'],
  ]),
}
const testOfScript = vi.fn(async (scriptId: string) => ({ 'sc-other': 'tc-other', 'sc-ours': 'tc-ours' } as Record<string, string>)[scriptId])
const resultIn = (file: string, name: string) => ({ name, file: path.join(RUN_DIR, file) })

describe('crediting a result to its test', () => {
  it("credits a test titled like a test in another file to its own file's test", async () => {
    expect(healthDestinationOf(resultIn(OTHER_FILE, 'Add an item'), maps)).toEqual({ by: 'script', id: 'sc-other' })
    expect(await testCaseIdForResult(resultIn(OTHER_FILE, 'Add an item'), maps, testOfScript)).toBe('tc-other')
  })

  it("still credits the named test by its file and title, and by name when nothing else knows it", async () => {
    expect(await testCaseIdForResult(resultIn(OURS_FILE, 'Add an item'), maps, testOfScript)).toBe('tc-ours')
    const byNameOnly = { ...maps, scriptIdByKey: new Map<string, string>() }
    expect(healthDestinationOf({ name: 'Add an item' }, byNameOnly)).toEqual({ by: 'testCase', id: 'tc-ours' })
  })

  it('credits nothing for a result none of the run knows', async () => {
    expect(await testCaseIdForResult(resultIn('tests/other.spec.ts', 'Other'), maps, testOfScript)).toBeUndefined()
  })

  it("is what the run's per-test execution record uses", () => {
    const orchestrator = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'orchestrator.ts'), 'utf-8')
    expect(orchestrator).toContain('const testCaseId = await testCaseIdForResult(result, resultMaps)')
    expect(orchestrator).not.toContain('const testCaseId = testNameToId.get(result.name)')
  })
})
