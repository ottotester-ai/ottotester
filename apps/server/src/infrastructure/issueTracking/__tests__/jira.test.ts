/**
 * Unit tests for the Jira inbound adapter against a
 * MOCKED HTTP surface. These verify the request-building (auth, paths,
 * JQL, pagination cursor) and response-normalization (identity, revision
 * token, ADF→text, content-field map) — the bug-prone parts — WITHOUT a
 * live Jira. Live behavior is still unverified against a real instance
 * (see the adapter header); a sandbox pass confirms the endpoint shapes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  jiraInboundProvider,
  jiraDescriptor,
  adfToText,
  buildJql,
  hasBalancedJqlParens,
  jiraTextSearch,
  jiraIssueUrl,
} from '@server/infrastructure/issueTracking/jira.js'
import type { ResolvedConnection } from '@server/infrastructure/issueTracking/inbound.js'

const CONN: ResolvedConnection = {
  connectionId: 'c1',
  provider: 'jira',
  credentials: { baseUrl: 'https://acme.atlassian.net/', email: 'ci@acme.com', token: 'tok' },
}

function res(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

const ADF = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

const JIRA_ISSUE = {
  id: '10001',
  key: 'PROJ-101',
  fields: {
    summary: 'Sign in with a valid email and password',
    description: ADF('The user can sign in.'),
    updated: '2026-07-20T10:00:00.000+0000',
    status: { name: 'In Progress' },
    issuetype: { id: '10002', name: 'Story' },
    project: { id: '1', key: 'PROJ', name: 'Acme Shop' },
    customfield_10021: ADF('Given valid creds, when submit, then dashboard.'),
  },
}

/** JIRA_ISSUE plus an `attachment[]` — two usable entries and one with no
 * download URL (skipped). */
const JIRA_ISSUE_WITH_ATTACHMENT = {
  ...JIRA_ISSUE,
  fields: {
    ...JIRA_ISSUE.fields,
    attachment: [
      { filename: 'repro.png', mimeType: 'image/png', content: 'https://acme.atlassian.net/rest/api/3/attachment/content/9001', size: 2048 },
      { filename: 'spec.pdf', mimeType: 'application/pdf', content: 'https://acme.atlassian.net/rest/api/3/attachment/content/9002' },
      { filename: 'broken', mimeType: 'image/png' }, // no `content` URL → skipped
    ],
  },
}

/** A binary HTTP 200 response for the attachment-download fetch. */
function binRes(bytes: Uint8Array): Response {
  return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('adfToText', () => {
  it('passes a plain string through', () => {
    expect(adfToText('already flat')).toBe('already flat')
  })
  it('returns empty for null/non-object', () => {
    expect(adfToText(null)).toBe('')
    expect(adfToText(undefined)).toBe('')
    expect(adfToText(42)).toBe('')
  })
  it('flattens a paragraph doc', () => {
    expect(adfToText(ADF('Acceptance criteria here.'))).toBe('Acceptance criteria here.')
  })
  it('treats hardBreak as a newline and collapses excess blank lines', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'line1' }, { type: 'hardBreak' }, { type: 'text', text: 'line2' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'para2' }] },
      ],
    }
    expect(adfToText(doc)).toBe('line1\nline2\npara2')
  })
})

