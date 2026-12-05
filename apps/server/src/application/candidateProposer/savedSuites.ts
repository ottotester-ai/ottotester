/**
 * The code of the team's own test that a saved test was made from, read from
 * its document's saved files each time a script is written or healed. Nothing
 * of it is kept, so a test planned long ago has it too, and one whose zip is
 * deleted has none.
 *
 * Here, beside `existingTests.ts`, which saves those files. What is picked
 * from them is `reachedCode`.
 */
import { renderAssertion } from '@server/db/models/mcpStep.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { findReferenceDoc } from '@server/domain/applications/applicationRepository.js'
import { listReferenceDocFiles } from '@server/domain/applications/referenceDocFiles.js'
import * as candidateTestRepo from '@server/domain/candidateTests/candidateTestRepository.js'
import { openSuite, suiteFolder, type SuiteReader } from '@server/infrastructure/playwright/suiteReader.js'
import { reachedCode, type ReachedCode } from '@server/infrastructure/playwright/reachedCode.js'
import { keptTestOfProposed, keptTestOfSaved } from '@server/application/scriptProcessing/index.js'
import { AGENT_CAPABILITY_REQUIREMENTS } from '@server/application/agents/agentCapabilityRequirements.js'
import { inputRoomChars } from '@server/application/agents/getModelCapabilities.js'

const DEFAULT_MAX_CHARS = 60_000

/** The most of a team's code one prompt shows. `MAX_TEAM_CODE_CHARS` sets it,
 * and 0 shows none; see `.env.example`. */
export function resolveMaxTeamCodeChars(): number {
  const raw = (process.env.MAX_TEAM_CODE_CHARS ?? '').trim()
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_MAX_CHARS
}

/** Room for the words around it, and the names of what is left out. */
const AROUND_CHARS = 6_000

type ForTest = Pick<TestCaseRow, 'name' | 'mcpSteps' | 'sourceChecks' | 'role' | 'candidateTestId'>

interface Opened { suite: SuiteReader; parts: ReadonlyMap<string, { file: string; block?: number; signedIn?: boolean }> }

/** A team's code as a prompt shows it, and for a half of a test that runs
 * signed in and signed out, which one it is. */
export type TeamCode = ReachedCode & { signedIn?: boolean }

/** Opens documents of existing tests, each once. The code of a saved test is
 * cut to what its agent's model has room for beside what it sends anyway,
 * and the log says how much there is, or in plain words why there is none. */
export function openSavedSuites(
  { agent, model, log }: { agent: 'generator' | 'healer'; model: string; log: (level: 'info', message: string) => void },
): (t: ForTest, besideChars: number) => Promise<TeamCode | undefined> {
  const opened = new Map<string, Promise<Opened | undefined>>()
  const open = async (applicationId: string, referenceDocId: string): Promise<Opened | undefined> => {
    const found = await findReferenceDoc(applicationId, referenceDocId)
    const files = found?.doc.contents === 'existing-tests' ? await listReferenceDocFiles(referenceDocId) : []
    if (files.length === 0) return undefined
    return {
      suite: openSuite(suiteFolder(files.map(f => ({ path: f.path, content: f.encoding === 'utf8' ? f.content : null }))), found!.doc.topFolder),
      parts: new Map((found!.doc.parts ?? []).flatMap(p => (p.sourceTest ? [[p.id, p.sourceTest] as const] : []))),
    }
  }
  const read = async (t: ForTest, besideChars: number): Promise<TeamCode | string> => {
    const proposed = t.candidateTestId ? await candidateTestRepo.findById(t.candidateTestId) : null
    if (!proposed?.referenceDocId || !proposed.sourcePartId) return "its proposed test isn't there"
    // A copy that replaced a test keeps that test's link. Its checks are then
    // another's, which can't be told of one proposed before its checks' code
    // was read: a plan of it has words of its own.
    const theirs = proposed.sourceTest?.checks?.length ? keptTestOfProposed(proposed).checks.flatMap(c => [c.words, renderAssertion(c.clause)]) : []
    if (theirs.length > 0 && !keptTestOfSaved(t).checks.some(c => theirs.includes(c.words))) return 'it shares no check with its proposed test'
    const room = await inputRoomChars(model, AGENT_CAPABILITY_REQUIREMENTS[agent].bar.minContextTokens)
    const maxChars = Math.min(resolveMaxTeamCodeChars(), room - besideChars - AROUND_CHARS)
    if (maxChars <= 0) return 'MAX_TEAM_CODE_CHARS is 0, or the prompt has no room for it'
    const saved = opened.get(proposed.referenceDocId) ?? open(proposed.applicationId, proposed.referenceDocId)
    opened.set(proposed.referenceDocId, saved)
    const doc = await saved
    const part = doc?.parts.get(proposed.sourcePartId)
    if (!doc || !part) return "the zip it came from isn't there"
    const tests = doc.suite.testRanges(part.file)
    const code = reachedCode(doc.suite.graph, part.file, { maxChars, tests, only: part.block === undefined ? undefined : tests[part.block] })
    if (!code) return "its own code is missing, or doesn't fit in the prompt"
    return part.signedIn === undefined ? code : { ...code, signedIn: part.signedIn }
  }
  return async (t, besideChars) => {
    const found = await read(t, besideChars).catch((err: unknown) => `it couldn't be read: ${err instanceof Error ? err.message : String(err)}`)
    log('info', `The team's own code ${typeof found === 'string' ? `isn't shown for "${t.name}": ${found}` : `shown for "${t.name}": ${found.text.length.toLocaleString('en-US')} characters`}`)
    return typeof found === 'string' ? undefined : found
  }
}
