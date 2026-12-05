/**
 * The issue tracker tools, against a fake API: what each sends, what it
 * sends back, and that the filter lookups take the connection and projects
 * from the app's saved settings rather than from the agent.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { fakeApi, TOKEN } from './fakeApi.js'

const { routes, sent, call, connect, reset } = fakeApi({ appUrl: 'https://app.example.com' })
beforeEach(reset)

const APP = '/api/workspaces/w1/applications/a1'
const BINDING = {
  connectionId: 'c-1',
  classificationScheme: 'label',
  projectKeys: ['101'],
  projectNames: { '101': 'acme/web' },
  requirementLabelIds: ['R'],
  defectLabelIds: ['D'],
  labelNames: { R: 'type:feature', D: 'type:bug' },
  missingLabelIds: [],
  scopeFilter: 'milestone:"2027.1"',
  syncEnabled: true,
  lastSyncedAt: '2026-11-14T10:00:00.000Z',
  syncBookmark: { at: 'x' },
  lastSyncError: { messageKey: 'sign_in_rejected', detail: `token ${TOKEN}` },
}
const withBinding = (binding: unknown = BINDING, connections = [{ id: 'c-1', provider: 'github', hasSecret: true }]) => {
  routes[`GET ${APP}/integrations`] = () => ({ body: { bindings: { issueSource: binding }, issueTracker: { connections } } })
}

describe('get_tracker_settings', () => {
  it('shows the settings an agent needs, by name, and nothing else', async () => {
    withBinding()
    const { data, text } = await call('get_tracker_settings', { workspaceId: 'w1', appId: 'a1' })
    expect(data).toEqual({
      connected: true,
      tracker: 'github',
      sortsBy: 'labels',
      projects: [{ key: '101', name: 'acme/web' }],
      requirements: [{ id: 'R', name: 'type:feature' }],
      defects: [{ id: 'D', name: 'type:bug' }],
      filter: 'milestone:"2027.1"',
      autoSync: true,
      lastSyncedAt: '2026-11-14T10:00:00.000Z',
    })
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain('syncBookmark')
  })

  it('points at the page to connect a tracker, when the workspace has none', async () => {
    withBinding(null, [])
    const { data, isError } = await call('get_tracker_settings', { workspaceId: 'w1', appId: 'a1' })
    expect(isError).toBe(false)
    expect(data).toMatchObject({
      connected: false,
      page: 'https://app.example.com/workspaces/w1/settings/workspace/integrations',
    })
  })

  it("points at the app when the workspace has a tracker the app doesn't use", async () => {
    withBinding(null)
    const { data } = await call('get_tracker_settings', { workspaceId: 'w1', appId: 'a1' })
    expect(data.page).toBe('https://app.example.com/workspaces/w1/applications?app=a1&tab=integrations')
    expect(data.howToConnect).toMatch(/Integrations section/)
  })
})

describe('list_tracker_issues', () => {
  it('passes the page on, with why an empty page is empty', async () => {
    routes[`GET ${APP}/issue-source/issues`] = () => ({
      body: {
        issues: [],
        nextCursor: 'next-1',
        emptyReason: { code: 'no_sorted_labels', message: 'None of the issues on this page has a label set as a requirement or defect. There are more pages to read.' },
      },
    })
    const { data } = await call('list_tracker_issues', { workspaceId: 'w1', appId: 'a1', search: 'reset', cursor: 'c0', limit: 20 })
    expect(data).toEqual({
      issues: [],
      nextCursor: 'next-1',
      whyEmpty: { code: 'no_sorted_labels', message: expect.stringMatching(/more pages to read/) },
    })
    const q = new URL(sent[0].path, 'http://x').searchParams
    expect([q.get('q'), q.get('cursor'), q.get('limit')]).toEqual(['reset', 'c0', '20'])
  })

  it("gives each issue the importRef import_issues takes", async () => {
    routes[`GET ${APP}/issue-source/issues`] = () => ({
      body: {
        issues: [{
          externalId: '9001', displayKey: 'acme/web#12', projectId: '101', projectKey: '101',
          type: { id: '', name: '' }, labels: [{ id: 'R', name: 'type:feature' }], status: 'open',
          summary: 'Reset a password', revisionToken: 'rev-3', readHandle: '101/12', sortedAs: 'requirement',
          description: 'long body that stays out', fields: { secret: 'x' },
        }],
      },
    })
    const { data, text } = await call('list_tracker_issues', { workspaceId: 'w1', appId: 'a1' })
    expect(data.issues[0]).toEqual({
      key: 'acme/web#12', title: 'Reset a password', sortedAs: 'requirement', labels: ['type:feature'], status: 'open',
      importRef: {
        externalId: '9001', displayKey: 'acme/web#12', projectId: '101', projectKey: '101', issueType: '',
        issueLabelIds: ['R'], readHandle: '101/12', revisionToken: 'rev-3', summary: 'Reset a password',
      },
    })
    expect(text).not.toContain('long body')
  })
})

describe('long lists', () => {
  it('cuts a long page of issues and says how many were left out', async () => {
    const issue = (n: number) => ({ externalId: String(n), displayKey: `acme/web#${n}`, projectKey: '101', revisionToken: 'r', summary: `Issue ${n}` })
    routes[`GET ${APP}/issue-source/issues`] = () => ({ body: { issues: Array.from({ length: 103 }, (_, n) => issue(n)) } })
    const { data } = await call('list_tracker_issues', { workspaceId: 'w1', appId: 'a1' })
    expect(data.issues).toHaveLength(100)
    expect(data.issuesNotShown).toBe(3)
  })

  it('cuts a long lookup and says how many were left out', async () => {
    withBinding()
    routes[`GET ${APP}/issue-source/labels`] = () => ({ body: Array.from({ length: 120 }, (_, n) => `label-${n}`) })
    const { data } = await call('lookup_tracker_values', { workspaceId: 'w1', appId: 'a1', kind: 'labels' })
    expect(data.values).toHaveLength(100)
    expect(data.valuesNotShown).toBe(20)
  })
})

describe('the filter tools', () => {
  it('counts a filter in the saved scope and saves nothing', async () => {
    withBinding()
    routes[`POST ${APP}/issue-source/filter-preview`] = () => ({ body: { count: 12 } })
    const { data } = await call('preview_tracker_filter', { workspaceId: 'w1', appId: 'a1', filter: 'is:open' })
    expect(data).toEqual({ matches: 12 })
    expect(sent.map(s => s.method)).toEqual(['GET', 'POST'])
    expect(sent[1].body).toEqual({ connectionId: 'c-1', projectKeys: ['101'], issueTypeIds: ['R', 'D'], scopeFilter: 'is:open' })
  })

  it("says so when the tracker can't count", async () => {
    withBinding()
    routes[`POST ${APP}/issue-source/filter-preview`] = () => ({ body: { count: null } })
    const { data } = await call('preview_tracker_filter', { workspaceId: 'w1', appId: 'a1', filter: 'is:open' })
    expect(data.matches).toBeNull()
  })

  it('saves the filter alone, through the filter-only save', async () => {
    routes[`PATCH ${APP}/issue-source/scope-filter`] = s => ({
      body: { issueSource: { ...BINDING, scopeFilter: (s.body as { scopeFilter: string }).scopeFilter }, filterMatchCount: 0, filterWarning: 'This filter matches 0 issues right now.' },
    })
    const { data } = await call('save_tracker_filter', { workspaceId: 'w1', appId: 'a1', filter: 'milestone:"2027.2"' })
    expect(data).toEqual({ saved: true, filter: 'milestone:"2027.2"', matches: 0, warning: 'This filter matches 0 issues right now.' })
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toEqual({ scopeFilter: 'milestone:"2027.2"' })
  })

  it('passes on a refused filter in the API\'s words', async () => {
    routes[`PATCH ${APP}/issue-source/scope-filter`] = () => ({ status: 400, body: { error: "The filter's parentheses don't match.", reason: 'invalid' } })
    const { isError, text } = await call('save_tracker_filter', { workspaceId: 'w1', appId: 'a1', filter: '(is:open' })
    expect(isError).toBe(true)
    expect(text).toBe("The filter's parentheses don't match.")
  })

  it('checks names and looks up values in the saved connection and projects', async () => {
    withBinding()
    routes[`POST ${APP}/issue-source/filter-values`] = () => ({ body: { '2027.1': 'missing', web: 'found', odd: 'weird' } })
    routes[`GET ${APP}/issue-source/users`] = () => ({ body: [{ accountId: 'u-1', displayName: 'Dana' }] })
    const checked = await call('check_tracker_filter_values', { workspaceId: 'w1', appId: 'a1', field: 'versions', names: ['2027.1', 'web'] })
    expect(checked.data).toEqual({ '2027.1': 'missing', web: 'found' })
    expect(sent[1].body).toEqual({ connectionId: 'c-1', projectKeys: ['101'], field: 'versions', names: ['2027.1', 'web'] })
    const people = await call('lookup_tracker_values', { workspaceId: 'w1', appId: 'a1', kind: 'people', search: 'da' })
    expect(people.data).toEqual({ values: [{ id: 'u-1', name: 'Dana' }] })
    expect(new URL(sent[3].path, 'http://x').searchParams.toString()).toBe('connectionId=c-1&projectKeys=101&query=da')
  })

  it('refuses a lookup on an app with no tracker, without asking the tracker', async () => {
    withBinding(null, [])
    const { isError, text } = await call('lookup_tracker_values', { workspaceId: 'w1', appId: 'a1', kind: 'labels' })
    expect(isError).toBe(true)
    expect(text).toMatch(/connects Jira or GitHub/)
    expect(sent).toHaveLength(1)
  })
})

describe('import', () => {
  it('sends the importRefs and reports each result', async () => {
    routes[`POST ${APP}/issue-source/import`] = () => ({ status: 202, body: { results: [{ externalId: '9001', result: 'enqueued' }] } })
    const ref = { externalId: '9001', displayKey: 'acme/web#12', projectId: '101', projectKey: '101', issueType: '', revisionToken: 'rev-3' }
    const { data } = await call('import_issues', { workspaceId: 'w1', appId: 'a1', issues: [ref] })
    expect(data).toEqual([{ issueId: '9001', result: 'enqueued' }])
    expect(sent[0].body).toEqual({ issues: [ref] })
  })

  it('reads import progress by issue id', async () => {
    routes[`GET ${APP}/issue-source/import-status`] = () => ({
      body: [{ externalId: '9001', status: 'done', importResult: 'imported', attempts: 1, updatedAt: '2026-11-14T10:00:00.000Z' }],
    })
    const { data } = await call('get_import_status', { workspaceId: 'w1', appId: 'a1', issueIds: ['9001', '9002'] })
    expect(data).toEqual([{ issueId: '9001', state: 'done', result: 'imported', attempts: 1, updatedAt: '2026-11-14T10:00:00.000Z' }])
    expect(new URL(sent[0].path, 'http://x').searchParams.get('externalIds')).toBe('9001,9002')
  })
})

describe('descriptions', () => {
  it('tell the agent what costs credits and what needs the person', async () => {
    const { tools } = await (await connect()).listTools()
    const byName = Object.fromEntries(tools.map(t => [t.name, t.description ?? '']))
    expect(byName.import_issues).toMatch(/AI credits/)
    expect(byName.save_tracker_filter).toMatch(/automatic sync/)
    expect(byName.save_tracker_filter).toMatch(/ask the person/)
    expect(byName.preview_tracker_filter).toMatch(/Saves nothing/)
  })
})