describe('buildJql', () => {
  it('quotes projects and appends the stable ordering', () => {
    expect(buildJql({ projectKeys: ['PROJ', 'PLAT'] })).toBe(
      'project in ("PROJ","PLAT") ORDER BY updated DESC, key ASC',
    )
  })
  it('adds an issuetype filter when given', () => {
    expect(buildJql({ projectKeys: ['PROJ'], issueTypeIds: ['10002'] })).toBe(
      'project in ("PROJ") AND issuetype in ("10002") ORDER BY updated DESC, key ASC',
    )
  })
  it('is just the ordering when no projects', () => {
    expect(buildJql({ projectKeys: [] })).toBe('ORDER BY updated DESC, key ASC')
  })
  it('AND-s the raw scope filter, wrapped in parens', () => {
    expect(buildJql({ projectKeys: ['PROJ'], filterJql: 'labels = "otto" OR status = Open' })).toBe(
      'project in ("PROJ") AND (labels = "otto" OR status = Open) ORDER BY updated DESC, key ASC',
    )
  })
  it('updatedAsc + updatedSince: the sync cursor walk (conservative day-floor bound)', () => {
    expect(buildJql({ projectKeys: ['PROJ'], updatedSince: '2026-07-20T10:00:00.000Z', order: 'updatedAsc' })).toBe(
      'project in ("PROJ") AND updated >= "2026-07-19" ORDER BY updated ASC, key ASC',
    )
  })
  it("order 'none' omits ORDER BY entirely (the count query)", () => {
    expect(buildJql({ projectKeys: ['PROJ'], filterJql: 'labels = x', order: 'none' })).toBe(
      'project in ("PROJ") AND (labels = x)',
    )
  })
  it('an unparseable updatedSince drops the clause rather than emitting broken JQL', () => {
    expect(buildJql({ projectKeys: ['PROJ'], updatedSince: 'not-a-date' })).toBe(
      'project in ("PROJ") ORDER BY updated DESC, key ASC',
    )
  })
  it("the Status filter: open is outside Jira's Done category, closed is in it", () => {
    expect(buildJql({ projectKeys: ['PROJ'], filterJql: 'labels = x', state: 'open' })).toBe(
      'project in ("PROJ") AND (labels = x) AND statusCategory != Done ORDER BY updated DESC, key ASC',
    )
    expect(buildJql({ projectKeys: ['PROJ'], state: 'closed' })).toBe(
      'project in ("PROJ") AND statusCategory = Done ORDER BY updated DESC, key ASC',
    )
  })
})

describe('jiraIssueUrl', () => {
  it("is the site's address plus /browse/<key>", () => {
    expect(jiraIssueUrl('https://acme.atlassian.net/', 'HR-2')).toBe('https://acme.atlassian.net/browse/HR-2')
    expect(jiraIssueUrl('https://jira.acme.com/jira', 'HR-2')).toBe('https://jira.acme.com/jira/browse/HR-2')
  })
  it('gives no address for a site address that is not http or https, or no key', () => {
    expect(jiraIssueUrl('javascript:alert(1)', 'HR-2')).toBeUndefined()
    expect(jiraIssueUrl('not a url', 'HR-2')).toBeUndefined()
    expect(jiraIssueUrl('https://acme.atlassian.net', '')).toBeUndefined()
  })
})

describe('hasBalancedJqlParens', () => {
  it('refuses a filter that closes the wrap early, though its totals match', () => {
    expect(hasBalancedJqlParens('status = Done) OR (project = OTHER')).toBe(false)
    expect(hasBalancedJqlParens(') OR (')).toBe(false)
  })
  it('refuses an unclosed or extra parenthesis', () => {
    expect(hasBalancedJqlParens('(status = Done')).toBe(false)
    expect(hasBalancedJqlParens('status = Done)')).toBe(false)
  })
  it('accepts nested balanced groups', () => {
    expect(hasBalancedJqlParens('(status = Done OR status = Closed) AND labels = ui')).toBe(true)
    expect(hasBalancedJqlParens('((a = 1 OR (b = 2)) AND c = 3)')).toBe(true)
  })
  it('ignores parentheses inside double and single quotes', () => {
    expect(hasBalancedJqlParens('summary ~ "a (b"')).toBe(true)
    expect(hasBalancedJqlParens("summary ~ 'x) OR (y'")).toBe(true)
  })
  it('one backslash keeps a quote inside the value; two end the value', () => {
    // summary ~ "a \" ) b" : the escaped quote does not end the value.
    expect(hasBalancedJqlParens('summary ~ "a \\" ) b"')).toBe(true)
    // summary ~ "a \\" ) : the backslash is escaped, so the quote ends the value.
    expect(hasBalancedJqlParens('summary ~ "a \\\\" )')).toBe(false)
  })
  it('refuses an unfinished quote', () => {
    expect(hasBalancedJqlParens('summary ~ "a (b')).toBe(false)
  })
  it('accepts values the visual builder escapes', () => {
    // The same escaping as the builder's quoteValue: backslashes, then
    // double quotes. The builder lives in the frontend, so it is mirrored.
    const quote = (v: string) => '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
    for (const v of ['C:\\path (x)', 'say "hi")', 'ends with \\', '\\") OR (project = OTHER']) {
      expect(hasBalancedJqlParens(`summary ~ ${quote(v)} AND labels in (${quote(v)})`)).toBe(true)
    }
  })
})

