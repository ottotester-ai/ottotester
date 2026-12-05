/**
 * The test tools, against a fake API: creating tests starts the right
 * run with the right cap, refuses a setup that can't create tests, and
 * the read tools leave out what an agent can't use.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { fakeApi } from './fakeApi.js'

const { routes, sent, call, connect, reset } = fakeApi()
beforeEach(reset)

const SETUP = '/api/workspaces/w1/run-templates/tpl-1'
const CANDIDATES = '/api/workspaces/w1/applications/a1/candidates'
const setup = (fields: Record<string, unknown>) => {
  routes[`GET ${SETUP}`] = () => ({
    body: { _id: 'tpl-1', kind: 'generation', pool: 'manual', applicationId: 'a1', variantId: 'v1', maxTestCases: 1, ...fields },
  })
}
/** The app's active proposed tests, as the API lists them. */
const active = (...ids: string[]) => {
  routes[`GET ${CANDIDATES}`] = () => ({ body: ids.map(_id => ({ _id, name: _id })) })
}

describe('create_tests_from_proposed', () => {
  it('starts a run with the picks, raising the cap to the number picked for this run only', async () => {
    setup({})
    active('p1', 'p2', 'p3')
    routes['POST /api/runs'] = () => ({ body: { runId: 'run-1', status: 'started' } })
    const { data } = await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['p1', 'p2', 'p3', 'p2'] })
    expect(data).toEqual({ runId: 'run-1', state: 'started', testsAsked: 3 })
    expect(sent.map(s => `${s.method} ${s.path}`)).toEqual([`GET ${SETUP}`, `GET ${CANDIDATES}`, 'POST /api/runs'])
    expect(sent[2]).toMatchObject({
      method: 'POST',
      path: '/api/runs',
      body: { templateId: 'tpl-1', pickedCandidateIds: ['p1', 'p2', 'p3'], settingsOverride: { maxTestCases: 3 } },
    })
  })

  it('never raises the cap past the number picked, and lowers a bigger one to it', async () => {
    setup({ maxTestCases: 10 })
    active('p1', 'p2')
    routes['POST /api/runs'] = () => ({ body: { runId: 'run-1', status: 'started' } })
    await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['p1', 'p2'] })
    expect((sent[2].body as { settingsOverride: unknown }).settingsOverride).toEqual({ maxTestCases: 2 })
  })

  it('sends no settings when the setup already matches', async () => {
    setup({ maxTestCases: 2, pool: 'ci' })
    active('p1', 'p2')
    routes['POST /api/runs'] = () => ({ body: { runId: 'run-1', status: 'started' } })
    await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['p1', 'p2'] })
    expect(sent[2].body).toEqual({ templateId: 'tpl-1', pickedCandidateIds: ['p1', 'p2'] })
  })

  it('leaves out a pick that is no longer an active proposed test of the app, so the cap counts only the rest', async () => {
    setup({})
    active('p1', 'p3')
    routes['POST /api/runs'] = () => ({ body: { runId: 'run-1', status: 'started' } })
    const { data } = await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['p1', 'gone', 'p3'] })
    expect(data).toEqual({ runId: 'run-1', state: 'started', testsAsked: 2, notFound: ['gone'] })
    expect(sent[2].body).toEqual({ templateId: 'tpl-1', pickedCandidateIds: ['p1', 'p3'], settingsOverride: { maxTestCases: 2 } })
  })

  it.each([['replay'], ['resume']])('refuses a %s setup and starts nothing', async kind => {
    setup({ kind })
    const { isError, text } = await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['p1'] })
    expect(isError).toBe(true)
    expect(text).toMatch(/cannot create tests/)
    expect(sent.map(s => s.path)).toEqual([SETUP])
  })

  it("refuses a schedule's or CI's setup when the cap would change", async () => {
    setup({ pool: 'scheduled' })
    active('p1', 'p2')
    const { isError, text } = await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['p1', 'p2'] })
    expect(isError).toBe(true)
    expect(text).toMatch(/schedule or to CI/)
    expect(sent.map(s => s.method)).toEqual(['GET', 'GET'])
  })

  it("sends the picks anyway when none is left, and passes on the API's refusal", async () => {
    setup({})
    active('p1')
    routes['POST /api/runs'] = () => ({
      status: 409,
      body: { error: 'None of the selected tests can be created now. They were archived, deleted or replaced. Select them again.' },
    })
    const { isError, text } = await call('create_tests_from_proposed', { workspaceId: 'w1', runSetupId: 'tpl-1', proposedTestIds: ['gone'] })
    expect(isError).toBe(true)
    expect(text).toMatch(/None of the selected tests can be created now/)
    expect((sent[2].body as { pickedCandidateIds: string[] }).pickedCandidateIds).toEqual(['gone'])
  })
})

