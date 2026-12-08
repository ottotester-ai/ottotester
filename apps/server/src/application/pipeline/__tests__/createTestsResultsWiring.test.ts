/**
 * The run puts the scripts generation wrote into its results map before it
 * writes the manifest, so a Create Tests run's tests each save a result.
 * Driving the whole `executeTestRun` needs a browser and an app, so the
 * steps are tested with values in `createTestsResults.integration.test.ts`,
 * and this source guard checks the run calls them in that order, in the
 * style of `runLogLinesWiring.test.ts`. It also checks that a written test's
 * failure line still finds its plan once the map holds its script.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { failedRunLine } from '../runLogLines.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const orchestrator = fs.readFileSync(path.resolve(here, '..', 'orchestrator.ts'), 'utf-8')

describe('the run fills its results map from the scripts it wrote', () => {
  it('after generation returns and before the manifest is written', () => {
    const generated = orchestrator.indexOf('const generatorResult = await runGeneratorPhase(')
    const filled = orchestrator.indexOf('await writtenScriptIdsByKey(agentCtx.runId, runTestCaseIds, generatorResult.writtenFileByTestCaseId ?? {})')
    const manifest = orchestrator.indexOf('writeResultsManifest(runDir, replayScriptIdByKey)')
    expect(generated).toBeGreaterThan(-1)
    expect(filled).toBeGreaterThan(generated)
    expect(manifest).toBeGreaterThan(filled)
    expect(orchestrator.slice(filled, filled + 200)).toContain('replayScriptIdByKey.set(key, id)')
  })
})

describe("a written test's failure line", () => {
  it('finds its plan step when the map holds its script', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'written-line-'))
    try {
      fs.mkdirSync(path.join(runDir, 'tests'))
      const file = 'tests/filter-loans.spec.ts'
      fs.writeFileSync(path.join(runDir, file), ensureProvenanceHeader("test('Filter loans by date', async () => {})\n", 'tc-loans'))
      const written = { _id: 'tc-loans', mcpSteps: [{ perform: 'Open the loans page' }, { perform: 'Pick "Returned" in Status' }] }
      const maps = {
        replayScriptIdByName: new Map<string, string>(), testNameToId: new Map<string, string>(), runDir,
        scriptIdByKey: new Map([[resultKeyOf(file, 'Filter loans by date'), 'sc-loans']]),
      }
      const failed = {
        name: 'Filter loans by date', status: 'failed' as const, file: path.join(runDir, file),
        failedStep: 'Pick "Returned" in Status', failureKind: 'selector-not-found' as const,
      }
      expect(failedRunLine(failed, [written], maps)).toContain('step 2: Pick "Returned" in Status')
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })
})