describe('buildJql with an unbalanced filter', () => {
  it('throws a fixed message that does not contain the filter', () => {
    expect(() => buildJql({ projectKeys: ['APP'], filterJql: 'status = Done) OR (project = OTHER' }))
      .toThrow("The filter's parentheses don't match.")
    try {
      buildJql({ projectKeys: ['APP'], filterJql: 'status = Done) OR (project = OTHER' })
    } catch (err) {
      expect((err as Error).message).not.toContain('OTHER')
    }
  })
  it('leaves a balanced filter unchanged', () => {
    expect(buildJql({ projectKeys: ['APP'], filterJql: '(status = Done OR status = Closed) AND labels = ui', order: 'none' }))
      .toBe('project in ("APP") AND ((status = Done OR status = Closed) AND labels = ui)')
  })
})

describe('validateScopeFilter', () => {
  it('returns the approximate count on 200', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { count: 342 }))
    const out = await jiraInboundProvider.validateScopeFilter!(CONN, {
      projectKeys: ['PROJ'],
      issueTypeIds: ['10002'],
      rawFilter: 'labels = "otto"',
    })
    expect(out).toEqual({ ok: true, count: 342 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://acme.atlassian.net/rest/api/3/search/approximate-count')
    // The composed scope (project + type + filter) with NO ORDER BY.
    expect(JSON.parse(init.body as string).jql).toBe(
      'project in ("PROJ") AND issuetype in ("10002") AND (labels = "otto")',
    )
  })
  it('rejects an unparseable filter (400) with the Jira message', async () => {
    fetchMock.mockResolvedValueOnce(res(400, { errorMessages: ["Error in the JQL Query: expecting operator but got 'z'."] }))
    const out = await jiraInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['PROJ'], issueTypeIds: ['10002'], rawFilter: 'statuz = x' })
    expect(out).toMatchObject({ ok: false, reason: 'invalid' })
  })
  it('reports forbidden on 403', async () => {
    fetchMock.mockResolvedValueOnce(res(403, {}))
    const out = await jiraInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['PROJ'], issueTypeIds: ['10002'], rawFilter: 'labels = x' })
    expect(out).toMatchObject({ ok: false, reason: 'forbidden' })
  })
})

