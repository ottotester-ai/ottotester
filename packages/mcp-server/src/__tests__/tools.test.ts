/**
 * The tools as an agent sees them: a real MCP client talks to the server
 * this package builds, and a fake API answers every call the tools make.
 * The fake records each request, so the tests can check what was sent as
 * well as what came back.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { MAX_LOG_LINES, MAX_TEXT } from '../index.js'
import { API, fakeApi, TOKEN } from './fakeApi.js'

const { routes, sent, connect, call, reset } = fakeApi()

/** Every tool the package registers. */
const ALL_TOOLS = [
  'add_proposed_test',
  'add_reference',
  'add_reference_link',
  'check_tracker_filter_values',
  'compare_runs',
  'confirm_reference_items',
  'create_app',
  'create_chat_routing_rule',
  'create_run_setup',
  'create_schedule',
  'create_suite',
  'create_test_from_description',
  'create_tests_from_proposed',
  'create_trigger_rule',
  'create_variant',
  'delete_chat_routing_rule',
  'delete_reference',
  'delete_schedule',
  'delete_trigger_rule',
  'edit_proposed_test',
  'edit_reference',
  'get_app',
  'get_coverage',
  'get_coverage_trend',
  'get_failure_summary',
  'get_import_status',
  'get_pass_rate_trend',
  'get_regressions',
  'get_run_detail',
  'get_run_logs',
  'get_run_quality',
  'get_run_status',
  'get_scan_status',
  'get_screenshot',
  'get_test_history',
  'get_test_script',
  'get_test_triage',
  'get_tracker_settings',
  'import_issues',
  'list_apps',
  'list_chat_channels',
  'list_chat_routing_rules',
  'list_ci_connections',
  'list_proposed_tests',
  'list_reference_items',
  'list_references',
  'list_releases',
  'list_run_files',
  'list_run_setups',
  'list_runs',
  'list_schedules',
  'list_suites',
  'list_tests',
  'list_tracker_issues',
  'list_trigger_rules',
  'list_variants',
  'list_workspaces',
  'lookup_tracker_values',
  'pause_schedule',
  'preview_tracker_filter',
  'propose_tests',
  'refresh_reference',
  'rescan_variant',
  'resume_schedule',
  'save_tracker_filter',
  'start_run',
  'update_chat_routing_rule',
  'update_schedule',
  'update_suite',
  'update_trigger_rule',
]

beforeEach(reset)

describe('the tool list', () => {
  it('lists every tool', async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    expect(tools.map(t => t.name).sort()).toEqual(ALL_TOOLS)
  })

  it('names only real tools in the note an agent reads first', async () => {
    const client = await connect()
    const named = client.getInstructions()?.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter(name => !ALL_TOOLS.includes(name))).toEqual([])
  })

  it('says which tools spend AI credits and which do not scan', async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    const byName = Object.fromEntries(tools.map(t => [t.name, t.description ?? '']))
    expect(byName.start_run).toMatch(/AI credits/)
    expect(byName.create_variant).toMatch(/does not scan/)
  })
})

