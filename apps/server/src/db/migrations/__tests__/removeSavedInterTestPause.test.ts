/**
 * The startup pass that takes the run-only pause off saved tests. An
 * in-memory script store stands in for Mongo, so running the pass twice
 * shows the second run writes nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  scripts: [] as Array<{ _id: string; scriptCode: string; applicationId: string }>,
  updates: [] as string[],
  synced: [] as string[],
  syncFails: new Set<string>(),
}))

vi.mock('@server/db/models/TestScript.js', () => ({
  TestScript: {
    find: (q: { scriptCode: { $regex: string } }) => ({
      select: () => ({
        lean: async () => {
          const re = new RegExp(q.scriptCode.$regex)
          return state.scripts.filter((s) => re.test(s.scriptCode)).map((s) => ({ ...s }))
        },
      }),
    }),
  },
}))

// The script repository's writer, which stamps the update time.
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  setScriptCode: async (scriptId: string, scriptCode: string) => {
    state.updates.push(scriptId)
    state.scripts.find((s) => s._id === scriptId)!.scriptCode = scriptCode
  },
}))

vi.mock('@server/db/models/Application.js', () => ({
  Application: {
    find: (q: { _id: { $in: string[] } }) => ({
      select: () => ({ lean: async () => q._id.$in.map((id) => ({ _id: id, name: `App ${id}`, workspaceId: 'ws-1' })) }),
    }),
  },
}))

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  syncApplicationToMain: async (app: { _id: string }) => {
    if (state.syncFails.has(app._id)) throw new Error('repo gone')
    state.synced.push(app._id)
    return { committed: true }
  },
}))

const { removeSavedInterTestPause } = await import('@server/db/migrations/removeSavedInterTestPause.js')
const { injectInterTestPause, INTER_TEST_PAUSE_MARKER } = await import('@server/infrastructure/playwright/interTestPause.js')

const SPEC = "// testCaseId=tc-1\nimport { test } from '@playwright/test'\ntest('a', async () => {})\n"
/** The older wording three of the local saved tests hold. */
const OLD_WORDING = `${SPEC}\n// ${INTER_TEST_PAUSE_MARKER} (#1642) — pace requests so a rate-limited app under test isn't overwhelmed by back-to-back specs.\n` +
  'test.afterEach(async () => { await new Promise((resolve) => setTimeout(resolve, 2000)) })\n'

beforeEach(() => {
  state.scripts = []
  state.updates = []
  state.synced = []
  state.syncFails = new Set()
})

describe('removeSavedInterTestPause', () => {
  it('takes the hook off saved tests, in either wording, and writes each changed app download again', async () => {
    state.scripts = [
      { _id: 's1', scriptCode: injectInterTestPause(SPEC, 2000), applicationId: 'app-1' },
      { _id: 's2', scriptCode: OLD_WORDING, applicationId: 'app-1' },
      { _id: 's3', scriptCode: SPEC, applicationId: 'app-2' },
    ]
    const r = await removeSavedInterTestPause()
    expect(r).toMatchObject({ scriptsWithHook: 2, scriptsCleaned: 2, leftEdited: 0, appsResynced: 1 })
    expect(state.scripts.map((s) => s.scriptCode)).toEqual([SPEC, SPEC, SPEC])
    expect(state.synced).toEqual(['app-1'])
  })

  it('changes nothing when run again', async () => {
    state.scripts = [{ _id: 's1', scriptCode: injectInterTestPause(SPEC, 2000), applicationId: 'app-1' }]
    await removeSavedInterTestPause()
    state.updates = []
    state.synced = []
    const again = await removeSavedInterTestPause()
    expect(again).toMatchObject({ scriptsWithHook: 0, scriptsCleaned: 0, appsResynced: 0 })
    expect(state.updates).toEqual([])
    expect(state.synced).toEqual([])
  })

  it('leaves an edited hook alone and counts it, without writing that app again', async () => {
    const edited = injectInterTestPause(SPEC, 2000).replace('setTimeout(resolve, 2000)', 'setTimeout(resolve, 2000 * 2)')
    state.scripts = [{ _id: 's1', scriptCode: edited, applicationId: 'app-1' }]
    const r = await removeSavedInterTestPause()
    expect(r).toMatchObject({ scriptsWithHook: 1, scriptsCleaned: 0, leftEdited: 1, appsResynced: 0 })
    expect(state.scripts[0]!.scriptCode).toBe(edited)
    expect(state.updates).toEqual([])
  })

  it('carries on past an app whose download fails to write, and counts it', async () => {
    state.scripts = [
      { _id: 's1', scriptCode: injectInterTestPause(SPEC, 2000), applicationId: 'app-1' },
      { _id: 's2', scriptCode: injectInterTestPause(SPEC, 2000), applicationId: 'app-2' },
    ]
    state.syncFails.add('app-1')
    const log = vi.fn()
    const r = await removeSavedInterTestPause(log)
    expect(r).toMatchObject({ scriptsCleaned: 2, appsResynced: 1, appsResyncErrored: 1 })
    // Counts and app names only, never script code.
    for (const [, msg] of log.mock.calls) expect(String(msg)).not.toContain('afterEach')
  })
})