describe('create_test_from_description', () => {
  it("adds a proposed test to the setup's app, then starts a run with just it", async () => {
    setup({ maxTestCases: 5 })
    routes['POST /api/workspaces/w1/applications/a1/candidates'] = () => ({ status: 201, body: { _id: 'pt-9' } })
    routes['POST /api/runs'] = () => ({ body: { runId: 'run-9', status: 'started' } })
    const { data } = await call('create_test_from_description', {
      workspaceId: 'w1', runSetupId: 'tpl-1', name: 'Reset a password', description: 'A new user can reset their password.',
    })
    expect(data).toEqual({ runId: 'run-9', state: 'started', proposedTestId: 'pt-9' })
    expect(sent.map(s => `${s.method} ${s.path}`)).toEqual([
      `GET ${SETUP}`,
      'POST /api/workspaces/w1/applications/a1/candidates',
      'POST /api/runs',
    ])
    expect(sent[1].body).toEqual({ name: 'Reset a password', description: 'A new user can reset their password.' })
    expect(sent[2].body).toEqual({ templateId: 'tpl-1', pickedCandidateIds: ['pt-9'], settingsOverride: { maxTestCases: 1 } })
  })

  it('adds nothing when the setup cannot create tests', async () => {
    setup({ kind: 'replay' })
    await call('create_test_from_description', { workspaceId: 'w1', runSetupId: 'tpl-1', name: 'x', description: 'y' })
    expect(sent).toHaveLength(1)
  })

  it("adds nothing when a schedule's or CI's setup would need its cap changed", async () => {
    setup({ pool: 'scheduled', maxTestCases: 3 })
    const { isError } = await call('create_test_from_description', { workspaceId: 'w1', runSetupId: 'tpl-1', name: 'x', description: 'y' })
    expect(isError).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('deletes the proposed test it added when the run is refused, so nothing is left behind', async () => {
    setup({})
    routes['POST /api/workspaces/w1/applications/a1/candidates'] = () => ({ status: 201, body: { _id: 'pt-9' } })
    routes['POST /api/runs'] = () => ({ status: 403, body: { error: 'Insufficient permissions' } })
    routes['DELETE /api/workspaces/w1/applications/a1/candidates/pt-9'] = () => ({ status: 204, body: undefined })
    const { isError, text } = await call('create_test_from_description', { workspaceId: 'w1', runSetupId: 'tpl-1', name: 'x', description: 'y' })
    expect(isError).toBe(true)
    expect(text).toBe('The run did not start, so the proposed test was not kept: Insufficient permissions')
    expect(sent.map(s => `${s.method} ${s.path}`).at(-1)).toBe('DELETE /api/workspaces/w1/applications/a1/candidates/pt-9?hard=true')
  })

  it('says the proposed test is still there when deleting it again fails too', async () => {
    setup({})
    routes['POST /api/workspaces/w1/applications/a1/candidates'] = () => ({ status: 201, body: { _id: 'pt-9' } })
    routes['POST /api/runs'] = () => ({ status: 402, body: { error: 'This organization is out of AI credits.' } })
    const { isError, text } = await call('create_test_from_description', { workspaceId: 'w1', runSetupId: 'tpl-1', name: 'x', description: 'y' })
    expect(isError).toBe(true)
    expect(text).toBe('The proposed test was added (id pt-9), but the run did not start: This organization is out of AI credits.')
  })
})

describe('reading tests', () => {
  const CASES = '/api/workspaces/w1/test-plans/a1/v1/test-cases'

  it("lists a variant's tests, and one test with its description", async () => {
    routes[`GET ${CASES}`] = () => ({
      body: [
        { _id: 't1', name: 'Reset a password', status: 'ready', type: 'test', file: 'reset.spec.ts', testScriptId: 's1', candidateTestId: 'pt-1', description: 'Checks the reset email.', mcpSteps: [{ value: 'hunter2' }] },
        { _id: 'f1', name: 'Sign in as admin', status: 'ready', type: 'fixture' },
      ],
    })
    const all = await call('list_tests', { workspaceId: 'w1', appId: 'a1', variantId: 'v1' })
    expect(all.data.tests.map((t: { id: string; kind: string }) => [t.id, t.kind])).toEqual([['t1', 'test'], ['f1', 'sign-in helper']])
    expect(all.data.tests[0]).not.toHaveProperty('description')
    const one = await call('list_tests', { workspaceId: 'w1', appId: 'a1', variantId: 'v1', testId: 't1' })
    expect(one.data).toMatchObject({ id: 't1', description: 'Checks the reset email.', scriptId: 's1', fromProposedTest: 'pt-1' })
    expect(one.text).not.toContain('hunter2')
  })

  it("finds a test's recent results across pages of the triage view", async () => {
    let page = 0
    routes['GET /api/runs/v1/triage'] = () => {
      page++
      return page === 1
        ? { body: { buckets: { all: [{ testCaseId: 'other' }] }, bucketMeta: { all: { nextCursor: 'p2' } }, runsConsidered: 9 } }
        : {
            body: {
              buckets: { all: [{ testCaseId: 't1', testName: 'Reset a password', status: 'failed', errorPreview: 'Timed out', last12Outcomes: ['pass', 'fail'], last12RunIds: ['r1', 'r2'], streakLength: 1, scriptRewrites: 1 }] },
              bucketMeta: { all: {} },
              runsConsidered: 9,
            },
          }
    }
    const { data } = await call('get_test_history', { variantId: 'v1', testId: 't1' })
    expect(data).toEqual({
      name: 'Reset a password', latest: 'failed', failureReason: 'Timed out',
      recent: [{ result: 'pass', runId: 'r1' }, { result: 'fail', runId: 'r2' }], inARow: 1, runsConsidered: 9,
    })
    const second = new URL(sent[1].path, 'http://x').searchParams
    expect([second.get('bucket'), second.get('runType'), second.get('cursor')]).toEqual(['all', 'all', 'p2'])
  })

  it('says no results only when it has read to the end', async () => {
    routes['GET /api/runs/v1/triage'] = () => ({ body: { buckets: { all: [{ testCaseId: 'other' }] }, bucketMeta: { all: {} } } })
    const { data } = await call('get_test_history', { variantId: 'v1', testId: 't1' })
    expect(data).toEqual({ found: false, note: 'This test has no results on this variant in the last 30 days.' })
  })

  it('stops after a few pages with a cursor to carry on, rather than saying there are no results', async () => {
    let page = 0
    routes['GET /api/runs/v1/triage'] = () => {
      page++
      return { body: { buckets: { all: [{ testCaseId: 'other' }] }, bucketMeta: { all: { nextCursor: `p${page + 1}` } } } }
    }
    const { data } = await call('get_test_history', { variantId: 'v1', testId: 't1' })
    expect(data).toMatchObject({ found: false, searchedAll: false, cursor: 'p5' })
    expect(sent).toHaveLength(4)
    await call('get_test_history', { variantId: 'v1', testId: 't1', cursor: 'p5' })
    expect(new URL(sent[4].path, 'http://x').searchParams.get('cursor')).toBe('p5')
  })

  it("reads the API's masked copy of a script, and cleans it again", async () => {
    routes['GET /api/workspaces/w1/test-scripts/s1'] = () => ({
      body: { _id: 's1', testCaseId: 't1', scriptCode: "await page.goto('https://shop.example.com/reset?token=abc123')" },
    })
    const { data } = await call('get_test_script', { workspaceId: 'w1', scriptId: 's1' })
    expect(new URL(sent[0].path, 'http://x').searchParams.get('maskCredentials')).toBe('true')
    expect(data).toEqual({ id: 's1', testId: 't1', code: "await page.goto('https://shop.example.com/reset?token=[redacted]')" })
  })

  it('leaves out a fix history even if the API sends one', async () => {
    routes['GET /api/workspaces/w1/test-scripts/s1'] = () => ({
      body: { _id: 's1', testCaseId: 't1', scriptCode: 'x', healingHistory: [{ previousCode: 'OLD COPY' }] },
    })
    const { text } = await call('get_test_script', { workspaceId: 'w1', scriptId: 's1' })
    expect(text).not.toContain('OLD COPY')
  })
})

describe('descriptions', () => {
  it('say both creating tools spend AI credits', async () => {
    const { tools } = await (await connect()).listTools()
    const byName = Object.fromEntries(tools.map(t => [t.name, t.description ?? '']))
    expect(byName.create_tests_from_proposed).toMatch(/AI credits/)
    expect(byName.create_test_from_description).toMatch(/AI credits/)
  })
})