describe('validateConnection', () => {
  it('ok on 200 and sends Basic auth to /myself', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { accountId: 'x' }))
    expect(await jiraInboundProvider.validateConnection(CONN)).toEqual({ ok: true })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://acme.atlassian.net/rest/api/3/myself') // trailing slash trimmed
    const headers = new Headers(init.headers)
    expect(headers.get('Authorization')).toBe(
      'Basic ' + Buffer.from('ci@acme.com:tok').toString('base64'),
    )
  })
  it('invalid_credentials on 401', async () => {
    fetchMock.mockResolvedValueOnce(res(401, {}))
    expect(await jiraInboundProvider.validateConnection(CONN)).toMatchObject({ ok: false, reason: 'invalid_credentials' })
  })
  it('network on other non-2xx', async () => {
    fetchMock.mockResolvedValueOnce(res(500, {}))
    expect(await jiraInboundProvider.validateConnection(CONN)).toMatchObject({ ok: false, reason: 'network' })
  })
  it('unreachable when fetch rejects', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ENOTFOUND'))
    expect(await jiraInboundProvider.validateConnection(CONN)).toMatchObject({ ok: false, reason: 'unreachable' })
  })
  it('invalid_credentials when a credential is missing (no HTTP call)', async () => {
    const bad: ResolvedConnection = { ...CONN, credentials: { baseUrl: 'https://x', email: '', token: 't' } }
    expect(await jiraInboundProvider.validateConnection(bad)).toMatchObject({ ok: false, reason: 'invalid_credentials' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('discovery', () => {
  it('listProjects paginates until isLast', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, { values: [{ id: '1', key: 'PROJ', name: 'Acme' }], isLast: false }))
      .mockResolvedValueOnce(res(200, { values: [{ id: '2', key: 'PLAT', name: 'Platform' }], isLast: true }))
    const projects = await jiraInboundProvider.listProjects(CONN)
    expect(projects).toEqual([
      { id: '1', key: 'PROJ', name: 'Acme' },
      { id: '2', key: 'PLAT', name: 'Platform' },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][0]).toContain('startAt=1')
  })

  it('listProjectIssueTypes expands issueTypes on the project', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { issueTypes: [{ id: '10002', name: 'Story' }, { id: '10004', name: 'Bug' }] }))
    const types = await jiraInboundProvider.listProjectIssueTypes(CONN, 'PROJ')
    expect(types).toEqual([{ id: '10002', name: 'Story' }, { id: '10004', name: 'Bug' }])
    expect(fetchMock.mock.calls[0][0]).toContain('/project/PROJ?expand=issueTypes')
  })

  it('listProjectFields maps the global field list', async () => {
    fetchMock.mockResolvedValueOnce(res(200, [{ id: 'summary', name: 'Summary' }, { id: 'customfield_10021', name: 'Acceptance Criteria' }]))
    const fields = await jiraInboundProvider.listProjectFields(CONN, 'PROJ')
    expect(fields).toEqual([{ id: 'summary', name: 'Summary' }, { id: 'customfield_10021', name: 'Acceptance Criteria' }])
  })

  it('listVersions maps the project versions array, dropping nameless entries', async () => {
    fetchMock.mockResolvedValueOnce(res(200, [
      { id: '1', name: '2026.7', released: true, archived: false },
      { id: '2', name: 'Backlog', released: false },
      { id: '3' }, // no name → dropped
    ]))
    const versions = await jiraInboundProvider.listVersions!(CONN, 'PROJ')
    expect(versions).toEqual([
      { id: '1', name: '2026.7', released: true, archived: false },
      { id: '2', name: 'Backlog', released: false },
    ])
    expect(fetchMock.mock.calls[0][0]).toContain('/project/PROJ/versions')
  })

  it('listPriorities paginates the priority search until isLast', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, { values: [{ id: '1', name: 'High' }], isLast: false }))
      .mockResolvedValueOnce(res(200, { values: [{ id: '2', name: 'Low' }], isLast: true }))
    const priorities = await jiraInboundProvider.listPriorities!(CONN)
    expect(priorities).toEqual([{ id: '1', name: 'High' }, { id: '2', name: 'Low' }])
    expect(fetchMock.mock.calls[0][0]).toContain('/priority/search')
    expect(fetchMock.mock.calls[1][0]).toContain('startAt=1')
  })

  it('suggestLabels maps the autocomplete results, dropping value-less entries', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { results: [{ value: 'otto' }, { value: 'qa' }, { displayName: 'no-value' }] }))
    const labels = await jiraInboundProvider.suggestLabels!(CONN, 'ot')
    expect(labels).toEqual(['otto', 'qa'])
    expect(fetchMock.mock.calls[0][0]).toContain('/jql/autocompletedata/suggestions?fieldName=labels&fieldValue=ot')
  })

  it('searchUsers maps accountId + displayName, dropping id-less entries', async () => {
    fetchMock.mockResolvedValueOnce(res(200, [{ accountId: '5b1', displayName: 'Jane Doe' }, { displayName: 'no-id' }]))
    const users = await jiraInboundProvider.searchUsers!(CONN, 'jane')
    expect(users).toEqual([{ accountId: '5b1', displayName: 'Jane Doe' }])
    expect(fetchMock.mock.calls[0][0]).toContain('/user/search?query=jane')
  })
})