describe('what a tool sends to the API', () => {
  it('starts a run through the outside-caller route, with the address for this run only', async () => {
    routes['POST /api/v1/runs'] = () => ({ body: { runId: 'run-1', status: 'running' } })
    const { data } = await call('start_run', { runSetupId: 'tpl-1', address: 'https://pr-12.preview.example.com' })
    expect(data).toEqual({ runId: 'run-1', state: 'running' })
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toEqual({ templateId: 'tpl-1', targetUrlOverride: 'https://pr-12.preview.example.com' })
  })

  it('sends only its own headers, and never to an admin route', async () => {
    routes['GET /api/workspaces'] = () => ({ body: [] })
    routes['GET /api/v1/runs/run-1'] = () => ({ body: { runId: 'run-1', status: 'running', summary: {} } })
    routes['POST /api/v1/runs'] = () => ({ body: { runId: 'run-2', status: 'running' } })
    await call('list_workspaces')
    await call('get_run_status', { runId: 'run-1' })
    await call('start_run', { runSetupId: 'tpl-1' })
    expect(sent.length).toBeGreaterThan(0)
    for (const request of sent) {
      expect(request.path.toLowerCase().startsWith('/api/admin')).toBe(false)
      expect(Object.keys(request.headers).sort()).toEqual(
        request.body === undefined ? ['accept', 'authorization'] : ['accept', 'authorization', 'content-type'],
      )
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`)
    }
  })

  it('keeps ids inside the path they belong to', async () => {
    routes['GET /api/runs/run%2F1/detail'] = () => ({ body: { runId: 'run/1', tests: [] } })
    await call('get_run_detail', { runId: 'run/1' })
    expect(sent[0].path).toBe('/api/runs/run%2F1/detail')
  })

  it('refuses an id that would lead to an admin page, without calling the API', async () => {
    const { isError, text } = await call('get_run_detail', { runId: '../admin/users' })
    expect(isError).toBe(true)
    expect(text).toMatch(/Global Admin/)
    expect(sent).toHaveLength(0)
  })

  it('adds a variant with named fields only, after finding the app in that workspace', async () => {
    routes['GET /api/workspaces/w1/applications/a1'] = () => ({ body: { _id: 'a1', name: 'Shop' } })
    routes['POST /api/workspaces/w1/variants'] = s => ({ status: 201, body: { _id: 'v1', ...(s.body as object) } })
    const { data } = await call('create_variant', {
      workspaceId: 'w1',
      appId: 'a1',
      name: 'Staging',
      address: 'https://staging.example.com',
    })
    expect(sent.map(s => `${s.method} ${s.path}`)).toEqual([
      'GET /api/workspaces/w1/applications/a1',
      'POST /api/workspaces/w1/variants',
    ])
    expect(sent[1].body).toEqual({ applicationId: 'a1', name: 'Staging', baseUrl: 'https://staging.example.com' })
    expect(data).toMatchObject({ id: 'v1', appId: 'a1', name: 'Staging' })
  })

  it('refuses a variant address that is not a web address, without calling the API', async () => {
    const { isError, text } = await call('create_variant', {
      workspaceId: 'w1',
      appId: 'a1',
      name: 'Local',
      address: 'file:///etc/passwd',
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/http:\/\/ or https:\/\//)
    expect(sent).toHaveLength(0)
  })
})

describe('refusals', () => {
  it("passes on the API's own message", async () => {
    routes['GET /api/workspaces/w2/applications'] = () => ({
      status: 403,
      body: { error: 'API token is not scoped to this workspace' },
    })
    const { isError, text } = await call('list_apps', { workspaceId: 'w2' })
    expect(isError).toBe(true)
    expect(text).toBe('API token is not scoped to this workspace')
  })

  it('refuses a run the owner may not start, with the API message', async () => {
    routes['POST /api/v1/runs'] = () => ({ status: 403, body: { error: 'Insufficient permissions' } })
    const { isError, text } = await call('start_run', { runSetupId: 'tpl-1' })
    expect(isError).toBe(true)
    expect(text).toBe('Insufficient permissions')
  })
})

describe('what a reply may contain', () => {
  const SEEDED = {
    password: 'hunter2-seeded',
    token: 'otto_pat_seededLeakedToken99',
    key: 'K-SEEDED-7788',
  }
  const leakyText =
    `login failed with password=${SEEDED.password}; header Authorization: Bearer ${SEEDED.token}; ` +
    `fetched https://api.example.com/items?api_key=${SEEDED.key}`

  function expectClean(text: string) {
    for (const secret of [...Object.values(SEEDED), TOKEN]) expect(text).not.toContain(secret)
  }

  it('get_app leaves out the old tracker token and reference document text', async () => {
    routes['GET /api/workspaces/w1/applications/a1'] = () => ({
      body: {
        _id: 'a1',
        name: 'Shop',
        issueTracking: { provider: 'github', token: SEEDED.token, repo: 'acme/shop' },
        referenceDocs: [{ id: 'd1', text: `secret plan ${SEEDED.password}` }],
        issueSource: { syncBookmark: { cursor: 'c1' } },
        candidateTestCount: 3,
      },
    })
    const { text, data } = await call('get_app', { workspaceId: 'w1', appId: 'a1' })
    expectClean(text)
    expect(data).toEqual({ id: 'a1', name: 'Shop', proposedTests: 3, referenceDocuments: 1 })
  })

  it('list_apps returns only the fields it names', async () => {
    routes['GET /api/workspaces/w1/applications'] = () => ({
      body: [{ _id: 'a1', name: 'Shop', issueTracking: { token: SEEDED.token }, aiInstructions: 'x' }],
    })
    const { text, data } = await call('list_apps', { workspaceId: 'w1' })
    expectClean(text)
    expect(data).toEqual([{ id: 'a1', name: 'Shop' }])
  })

  it('get_run_logs cleans every line and caps the reply', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => ({
      sequence: i,
      timestamp: '2026-11-14T10:00:00.000Z',
      level: 'info',
      message: i === 3 ? leakyText : i === 4 ? 'y'.repeat(5_000) : `step ${i}`,
    }))
    routes['GET /api/v1/runs/run-1/logs'] = s => {
      const q = new URL(s.path, API).searchParams
      const offset = Number(q.get('offset'))
      const limit = Number(q.get('limit'))
      return { body: { logs: rows.slice(offset, offset + limit), total: rows.length, offset, limit } }
    }
    const { text, data } = await call('get_run_logs', { runId: 'run-1' })
    expectClean(text)
    expect(data.lines).toHaveLength(MAX_LOG_LINES)
    expect(Math.max(...data.lines.map((l: { text: string }) => l.text.length))).toBeLessThanOrEqual(MAX_TEXT)
    expect(data.nextFrom).toBe(MAX_LOG_LINES)
    expect(new URL(sent[0].path, API).searchParams.get('limit')).toBe(String(MAX_LOG_LINES))

    const last = await call('get_run_logs', { runId: 'run-1', from: 400 })
    expect(last.data.lines).toHaveLength(50)
    expect(last.data.nextFrom).toBeUndefined()
  })

  it("get_run_status on a finished run gives each test's result and a clean failure reason", async () => {
    routes['GET /api/v1/runs/run-1'] = () => ({
      body: {
        runId: 'run-1',
        status: 'failed',
        startedAt: '2026-11-14T10:00:00.000Z',
        completedAt: '2026-11-14T10:05:00.000Z',
        summary: { total: 2, passed: 1, failed: 1, skipped: 0 },
        failingTests: [{ id: 't2', name: 'Checkout', error: leakyText }],
        artifacts: { htmlReportUrl: '/api/runs/run-1/report/' },
      },
    })
    routes['GET /api/runs/run-1/detail'] = () => ({
      body: {
        runId: 'run-1',
        runType: 'replay',
        tests: [
          { testName: 'Sign in', status: 'passed', durationMs: 900 },
          {
            testName: 'Checkout',
            status: 'failed',
            errorType: 'assertion-failure',
            errorMessage: leakyText,
            errorStack: `at /srv/app/${SEEDED.password}`,
            attachments: [{ name: 'trace', path: '/var/ottotester/runs/run-1/trace.zip' }],
          },
        ],
      },
    })
    const { text, data } = await call('get_run_status', { runId: 'run-1' })
    expectClean(text)
    expect(text).not.toContain('/var/ottotester')
    expect(data.state).toBe('failed')
    expect(data.tests.map((t: { name: string; result: string }) => [t.name, t.result])).toEqual([
      ['Sign in', 'passed'],
      ['Checkout', 'failed'],
    ])
    expect(data.tests[1].failureReason).toContain('password=[redacted]')
  })

  it("get_run_status says why a run stopped, such as a file that won't compile, through the cleaner", async () => {
    routes['GET /api/v1/runs/run-1'] = () => ({
      body: { runId: 'run-1', status: 'errored', summary: { total: 0 }, failingTests: [], errorReason: `Couldn't run the tests.\n\ntests/login.spec.ts:5\n${leakyText}` },
    })
    routes['GET /api/runs/run-1/detail'] = () => ({ body: { tests: [] } })
    const { data } = await call('get_run_status', { runId: 'run-1' })
    expect(data.whyItStopped).toContain('tests/login.spec.ts:5')
    expect(data.whyItStopped).toContain('password=[redacted]')
  })

  it('get_run_status on a running run reports its state without reading the report', async () => {
    routes['GET /api/v1/runs/run-1'] = () => ({ body: { runId: 'run-1', status: 'running', summary: { total: 0 } } })
    const { data } = await call('get_run_status', { runId: 'run-1' })
    expect(data.state).toBe('running')
    expect(data.tests).toBeUndefined()
    expect(sent).toHaveLength(1)
  })

  it('get_failure_summary cleans each failure reason', async () => {
    routes['GET /api/runs/run-1/failure-summary'] = () => ({
      body: {
        runId: 'run-1',
        totalFailures: 1,
        byCategory: [{ errorType: 'timeout', count: 1, truncated: false, tests: [{ testName: 'Checkout', errorMessage: leakyText }] }],
      },
    })
    const { text, data } = await call('get_failure_summary', { runId: 'run-1' })
    expectClean(text)
    expect(data.groups[0]).toMatchObject({ failureKind: 'timeout', count: 1 })
  })

  it('get_regressions caps each list and says how many were left out', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ testName: `Test ${i}`, currentStatus: 'failed', priorStatus: 'passed' }))
    routes['GET /api/runs/run-1/regression-delta'] = () => ({
      body: { runId: 'run-1', priorRunId: 'run-0', newlyFailing: many(650), newlyPassing: many(3), persistentlyFailing: [], flipped: many(501) },
    })
    const { data } = await call('get_regressions', { runId: 'run-1' })
    expect(data.newlyFailing).toHaveLength(500)
    expect(data.newlyPassing).toHaveLength(3)
    expect(data.changed).toHaveLength(500)
    expect(data.notShown).toEqual({ newlyFailing: 150, changed: 1 })
  })

  it('get_run_detail and get_run_quality say how much they left out', async () => {
    const steps = Array.from({ length: 70 }, (_, i) => ({ name: `Step ${i}`, status: 'passed', durationMs: 1 }))
    routes['GET /api/runs/run-1/detail'] = () => ({
      body: { runId: 'run-1', runType: 'replay', tests: [{ testName: 'Long one', status: 'passed', steps }] },
    })
    const detail = await call('get_run_detail', { runId: 'run-1' })
    expect(detail.data.tests[0].steps).toHaveLength(50)
    expect(detail.data.tests[0].stepsNotShown).toBe(20)

    const scores = Array.from({ length: 520 }, (_, i) => ({ testName: `T${i}`, dimension: 'tqi', value: 80 }))
    routes['GET /api/workspaces/w1/bi/runs/run-1'] = () => ({ body: { scoreSummary: { tqi: 80 }, runMetrics: {}, scores } })
    const quality = await call('get_run_quality', { workspaceId: 'w1', runId: 'run-1' })
    expect(quality.data.perTest).toHaveLength(500)
    expect(quality.data.perTestNotShown).toBe(20)
  })

  it('get_run_quality gives the cost in AI credits and never in cents', async () => {
    routes['GET /api/workspaces/w1/bi/runs/run-1'] = () => ({
      body: { scoreSummary: { tqi: 80 }, runMetrics: { totalCostCents: 37, totalTokens: 900 }, scores: [], creditsUsed: 37 },
    })
    const charged = await call('get_run_quality', { workspaceId: 'w1', runId: 'run-1' })
    expect(charged.data.aiCredits).toBe(37)
    expect(charged.text).not.toMatch(/cents/i)

    routes['GET /api/workspaces/w1/bi/runs/run-1'] = () => ({
      body: { scoreSummary: { tqi: 80 }, runMetrics: { totalTokens: 900 }, scores: [], creditsUsed: 0 },
    })
    expect((await call('get_run_quality', { workspaceId: 'w1', runId: 'run-1' })).data.aiCredits).toBe(0)

    routes['GET /api/workspaces/w1/bi/runs/run-1'] = () => ({
      body: { scoreSummary: { tqi: 80 }, runMetrics: { totalCostCents: 37, totalTokens: 900 }, scores: [] },
    })
    const dark = await call('get_run_quality', { workspaceId: 'w1', runId: 'run-1' })
    expect(dark.data).not.toHaveProperty('aiCredits')
    expect(dark.text).not.toMatch(/cents/i)
  })

  it('a refusal is cleaned too', async () => {
    routes['GET /api/workspaces'] = () => ({ status: 500, body: { error: `Failed: ${leakyText}` } })
    const { isError, text } = await call('list_workspaces')
    expect(isError).toBe(true)
    expectClean(text)
  })
})
