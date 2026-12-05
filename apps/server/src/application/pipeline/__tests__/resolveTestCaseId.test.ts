/**
 * `resolveTestCaseId` — how a Playwright failure is mapped back to its test
 * case, and why the spec's own provenance header is the only route that holds
 * up.
 *
 * The two name maps compare DISPLAY STRINGS, and the strings routinely differ:
 * a curated sign-in helper is titled by its template ("Login as grantee via
 * Login.gov") while its row may be named by the planner ("Login as grantee").
 * `testNameToId` therefore misses. `replayScriptIdByName` is keyed by script
 * name and would match — but it is only populated on resume, replay, and suite
 * runs, so on a generation run it is empty.
 *
 * With both unavailable the caller got nothing, and the healer could not see
 * `sourceLibraryId`, so its "never edit a curated sign-in helper" gate could
 * not fire. Observed in production: the gate fired on one variant's resume
 * runs and silently did not on its generation run, which made a broken
 * protection look merely intermittent.
 *
 * Names also cannot tell two tests with the same title apart, so populating
 * the missing map would leave identity resting on uniqueness nothing enforces.
 * The header is the id the generator stamped, so neither problem applies.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

const { findTestCaseIdByScriptId } = vi.hoisted(() => ({ findTestCaseIdByScriptId: vi.fn() }))
vi.mock('@server/domain/testScripts/scriptRepository.js', async (importActual) => {
  const actual = await importActual<typeof import('@server/domain/testScripts/scriptRepository.js')>()
  return { ...actual, findTestCaseIdByScriptId }
})

import { resolveTestCaseId } from '@server/application/pipeline/resultParser.js'
import { PROVENANCE_PREFIX, LEGACY_PROVENANCE_PREFIX } from '@server/domain/testScripts/provenanceHeader.js'

/** The real divergence: the row is named one thing, the spec titles it another. */
const ROW_NAME = 'Login as grantee'
const SPEC_TITLE = 'Login as grantee via Login.gov'
const SPEC_FILE = 'tests/_fixtures/login-as-grantee.spec.ts'

let runDir: string

function writeSpec(file: string, firstLine: string | null): void {
  const full = path.join(runDir, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const body = `\nimport { test } from '@playwright/test'\ntest('${SPEC_TITLE}', async () => {})\n`
  fs.writeFileSync(full, (firstLine === null ? '' : firstLine + '\n') + body)
}

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-tcid-'))
  findTestCaseIdByScriptId.mockReset()
})
afterEach(() => {
  fs.rmSync(runDir, { recursive: true, force: true })
})

describe('resolveTestCaseId — canonical identity', () => {
  // The case that once broke: a generation run, names disagree, both maps useless.
  it('resolves from the spec header when both name lookups miss', async () => {
    writeSpec(SPEC_FILE, `${PROVENANCE_PREFIX}tc-canonical`)
    const byName = new Map([[ROW_NAME, 'tc-wrong']])   // keyed by the row name
    const byScript = new Map<string, string>()          // empty on generation runs
    expect(await resolveTestCaseId(SPEC_TITLE, byScript, byName, { runDir, file: SPEC_FILE }))
      .toBe('tc-canonical')
  })

  it('prefers the header over BOTH name maps, even when they would answer', async () => {
    // If a name map ever disagrees with the file the failure came from, the
    // file is right — it is the artifact that actually ran.
    writeSpec(SPEC_FILE, `${PROVENANCE_PREFIX}tc-canonical`)
    findTestCaseIdByScriptId.mockResolvedValue('tc-via-script')
    const byName = new Map([[SPEC_TITLE, 'tc-via-name']])
    const byScript = new Map([[SPEC_TITLE, 'script-1']])
    expect(await resolveTestCaseId(SPEC_TITLE, byScript, byName, { runDir, file: SPEC_FILE }))
      .toBe('tc-canonical')
    expect(findTestCaseIdByScriptId).not.toHaveBeenCalled()
  })

  it('accepts the legacy header prefix', async () => {
    writeSpec(SPEC_FILE, `${LEGACY_PROVENANCE_PREFIX}tc-legacy`)
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), new Map(), { runDir, file: SPEC_FILE }))
      .toBe('tc-legacy')
  })

  // The property names can never have: two tests sharing a title.
  it('tells apart two specs that share the same test title', async () => {
    const other = 'tests/login-as-grantee-copy.spec.ts'
    writeSpec(SPEC_FILE, `${PROVENANCE_PREFIX}tc-fixture`)
    writeSpec(other, `${PROVENANCE_PREFIX}tc-ordinary`)
    const ambiguous = new Map([[SPEC_TITLE, 'tc-whichever']])
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), ambiguous, { runDir, file: SPEC_FILE })).toBe('tc-fixture')
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), ambiguous, { runDir, file: other })).toBe('tc-ordinary')
  })
})

describe('resolveTestCaseId — fallbacks for specs without a header', () => {
  it('falls back to the row-name map', async () => {
    writeSpec(SPEC_FILE, null) // hand-written or pre-header spec
    const byName = new Map([[SPEC_TITLE, 'tc-1']])
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), byName, { runDir, file: SPEC_FILE })).toBe('tc-1')
  })

  it('falls back to the script-name map', async () => {
    writeSpec(SPEC_FILE, null)
    findTestCaseIdByScriptId.mockResolvedValue('tc-2')
    const byScript = new Map([[SPEC_TITLE, 'script-1']])
    expect(await resolveTestCaseId(SPEC_TITLE, byScript, new Map(), { runDir, file: SPEC_FILE })).toBe('tc-2')
  })

  it('falls back when the spec file is missing entirely', async () => {
    const byName = new Map([[SPEC_TITLE, 'tc-1']])
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), byName, { runDir, file: 'tests/gone.spec.ts' })).toBe('tc-1')
  })

  it('works for callers that supply no spec location at all', async () => {
    const byName = new Map([[SPEC_TITLE, 'tc-1']])
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), byName)).toBe('tc-1')
  })

  it('returns undefined when nothing resolves', async () => {
    writeSpec(SPEC_FILE, null)
    expect(await resolveTestCaseId(SPEC_TITLE, new Map(), new Map(), { runDir, file: SPEC_FILE })).toBeUndefined()
  })
})