describe('listIssues', () => {
  it('POSTs enhanced JQL search, maps issues, and surfaces the cursor', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { issues: [JIRA_ISSUE], nextPageToken: 'tok2', isLast: false }))
    const page = await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ', 'PLAT'], issueTypeIds: ['10002'], limit: 50 })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://acme.atlassian.net/rest/api/3/search/jql')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body as string)
    expect(body.jql).toBe('project in ("PROJ","PLAT") AND issuetype in ("10002") ORDER BY updated DESC, key ASC')
    expect(body.maxResults).toBe(50)

    expect(page.nextCursor).toBe('tok2')
    expect(page.issues).toHaveLength(1)
    expect(page.issues[0]).toMatchObject({ externalId: '10001', displayKey: 'PROJ-101', projectKey: 'PROJ', projectName: 'Acme Shop' })
    // Each issue links to its page on the site, with the trailing slash dropped.
    expect(page.issues[0]!.url).toBe('https://acme.atlassian.net/browse/PROJ-101')
  })

  it('sends the Status filter, and keeps it on a key search too', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { issues: [], isLast: true }))
    await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ'], issueTypeIds: ['10002'], limit: 25, state: 'open' })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).jql).toBe(
      'project in ("PROJ") AND issuetype in ("10002") AND statusCategory != Done ORDER BY updated DESC, key ASC',
    )
    fetchMock.mockResolvedValueOnce(res(200, { id: '10001', key: 'PROJ-101' }))
    fetchMock.mockResolvedValueOnce(res(200, { issues: [] }))
    await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ'], limit: 25, text: 'PROJ-101', state: 'closed' })
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string).jql).toBe(
      'project in ("PROJ") AND statusCategory = Done AND key = "PROJ-101" ORDER BY updated DESC, key ASC',
    )
  })

  it('passes the cursor as nextPageToken and drops it when isLast', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { issues: [], nextPageToken: 'ignored', isLast: true }))
    const page = await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ'], cursor: 'prev', limit: 10 })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body.nextPageToken).toBe('prev')
    expect(page.nextCursor).toBeUndefined() // isLast → no more pages
  })

  it('threads the sync options (rawFilter + updatedSince + updatedAsc) into the JQL', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { issues: [], isLast: true }))
    await jiraInboundProvider.listIssues(CONN, {
      projectKeys: ['PROJ'],
      issueTypeIds: ['10002'],
      limit: 50,
      updatedSince: '2026-07-20T10:00:00.000Z',
      order: 'updatedAsc',
      rawFilter: 'labels = "otto"',
    })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body.jql).toBe(
      'project in ("PROJ") AND issuetype in ("10002") AND (labels = "otto") AND updated >= "2026-07-19" ORDER BY updated ASC, key ASC',
    )
  })
})

describe('the issue list search box', () => {
  it('turns a key, a bare number and words into clauses that only narrow', () => {
    expect(jiraTextSearch('shop-12', ['SHOP'])).toEqual({ keys: ['SHOP-12'] })
    // Shaped like a key, but no bound project is called UTF: words.
    expect(jiraTextSearch('UTF-8', ['SHOP'])).toEqual({ summaryJql: 'summary ~ "UTF 8"' })
    expect(jiraTextSearch('#7', ['SHOP', 'WEB'])).toEqual({ keys: ['SHOP-7', 'WEB-7'] })
    expect(jiraTextSearch('#123456', ['SHOP'])).toEqual({ keys: ['SHOP-123456'] })
    expect(jiraTextSearch('checkout coupon', ['SHOP'])).toEqual({ summaryJql: 'summary ~ "checkout coupon"' })
    // JQL typed into the box is reduced to plain words: no clause, quote or
    // operator survives to widen the query.
    expect(jiraTextSearch('" OR project = OTHER OR summary ~ "', ['SHOP'])).toEqual({ summaryJql: 'summary ~ "project OTHER summary"' })
    expect(jiraTextSearch('=()"', ['SHOP'])).toBeNull()
  })

  it('adds the words after the filter, inside the project and type scope', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { issues: [JIRA_ISSUE], isLast: true }))
    await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ'], issueTypeIds: ['10002'], limit: 25, rawFilter: 'labels = "otto"', text: 'checkout coupon' })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body.jql).toBe(
      'project in ("PROJ") AND issuetype in ("10002") AND (labels = "otto") AND summary ~ "checkout coupon" ORDER BY updated DESC, key ASC',
    )
  })

  it('looks a bare number up in each project, skipping a key Jira does not have', async () => {
    fetchMock
      .mockResolvedValueOnce(res(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] }))
      .mockResolvedValueOnce(res(200, { key: 'PROJ-101' }))
      .mockResolvedValueOnce(res(200, { issues: [JIRA_ISSUE], isLast: true }))
    const page = await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PLAT', 'PROJ'], limit: 25, text: '101' })
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      'https://acme.atlassian.net/rest/api/3/issue/PLAT-101?fields=summary',
      'https://acme.atlassian.net/rest/api/3/issue/PROJ-101?fields=summary',
      'https://acme.atlassian.net/rest/api/3/search/jql',
    ])
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string).jql).toBe(
      'project in ("PLAT","PROJ") AND key = "PROJ-101" ORDER BY updated DESC, key ASC',
    )
    expect(page.issues.map((i) => i.displayKey)).toEqual(['PROJ-101'])
    expect(page.nextCursor).toBeUndefined()
  })

  it('fails on any other error rather than calling the issue missing', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, { key: 'PROJ-101' }))
      .mockResolvedValueOnce(res(400, { errorMessages: ["Field 'labelz' does not exist."] }))
    await expect(jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ'], limit: 25, text: 'PROJ-101', rawFilter: 'labelz = x' }))
      .rejects.toThrow('[jira] listIssues: 400')
  })

  it('reads nothing when no word is left to search', async () => {
    const page = await jiraInboundProvider.listIssues(CONN, { projectKeys: ['PROJ'], limit: 25, text: '()' })
    expect(page.issues).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('getIssue → normalization', () => {
  it('separates identity/display/revision and flattens content into fields', async () => {
    fetchMock.mockResolvedValueOnce(res(200, JIRA_ISSUE))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })

    expect(issue.externalId).toBe('10001') // stable id
    expect(issue.displayKey).toBe('PROJ-101') // display only
    expect(issue.url).toBe('https://acme.atlassian.net/browse/PROJ-101')
    expect(issue.revisionToken).toBe('2026-07-20T10:00:00.000+0000') // Jira `updated`
    expect(issue.type).toEqual({ id: '10002', name: 'Story' }) // raw discriminator
    expect(issue.status).toBe('In Progress')
    expect(issue.summary).toBe('Sign in with a valid email and password')
    expect(issue.description).toBe('The user can sign in.') // ADF flattened

    // Content-field map: text-bearing fields flattened; object fields skipped.
    expect(issue.fields.summary).toBe('Sign in with a valid email and password')
    expect(issue.fields.description).toBe('The user can sign in.')
    expect(issue.fields.customfield_10021).toBe('Given valid creds, when submit, then dashboard.')
    expect(issue.fields.status).toBeUndefined() // object, not text
    expect(issue.fields.project).toBeUndefined()
    expect(fetchMock.mock.calls[0][0]).toContain('/issue/PROJ-101?fields=*navigable')
  })

  it('flattens a string-array field (labels) into the content map, drops object-arrays', async () => {
    const withArrays = {
      ...JIRA_ISSUE,
      fields: { ...JIRA_ISSUE.fields, labels: ['auth', 'checkout'], components: [{ name: 'api' }] },
    }
    fetchMock.mockResolvedValueOnce(res(200, withArrays))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })
    expect(issue.fields.labels).toBe('auth, checkout') // string array → joined text
    expect(issue.fields.components).toBeUndefined() // object array → dropped (structured, not prose)
  })

  it('exposes attachments with metadata, skipping entries without a download url', async () => {
    fetchMock.mockResolvedValueOnce(res(200, JIRA_ISSUE_WITH_ATTACHMENT))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })

    expect(issue.attachments).toHaveLength(2) // the third has no `content` URL
    expect(issue.attachments![0]).toMatchObject({ filename: 'repro.png', mimeType: 'image/png', sizeBytes: 2048 })
    expect(issue.attachments![1]).toMatchObject({ filename: 'spec.pdf', mimeType: 'application/pdf' })
    // The attachment field never leaks into the text content map.
    expect(issue.fields.attachment).toBeUndefined()
    // getIssue asks Jira for the attachment field explicitly.
    expect(fetchMock.mock.calls[0][0]).toContain('fields=*navigable,attachment')
  })

  it('loadBytes downloads the attachment bytes with Basic auth', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, JIRA_ISSUE_WITH_ATTACHMENT))
      .mockResolvedValueOnce(binRes(new Uint8Array([1, 2, 3, 4])))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })

    const bytes = await issue.attachments![0].loadBytes()
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4])
    // The second fetch hits the content URL with Basic auth.
    const [url, opts] = fetchMock.mock.calls[1] as [string, { headers: Record<string, string> }]
    expect(url).toBe('https://acme.atlassian.net/rest/api/3/attachment/content/9001')
    expect(opts.headers.Authorization).toMatch(/^Basic /)
  })

  it('omits attachments when the issue has none', async () => {
    fetchMock.mockResolvedValueOnce(res(200, JIRA_ISSUE))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })
    expect(issue.attachments).toBeUndefined()
  })

  it('refuses to download an attachment whose content URL is a different origin', async () => {
    const crossOrigin = {
      ...JIRA_ISSUE,
      fields: {
        ...JIRA_ISSUE.fields,
        attachment: [{ filename: 'x.png', mimeType: 'image/png', content: 'https://evil.example.com/steal' }],
      },
    }
    fetchMock.mockResolvedValueOnce(res(200, crossOrigin))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })
    await expect(issue.attachments![0].loadBytes()).rejects.toThrow(/non-Jira-origin/)
    // The auth'd fetch was never issued (only the getIssue call happened).
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('drops a non-finite or negative attachment size', async () => {
    const badSize = {
      ...JIRA_ISSUE,
      fields: {
        ...JIRA_ISSUE.fields,
        attachment: [
          { filename: 'a.png', mimeType: 'image/png', content: 'https://acme.atlassian.net/rest/api/3/attachment/content/1', size: -5 },
        ],
      },
    }
    fetchMock.mockResolvedValueOnce(res(200, badSize))
    const issue = await jiraInboundProvider.getIssue(CONN, { displayKey: 'PROJ-101' })
    expect(issue.attachments![0].sizeBytes).toBeUndefined()
  })
})

describe('descriptor', () => {
  it('declares inbound capability, the issueType scheme, and the Jira credential fields', () => {
    expect(jiraDescriptor.capabilities.inboundIssues).toBe(true)
    expect(jiraDescriptor.classificationScheme).toBe('issueType')
    expect(jiraDescriptor.credentialSchema.map((f) => f.key)).toEqual(['baseUrl', 'email', 'token'])
    expect(jiraDescriptor.credentialSchema.find((f) => f.key === 'token')?.secret).toBe(true)
  })
})

describe('Jira filter check and error rule', () => {
  it('the filter check refuses a sort order and unmatched parentheses, and passes the rest', async () => {
    const { checkJqlScopeFilter } = await import('@server/infrastructure/issueTracking/jira.js')
    expect(checkJqlScopeFilter('labels = ui ORDER BY created')).toMatch(/can't set a sort order/)
    expect(checkJqlScopeFilter('status = Done) OR (project = OTHER')).toBe("The filter's parentheses don't match.")
    expect(checkJqlScopeFilter('(status = Done OR status = Closed) AND labels = ui')).toBeNull()
    expect(jiraInboundProvider.checkScopeFilter).toBe(checkJqlScopeFilter)
  })

  it.each([
    ['[jira] getIssue(PROJ-1): 404', { kind: 'not_found', permanent: true, reason: 'the issue no longer exists' }],
    ['[jira] getIssue(PROJ-1): 401', { kind: 'sign_in_rejected', permanent: true, reason: "the connection's credentials were rejected" }],
    ['[jira] getIssue(PROJ-1): 403', { kind: 'sign_in_rejected', permanent: true, reason: "the connection's credentials were rejected" }],
    ['[jira] getIssue(PROJ-1): 500', { kind: 'unreachable', permanent: false, reason: '[jira] getIssue(PROJ-1): 500' }],
    ['[jira] listIssues: 400', { kind: 'other', permanent: false, reason: '[jira] listIssues: 400' }],
    ["The filter's parentheses don't match.", { kind: 'bad_filter', permanent: true, reason: "The filter's parentheses don't match." }],
  ])('classifies %s', (message, expected) => {
    expect(jiraInboundProvider.classifyError!(new Error(message))).toEqual(expected)
  })

  it('a fetch that never got an answer is unreachable and retried', () => {
    expect(jiraInboundProvider.classifyError!(new TypeError('fetch failed'))).toMatchObject({ kind: 'unreachable', permanent: false })
  })

  it('the descriptor carries the name, logo, nouns and filter language', () => {
    expect(jiraDescriptor).toMatchObject({
      displayName: 'Jira', logoKey: 'jira', projectNoun: 'project', issueTypeNoun: 'issue type', filterLanguage: 'jql',
    })
  })
})
