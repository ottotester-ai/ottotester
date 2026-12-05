/**
 * The GitHub Issues adapter against recorded-style GitHub replies (fetch is
 * stubbed). Covers body sections, the change fingerprint, identity, the
 * merged listing (pull requests dropped, page budget, short and empty
 * pages), reads by handle, field discovery, and what GitHub's errors mean.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  githubInboundProvider,
  githubDescriptor,
  splitSections,
  revisionOf,
  normalizeIssue,
  classifyGitHubError,
  GitHubHttpError,
  NO_ISSUES_PERMISSION_MESSAGE,
  TOKEN_REJECTED_MESSAGE,
  TOKEN_NO_REPOSITORIES_MESSAGE,
  TOKEN_NO_ISSUES_MESSAGE,
  TOKEN_BUSY_MESSAGE,
  FILTER_WIDENS_MESSAGE,
  FILTER_SORT_MESSAGE,
  FILTER_QUOTE_MESSAGE,
  SEARCH_BUSY_MESSAGE,
  buildGitHubSearchQuery,
  checkGitHubFilterText,
  gitHubSearchBoxTerms,
  SearchBudgetError,
  SearchIncompleteError,
  TooManyAtOnceError,
  _resetGitHubFieldCache,
} from '@server/infrastructure/issueTracking/githubInbound.js'
import { InvalidCursorError, SignInUnavailableError, UNBALANCED_FILTER_MESSAGE, type ResolvedConnection } from '@server/infrastructure/issueTracking/inbound.js'
// The import list's sorting rule, so the count can be checked against what
// the list shows.
import { classifyExternalIssue, mappedClassifierIds } from '@server/application/issueTracking/binding.js'

const CONN: ResolvedConnection = {
  connectionId: 'c1',
  provider: 'github',
  credentials: { token: 'ghs_test', issuesPermission: 'read', account: 'acme' },
}

let seq = 0
function gh(repo: string, number: number, updated: string, extra: Record<string, unknown> = {}) {
  return {
    id: 1000 + ++seq,
    number,
    title: `issue ${number}`,
    body: '',
    state: 'open',
    state_reason: null,
    labels: [],
    updated_at: updated,
    repository_url: `https://api.github.com/repos/${repo}`,
    ...extra,
  }
}
const pr = (repo: string, number: number, updated: string) => gh(repo, number, updated, { pull_request: { url: 'x' } })

/** Route stubbed fetches by URL. Each route returns [body, nextUrl?]. */
function stubGitHub(routes: Array<[RegExp, () => [unknown, string?]]>) {
  const calls: string[] = []
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    calls.push(url)
    for (const [re, reply] of routes) {
      if (re.test(url)) {
        const [body, next] = reply()
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (next) headers.link = `<${next}>; rel="next"`
        return new Response(JSON.stringify(body), { status: 200, headers })
      }
    }
    return new Response('{}', { status: 404 })
  })
  return { calls, spy }
}

afterEach(() => vi.restoreAllMocks())
beforeEach(() => { seq = 0; _resetGitHubFieldCache() })

describe('splitSections', () => {
  it('keeps deeper headings and code inside a section, and stops at the next # or ##', () => {
    const body = [
      '## Acceptance criteria',
      '- signs in',
      '### Edge cases',
      '- wrong password',
      '```',
      '## Example',
      '```',
      '# Notes',
      'not part of it',
    ].join('\n')
    expect(splitSections(body)).toEqual([{
      id: 'section:acceptance criteria',
      name: 'Acceptance criteria',
      text: '- signs in\n### Edge cases\n- wrong password\n```\n## Example\n```',
    }])
  })

  it('drops template comments, skips dated stamp headings, and joins a repeated heading', () => {
    const body = [
      '<!-- describe the change -->',
      '## CLAUDE — 2026-10-24',
      'a stamp',
      '## Steps to reproduce',
      '1. open',
      '## steps  to REPRODUCE',
      '2. click',
    ].join('\n')
    expect(splitSections(body)).toEqual([{ id: 'section:steps to reproduce', name: 'Steps to reproduce', text: '1. open\n\n2. click' }])
  })

  it('treats an underlined heading as text, and leaves out an empty section', () => {
    expect(splitSections('Title\n---\n## Empty\n\n## Kept\nyes')).toEqual([{ id: 'section:kept', name: 'Kept', text: 'yes' }])
  })
})

describe('the change fingerprint', () => {
  const base = gh('acme/web', 1, '2026-07-01T00:00:00Z', { body: '- [ ] one\n<!-- hint -->', labels: [{ id: 5, name: 'bug' }] })

  it('ignores a ticked checkbox and an edited comment hint', () => {
    expect(revisionOf({ ...base, body: '- [x] one\n<!-- other hint -->' } as never)).toBe(revisionOf(base as never))
  })

  it('moves with the title, the body, the labels and the state', () => {
    const r = revisionOf(base as never)
    expect(revisionOf({ ...base, title: 'new' } as never)).not.toBe(r)
    expect(revisionOf({ ...base, body: '- [ ] two' } as never)).not.toBe(r)
    expect(revisionOf({ ...base, labels: [{ id: 6, name: 'x' }] } as never)).not.toBe(r)
    expect(revisionOf({ ...base, state: 'closed', state_reason: 'not_planned' } as never)).not.toBe(r)
  })
})

describe('normalizeIssue', () => {
  it('names the issue by owner/repo#number, keeps a rename-proof handle, and marks not planned', () => {
    const issue = normalizeIssue('c1', '77', gh('acme/web', 7, '2026-07-01T00:00:00Z', {
      state: 'closed', state_reason: 'not_planned', labels: [{ id: 5, name: 'enhancement' }],
      body: '## Acceptance criteria\nworks',
    }) as never)
    expect(issue).toMatchObject({
      displayKey: 'acme/web#7', projectKey: '77', projectName: 'acme/web', readHandle: '77/7',
      notPlanned: true, status: 'Closed · not planned', labels: [{ id: '5', name: 'enhancement' }],
    })
    expect(issue.fields['section:acceptance criteria']).toBe('works')
  })

  it("links to the issue's page from GitHub's own address, and only an http or https one", () => {
    const page = 'https://github.com/acme/web/issues/7'
    expect(normalizeIssue('c1', '77', gh('acme/web', 7, '2026-07-01T00:00:00Z', { html_url: page }) as never).url).toBe(page)
    expect(normalizeIssue('c1', '77', gh('acme/web', 7, '2026-07-01T00:00:00Z') as never).url).toBeUndefined()
    expect(normalizeIssue('c1', '77', gh('acme/web', 7, '2026-07-01T00:00:00Z', { html_url: 'javascript:alert(1)' }) as never).url).toBeUndefined()
  })
})

/** An in-memory GitHub issue list: items per repository, served the way
 * GitHub's list is (updated time ascending, `since` inclusive, numbered
 * pages of `per_page`). Tests change `repos` between calls to simulate
 * edits. */
function serveRepos(repos: Record<string, Array<ReturnType<typeof gh>>>) {
  const calls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    calls.push(url.toString())
    const m = /\/repositories\/(\d+)\/issues$/.exec(url.pathname)
    if (!m) return new Response('{}', { status: 404 })
    const since = url.searchParams.get('since')
    const per = Number(url.searchParams.get('per_page') ?? '30')
    const page = Number(url.searchParams.get('page') ?? '1')
    const all = [...(repos[m[1]!] ?? [])]
      .filter((i) => !since || i.updated_at >= since)
      .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.id - b.id))
    return new Response(JSON.stringify(all.slice((page - 1) * per, page * per)), { status: 200 })
  })
  return calls
}

describe('listIssues — merged across repositories', () => {
  it('merges by update time, drops pull requests, and keeps same-numbered issues from two repositories apart', async () => {
    serveRepos({
      1: [gh('a/x', 7, '2026-07-01T00:00:00Z'), pr('a/x', 8, '2026-07-02T00:00:00Z'), gh('a/x', 9, '2026-07-04T00:00:00Z')],
      2: [gh('b/y', 7, '2026-07-03T00:00:00Z')],
    })
    const page = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1', '2'], limit: 10 })
    expect(page.issues.map((i) => i.displayKey)).toEqual(['a/x#7', 'b/y#7', 'a/x#9'])
    expect(page.nextCursor).toBeUndefined()
  })

  it('ends a page short when the GitHub page budget runs out, and carries on from the cursor', async () => {
    // 1,000 pull requests (ten GitHub pages), then one issue.
    const prs = Array.from({ length: 1000 }, (_, i) => pr('a/x', i + 1, `2026-07-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`))
    serveRepos({ 1: [...prs, gh('a/x', 5000, '2026-07-02T00:00:00Z')] })
    const first = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 50 })
    expect(first.issues).toEqual([])
    expect(first.nextCursor).toBeDefined()
    const second = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 50, cursor: first.nextCursor })
    expect(second.issues.map((i) => i.displayKey)).toEqual(['a/x#5000'])
    expect(second.nextCursor).toBeUndefined()
  })

  it("asks each repository for the Status filter's issues, and refuses a page value made for another Status", async () => {
    const calls = serveRepos({ 1: [gh('a/x', 1, '2026-07-01T00:00:00Z'), gh('a/x', 2, '2026-07-02T00:00:00Z')] })
    const first = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, state: 'open' })
    expect(new URL(calls[0]!).searchParams.get('state')).toBe('open')
    const second = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, state: 'open', cursor: first.nextCursor })
    expect(second.issues.map((i) => i.displayKey)).toEqual(['a/x#2'])
    expect(new URL(calls.at(-1)!).searchParams.get('state')).toBe('open')
    await expect(githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, cursor: first.nextCursor }))
      .rejects.toBeInstanceOf(InvalidCursorError)
    await expect(githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, state: 'closed', cursor: first.nextCursor }))
      .rejects.toBeInstanceOf(InvalidCursorError)
    // Without the filter, both open and closed issues are asked for, as before.
    await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1 })
    expect(new URL(calls.at(-1)!).searchParams.get('state')).toBe('all')
  })

  it('stops at the limit and resumes without repeating or skipping an issue', async () => {
    serveRepos({ 1: [gh('a/x', 1, '2026-07-01T00:00:00Z'), gh('a/x', 2, '2026-07-02T00:00:00Z'), gh('a/x', 3, '2026-07-03T00:00:00Z')] })
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 2 })
    const p2 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 2, cursor: p1.nextCursor })
    expect([...p1.issues, ...p2.issues].map((i) => i.displayKey)).toEqual(['a/x#1', 'a/x#2', 'a/x#3'])
  })

  it('an issue edited between pages moves later and none is skipped', async () => {
    const a = gh('a/x', 1, '2026-07-01T00:00:00Z')
    const b = gh('a/x', 2, '2026-07-02T00:00:00Z')
    const c = gh('a/x', 3, '2026-07-03T00:00:00Z')
    const repos = { 1: [a, b, c] }
    serveRepos(repos)
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1 })
    expect(p1.issues.map((i) => i.displayKey)).toEqual(['a/x#1'])
    // A is edited: it now sorts last. With a page offset, B would be skipped.
    repos[1] = [b, c, { ...a, updated_at: '2026-07-09T00:00:00Z' }]
    const rest: string[] = []
    let cursor = p1.nextCursor
    while (cursor) {
      const p = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, cursor })
      rest.push(...p.issues.map((i) => i.displayKey))
      cursor = p.nextCursor
    }
    expect(rest).toEqual(['a/x#2', 'a/x#3', 'a/x#1'])
  })

  it('reads past more than a page of issues sharing one update time', async () => {
    const same = Array.from({ length: 150 }, (_, i) => gh('a/x', i + 1, '2026-07-01T00:00:00Z'))
    serveRepos({ 1: [...same, gh('a/x', 999, '2026-07-02T00:00:00Z')] })
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const p = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 40, ...(cursor ? { cursor } : {}) })
      seen.push(...p.issues.map((i) => i.displayKey))
      cursor = p.nextCursor
    } while (cursor)
    expect(seen).toHaveLength(151)
    expect(new Set(seen).size).toBe(151)
    expect(seen.at(-1)).toBe('a/x#999')
  })

  it('reports a recheck time when an item of a group read by page number is edited during the listing', async () => {
    const T = '2026-07-01T00:00:00Z'
    const group = Array.from({ length: 150 }, (_, i) => gh('a/x', i + 1, T))
    const repos = { 1: [...group] }
    serveRepos(repos)
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 100 })
    const p2 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 10, cursor: p1.nextCursor })
    expect(p2.issues.map((i) => i.displayKey)).toContain('a/x#101')
    // An issue already used is edited: it leaves the group for a later time.
    repos[1] = [...group.slice(1), { ...group[0]!, updated_at: '2026-07-09T00:00:00Z' }]
    let cursor = p2.nextCursor
    let last: Awaited<ReturnType<typeof githubInboundProvider.listIssues>> | undefined
    while (cursor) {
      last = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 100, cursor })
      cursor = last.nextCursor
    }
    expect(last?.issues.map((i) => i.displayKey)).toContain('a/x#1')
    expect(last?.recheckFrom).toBe(T)
  })

  it('reports no recheck time when nothing in the group changed', async () => {
    const group = Array.from({ length: 150 }, (_, i) => gh('a/x', i + 1, '2026-07-01T00:00:00Z'))
    serveRepos({ 1: [...group, gh('a/x', 999, '2026-07-02T00:00:00Z')] })
    let cursor: string | undefined
    let page: Awaited<ReturnType<typeof githubInboundProvider.listIssues>>
    do {
      page = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 60, ...(cursor ? { cursor } : {}) })
      expect(page.recheckFrom).toBeUndefined()
      cursor = page.nextCursor
    } while (cursor)
  })

  it('refuses a cursor made for other repositories, or a garbled one, without reading GitHub', async () => {
    const { InvalidCursorError } = await import('@server/infrastructure/issueTracking/inbound.js')
    const calls = serveRepos({ 1: [gh('a/x', 1, '2026-07-01T00:00:00Z'), gh('a/x', 2, '2026-07-02T00:00:00Z')], 2: [] })
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1 })
    calls.length = 0
    for (const projectKeys of [['2'], ['1', '2']]) {
      await expect(githubInboundProvider.listIssues(CONN, { projectKeys, limit: 1, cursor: p1.nextCursor })).rejects.toBeInstanceOf(InvalidCursorError)
    }
    await expect(githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(InvalidCursorError)
    expect(calls).toEqual([])
    // The same repositories, in another order, are fine.
    expect((await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, cursor: p1.nextCursor })).issues.map((i) => i.displayKey)).toEqual(['a/x#2'])
  })

  it('refuses a stored filter that could widen the search, without reading GitHub', async () => {
    const calls = serveRepos({ 1: [] })
    await expect(githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 5, rawFilter: 'repo:other/x' }))
      .rejects.toThrow(FILTER_WIDENS_MESSAGE)
    expect(calls).toEqual([])
    expect(classifyGitHubError(await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 5, rawFilter: 'is:pr' }).catch((e) => e)))
      .toMatchObject({ kind: 'bad_filter', permanent: true })
  })
})

describe('the scope filter text', () => {
  it.each([
    ['label:bug', null],
    ['label:"repo:tools"', null],
    ['(label:a OR label:b) -label:wontfix no:assignee', null],
    ['repo:acme/other', FILTER_WIDENS_MESSAGE],
    ['label:a OR org:acme', FILTER_WIDENS_MESSAGE],
    ['-user:someone', FILTER_WIDENS_MESSAGE],
    ['is:pr', FILTER_WIDENS_MESSAGE],
    ['type:pr label:x', FILTER_WIDENS_MESSAGE],
    ['sort:created-asc', FILTER_SORT_MESSAGE],
    ['label:a) OR (label:b', UNBALANCED_FILTER_MESSAGE],
    ['(label:a', UNBALANCED_FILTER_MESSAGE],
    ['label:"open', FILTER_QUOTE_MESSAGE],
  ])('%s', (text, expected) => {
    expect(checkGitHubFilterText(text)).toBe(expected)
    expect(githubInboundProvider.checkScopeFilter!(text)).toBe(expected)
  })

  it('builds one query: issues only, the repositories as one group, the filter in its own parentheses', () => {
    expect(buildGitHubSearchQuery(['a/x', 'b/y'], 'label:a OR label:b', { updatedFrom: '2026-07-01T00:00:00Z' }))
      .toBe('is:issue (repo:a/x OR repo:b/y) (label:a OR label:b) updated:>=2026-07-01T00:00:00Z')
    expect(buildGitHubSearchQuery(['a/x'], '  ')).toBe('is:issue repo:a/x')
    expect(buildGitHubSearchQuery(['a/x'], 'label:z', { updatedAt: '2026-07-01T00:00:00Z', createdFrom: '2026-06-01T00:00:00Z' }))
      .toBe('is:issue repo:a/x (label:z) updated:2026-07-01T00:00:00Z..2026-07-01T00:00:00Z created:>=2026-06-01T00:00:00Z')
  })

  it("adds the list's Status filter after the admin's filter", () => {
    expect(buildGitHubSearchQuery(['a/x'], 'label:z', { state: 'open', updatedFrom: '2026-07-01T00:00:00Z' }))
      .toBe('is:issue repo:a/x (label:z) state:open updated:>=2026-07-01T00:00:00Z')
    expect(buildGitHubSearchQuery(['a/x'], '', { state: 'closed' })).toBe('is:issue repo:a/x state:closed')
  })

  it('adds each repository its own labels, as one group after the filter, each name quoted', () => {
    expect(buildGitHubSearchQuery(['a/x'], 'is:closed', { labels: [{ repo: 'a/x', names: ['type:bug', 'type:feature'] }] }))
      .toBe('is:issue repo:a/x (is:closed) (repo:a/x (label:"type:bug" OR label:"type:feature"))')
    expect(buildGitHubSearchQuery(['a/x', 'b/y', 'c/z'], '', {
      labels: [{ repo: 'a/x', names: ['bug', 'feature'] }, { repo: 'b/y', names: [] }, { repo: 'c/z', names: ['needs review'] }],
      updatedFrom: '2026-07-01T00:00:00Z',
    })).toBe(
      'is:issue (repo:a/x OR repo:b/y OR repo:c/z) ((repo:a/x (label:"bug" OR label:"feature")) OR (repo:c/z label:"needs review")) updated:>=2026-07-01T00:00:00Z',
    )
    expect(buildGitHubSearchQuery(['a/x'], 'is:closed', { labels: [{ repo: 'a/x', names: [] }] })).toBe('is:issue repo:a/x (is:closed)')
  })

  it('puts a label name with a double quote in single quotes, and leaves out one with both kinds', () => {
    // Search has no escape character: a backslash is an ordinary character.
    expect(buildGitHubSearchQuery(['a/x'], '', { labels: [{ repo: 'a/x', names: ['say "hi"', "won't fix", 'a\\b'] }] }))
      .toBe(`is:issue repo:a/x (repo:a/x (label:'say "hi"' OR label:"won't fix" OR label:"a\\b"))`)
    expect(buildGitHubSearchQuery(['a/x', 'b/y'], '', {
      labels: [{ repo: 'a/x', names: ['bug'] }, { repo: 'b/y', names: [`it's "odd"`] }],
    })).toBe('is:issue (repo:a/x OR repo:b/y) (repo:a/x label:"bug")')
  })
})

/** An in-memory GitHub search over `issues`, read the way GitHub reads it:
 * the repository group and time terms of `q`, `sort` ascending, numbered
 * pages, and no page past 1,000 results. The filter text is not
 * interpreted: every stored issue matches it. */
function serveSearch(world: {
  names: Record<string, string>
  issues: Array<ReturnType<typeof gh> & { created_at: string }>
  /** Each repository's labels, by repository id. */
  labels?: Record<string, Array<{ id: number; name: string }>>
  incompleteOnce?: boolean
  /** Runs before the nth search (1-based) is answered, to change the world. */
  beforeSearch?: (n: number, url: URL) => void
}) {
  const searches: URL[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    const labelsOf = /^\/repositories\/(\d+)\/labels$/.exec(url.pathname)
    if (labelsOf) return new Response(JSON.stringify(world.labels?.[labelsOf[1]!] ?? []), { status: 200 })
    const byId = /^\/repositories\/(\d+)$/.exec(url.pathname)
    if (byId) {
      const name = world.names[byId[1]!]
      return name ? new Response(JSON.stringify({ id: Number(byId[1]), full_name: name }), { status: 200 }) : new Response('{}', { status: 404 })
    }
    const byName = /^\/repos\/(.+)$/.exec(url.pathname)
    if (byName) {
      const id = Object.entries(world.names).find(([, n]) => n === byName[1])?.[0]
      return new Response(JSON.stringify({ id: Number(id) }), { status: 200 })
    }
    if (url.pathname !== '/search/issues') return new Response('{}', { status: 404 })
    searches.push(url)
    world.beforeSearch?.(searches.length, url)
    if (world.incompleteOnce) {
      world.incompleteOnce = false
      return new Response(JSON.stringify({ total_count: 1, incomplete_results: true, items: [] }), { status: 200 })
    }
    const q = url.searchParams.get('q')!
    const repos = [...q.matchAll(/repo:([^\s()]+)/g)].map((m) => m[1])
    const updFrom = /updated:>=(\S+)/.exec(q)?.[1]
    const updAt = /updated:(\S+)\.\.\S+/.exec(q)?.[1]
    const crFrom = /created:>=(\S+)/.exec(q)?.[1]
    const crAt = /created:(\S+)\.\.\S+/.exec(q)?.[1]
    const sort = url.searchParams.get('sort') === 'created' ? 'created_at' : 'updated_at'
    const per = Number(url.searchParams.get('per_page'))
    const page = Number(url.searchParams.get('page') ?? '1')
    if (page * per > 1000 && per === 100) return new Response(JSON.stringify({ message: 'Only the first 1000 search results are available' }), { status: 422 })
    // The count's label group is read, per repository: `repo:a/x label:"n"`
    // or `repo:a/x (label:"n" OR label:"m")`. Its names are quoted, which the
    // filters in these tests never are.
    const labelsByRepo = new Map<string, string[]>()
    for (const m of q.matchAll(/repo:([^\s()]+) (?:label:"([^"]+)"|\(((?:label:"[^"]+"(?: OR )?)+)\))/g)) {
      labelsByRepo.set(m[1]!, m[2] ? [m[2]] : [...m[3]!.matchAll(/label:"([^"]+)"/g)].map((x) => x[1]!))
    }
    const repoOf = (i: { repository_url: string }) => i.repository_url.replace('https://api.github.com/repos/', '')
    const rows = world.issues
      .filter((i) => repos.includes(repoOf(i)))
      .filter((i) => labelsByRepo.size === 0
        || (i.labels as Array<{ name: string }>).some((l) => labelsByRepo.get(repoOf(i))?.includes(l.name)))
      .filter((i) => (!updFrom || i.updated_at >= updFrom) && (!updAt || i.updated_at === updAt) && (!crFrom || i.created_at >= crFrom) && (!crAt || i.created_at === crAt))
      .sort((a, b) => (a[sort] < b[sort] ? -1 : a[sort] > b[sort] ? 1 : a.id - b.id))
    return new Response(JSON.stringify({
      total_count: rows.length, incomplete_results: false, items: rows.slice((page - 1) * per, page * per),
    }), { status: 200 })
  })
  return searches
}

const ghc = (repo: string, number: number, updated: string, created = updated) => ({ ...gh(repo, number, updated), created_at: created })
const NAMES = { 1: 'a/x', 2: 'b/y', 3: 'c/z' }
const drain = async (opts: Parameters<typeof githubInboundProvider.listIssues>[1]) => {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    let p: Awaited<ReturnType<typeof githubInboundProvider.listIssues>>
    try {
      p = await githubInboundProvider.listIssues(CONN, { ...opts, ...(cursor ? { cursor } : {}) })
    } catch (err) {
      // Out of searches for this minute: wait for the budget, as sync does.
      if (!(err instanceof SearchBudgetError)) throw err
      vi.setSystemTime(err.retryAt.getTime() + 1)
      continue
    }
    keys.push(...p.issues.map((i) => i.displayKey))
    cursor = p.nextCursor
  } while (cursor)
  return keys
}

describe('listIssues — with a scope filter (GitHub search)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-25T12:00:00Z') }) })
  afterEach(() => { vi.useRealTimers() })

  it('searches only the bound repositories, oldest change first, and resumes by time', async () => {
    const searches = serveSearch({
      names: NAMES,
      issues: [
        ghc('a/x', 1, '2026-07-01T00:00:00Z'), ghc('b/y', 1, '2026-07-02T00:00:00Z'),
        ghc('c/z', 1, '2026-07-03T00:00:00Z'), ghc('a/x', 2, '2026-07-04T00:00:00Z'),
      ],
    })
    expect(await drain({ projectKeys: ['1', '2'], limit: 1, rawFilter: 'label:bug' })).toEqual(['a/x#1', 'b/y#1', 'a/x#2'])
    const q = searches[0]!.searchParams
    expect(q.get('q')).toBe('is:issue (repo:a/x OR repo:b/y) (label:bug)')
    expect(q.get('advanced_search')).toBe('true')
    expect([q.get('sort'), q.get('order')]).toEqual(['updated', 'asc'])
    // Later reads ask from the last time used, from the first page.
    expect(searches[1]!.searchParams.get('q')).toContain('updated:>=2026-07-01T00:00:00Z')
    expect(searches.every((s) => !s.searchParams.has('page'))).toBe(true)
  })

  it("keeps the Status filter on every search of the listing", async () => {
    const searches = serveSearch({
      names: NAMES,
      issues: [ghc('a/x', 1, '2026-07-01T00:00:00Z'), ghc('a/x', 2, '2026-07-02T00:00:00Z')],
    })
    expect(await drain({ projectKeys: ['1'], limit: 1, rawFilter: 'label:bug', state: 'closed' })).toEqual(['a/x#1', 'a/x#2'])
    expect(searches[0]!.searchParams.get('q')).toBe('is:issue repo:a/x (label:bug) state:closed')
    expect(searches.every((s) => s.searchParams.get('q')!.includes(' state:closed'))).toBe(true)
  })

  it('reads a window of 1,500 issues, past the 1,000 a search can return', async () => {
    const issues = Array.from({ length: 1500 }, (_, k) => ghc('a/x', k + 1, new Date(Date.UTC(2026, 6, 1) + k * 1000).toISOString().replace('.000Z', 'Z')))
    serveSearch({ names: NAMES, issues })
    const keys = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(keys).toHaveLength(1500)
    expect(new Set(keys).size).toBe(1500)
  })

  it('reads more than 1,000 issues updated in one second by creation time', async () => {
    const T = '2026-07-01T00:00:00Z'
    const issues = [
      ...Array.from({ length: 1200 }, (_, k) => ghc('a/x', k + 1, T, new Date(Date.UTC(2026, 0, 1) + k * 1000).toISOString().replace('.000Z', 'Z'))),
      ghc('a/x', 5000, '2026-07-02T00:00:00Z'),
    ]
    const searches = serveSearch({ names: NAMES, issues })
    const keys = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(keys).toHaveLength(1201)
    expect(new Set(keys).size).toBe(1201)
    expect(keys.at(-1)).toBe('a/x#5000')
    expect(searches.some((s) => s.searchParams.get('sort') === 'created')).toBe(true)
  })

  it.each([999, 1000])('reads all of %i issues created and updated in the same second', async (n) => {
    const T = '2026-07-01T00:00:00Z'
    serveSearch({ names: NAMES, issues: [...Array.from({ length: n }, (_, k) => ghc('a/x', k + 1, T, T)), ghc('a/x', 5000, '2026-07-02T00:00:00Z')] })
    const keys = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(new Set(keys).size).toBe(n + 1)
    expect(keys.at(-1)).toBe('a/x#5000')
  })

  it('stops with "too many at once" when more than 1,000 were created and updated in the same second', async () => {
    const T = '2026-07-01T00:00:00Z'
    serveSearch({ names: NAMES, issues: Array.from({ length: 1001 }, (_, k) => ghc('a/x', k + 1, T, T)) })
    const err = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' }).catch((e) => e)
    expect(err).toBeInstanceOf(TooManyAtOnceError)
    expect(classifyGitHubError(err)).toMatchObject({ kind: 'too_many_at_once', permanent: false })
  })

  it('reads 1,200 issues in one update second split 900 and 300 across two creation seconds', async () => {
    const T = '2026-07-01T00:00:00Z'
    const issues = [
      ...Array.from({ length: 900 }, (_, k) => ghc('a/x', k + 1, T, '2026-01-01T00:00:00Z')),
      ...Array.from({ length: 300 }, (_, k) => ghc('a/x', 901 + k, T, '2026-01-02T00:00:00Z')),
    ]
    serveSearch({ names: NAMES, issues })
    const keys = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(new Set(keys).size).toBe(1200)
  })

  it('reads 1,200 issues in one update second split 1,000 and 200 across two creation seconds', async () => {
    const T = '2026-07-01T00:00:00Z'
    serveSearch({
      names: NAMES,
      issues: [
        ...Array.from({ length: 1000 }, (_, k) => ghc('a/x', k + 1, T, '2026-01-01T00:00:00Z')),
        ...Array.from({ length: 200 }, (_, k) => ghc('a/x', 1001 + k, T, '2026-01-02T00:00:00Z')),
      ],
    })
    const keys = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(new Set(keys).size).toBe(1200)
  })

  it('stops when one creation second within one update second holds more than 1,000', async () => {
    const T = '2026-07-01T00:00:00Z'
    serveSearch({
      names: NAMES,
      issues: [
        ...Array.from({ length: 1001 }, (_, k) => ghc('a/x', k + 1, T, '2026-01-01T00:00:00Z')),
        ...Array.from({ length: 50 }, (_, k) => ghc('a/x', 2001 + k, T, '2026-01-02T00:00:00Z')),
      ],
    })
    expect(await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' }).catch((e) => e)).toBeInstanceOf(TooManyAtOnceError)
  })

  it('an issue leaving the search during the creation-time pass does not hide another', async () => {
    const T = '2026-07-01T00:00:00Z'
    let createdSearches = 0
    const world = {
      names: NAMES,
      // The first 1,000 by update order were created later than the last 200.
      issues: [
        ...Array.from({ length: 1000 }, (_, k) => ghc('a/x', k + 1, T, '2026-01-02T00:00:00Z')),
        ...Array.from({ length: 200 }, (_, k) => ghc('a/x', 1001 + k, T, '2026-01-01T00:00:00Z')),
      ],
      // Issue 1001, read on the creation pass's first page, leaves before its
      // second page: issue 1101 shifts onto the page already read.
      beforeSearch: (_n: number, url: URL) => {
        if (url.searchParams.get('sort') !== 'created' || url.searchParams.get('page') !== '2') return
        createdSearches++
        if (createdSearches === 1) world.issues = world.issues.filter((i) => i.number !== 1001)
      },
    }
    serveSearch(world)
    const keys = await drain({ projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(keys).toContain('a/x#1101')
    expect(new Set(keys).size).toBe(1200)
  })

  it('an issue leaving the search on the last pages of the listing does not hide another', async () => {
    const T = '2026-07-01T00:00:00Z'
    const world = {
      names: NAMES,
      issues: Array.from({ length: 150 }, (_, k) => ghc('a/x', k + 1, T, new Date(Date.UTC(2026, 0, 1) + k * 1000).toISOString().replace('.000Z', 'Z'))),
      beforeSearch: (n: number) => { if (n === 3) world.issues = world.issues.filter((i) => i.number !== 1) },
    }
    serveSearch(world)
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    const rest: string[] = []
    let cursor = p1.nextCursor
    while (cursor) {
      const p = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 100, rawFilter: 'label:bug', cursor })
      rest.push(...p.issues.map((i) => i.displayKey))
      cursor = p.nextCursor
    }
    expect(rest).toContain('a/x#101')
    expect(new Set([...p1.issues.map((i) => i.displayKey), ...rest]).size).toBe(150)
  })

  it('an issue that leaves the search between pages of one second does not hide another', async () => {
    const T = '2026-07-01T00:00:00Z'
    const world = {
      names: NAMES,
      issues: [
        ...Array.from({ length: 150 }, (_, k) => ghc('a/x', k + 1, T, new Date(Date.UTC(2026, 0, 1) + k * 1000).toISOString().replace('.000Z', 'Z'))),
        ghc('a/x', 5000, '2026-07-02T00:00:00Z'),
      ],
      // After the first page is read and used, issue 1 loses the filter's
      // label: it leaves the results, and the second page starts one later.
      beforeSearch: (n: number) => { if (n === 3) world.issues = world.issues.filter((i) => i.number !== 1) },
    }
    serveSearch(world)
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 100, rawFilter: 'label:bug' })
    expect(p1.issues).toHaveLength(100)
    const rest: string[] = []
    let cursor = p1.nextCursor
    while (cursor) {
      const p = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 100, rawFilter: 'label:bug', cursor })
      rest.push(...p.issues.map((i) => i.displayKey))
      cursor = p.nextCursor
    }
    // Issue 101 moved onto the first page when issue 1 left; it is still read.
    expect(rest).toContain('a/x#101')
    expect(new Set([...p1.issues.map((i) => i.displayKey), ...rest]).size).toBe(151)
    expect(rest.at(-1)).toBe('a/x#5000')
  })

  it("doesn't count a reply marked incomplete as read", async () => {
    serveSearch({ names: NAMES, incompleteOnce: true, issues: [ghc('a/x', 1, '2026-07-01T00:00:00Z')] })
    const err = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 10, rawFilter: 'label:bug' }).catch((e) => e)
    expect(err).toBeInstanceOf(SearchIncompleteError)
    expect(classifyGitHubError(err)).toMatchObject({ kind: 'unreachable', permanent: false })
    // Asked again, it reads the issue.
    expect(await drain({ projectKeys: ['1'], limit: 10, rawFilter: 'label:bug' })).toEqual(['a/x#1'])
  })

  it('stops at the search budget and waits for it, as a rate limit', async () => {
    const issues = Array.from({ length: 40 }, (_, k) => ghc('a/x', k + 1, new Date(Date.UTC(2026, 6, 1) + k * 1000).toISOString().replace('.000Z', 'Z')))
    const searches = serveSearch({ names: NAMES, issues })
    let cursor: string | undefined
    let err: unknown
    for (let i = 0; i < 40 && !err; i++) {
      try {
        const p = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, rawFilter: 'label:bug', ...(cursor ? { cursor } : {}) })
        cursor = p.nextCursor
      } catch (e) { err = e }
    }
    expect(searches).toHaveLength(30)
    expect(err).toBeInstanceOf(SearchBudgetError)
    const c = classifyGitHubError(err)
    expect(c.kind).toBe('rate_limited')
    expect(c.retryAt!.getTime()).toBeLessThanOrEqual(Date.now() + 60_000)
  })

  it('refuses a cursor made for another filter', async () => {
    const { InvalidCursorError } = await import('@server/infrastructure/issueTracking/inbound.js')
    serveSearch({ names: NAMES, issues: [ghc('a/x', 1, '2026-07-01T00:00:00Z'), ghc('a/x', 2, '2026-07-02T00:00:00Z')] })
    const p1 = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, rawFilter: 'label:bug' })
    await expect(githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, rawFilter: 'label:other', cursor: p1.nextCursor }))
      .rejects.toBeInstanceOf(InvalidCursorError)
    await expect(githubInboundProvider.listIssues(CONN, { projectKeys: ['1'], limit: 1, cursor: p1.nextCursor }))
      .rejects.toBeInstanceOf(InvalidCursorError)
  })

  it('says a repository it can no longer see, like the plain listing does', async () => {
    serveSearch({ names: { 1: 'a/x' }, issues: [] })
    const err = await githubInboundProvider.listIssues(CONN, { projectKeys: ['1', '9'], limit: 1, rawFilter: 'label:bug' }).catch((e) => e)
    expect(classifyGitHubError(err)).toMatchObject({ kind: 'project_not_visible', subject: '9' })
  })
})

describe('validateScopeFilter', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-25T12:00:00Z') }) })
  afterEach(() => { vi.useRealTimers() })

  // Each repository's own labels: a/x, b/y and c/z each have a `type:bug`,
  // with ids 11, 21 and 31.
  const LABELS = {
    '1': [{ id: 11, name: 'type:bug' }, { id: 12, name: 'type:feature' }, { id: 13, name: 'question' }],
    '2': [{ id: 21, name: 'type:bug' }],
    '3': [{ id: 31, name: 'type:bug' }],
  }
  /** The issue with its repository's labels of these names, ids and all, as
   * GitHub returns them. */
  const labeled = (i: ReturnType<typeof ghc>, ...names: string[]) => {
    const repoId = Object.entries(NAMES).find(([, n]) => i.repository_url.endsWith(`/repos/${n}`))![0] as keyof typeof LABELS
    return { ...i, labels: names.map((name) => LABELS[repoId].find((l) => l.name === name)!) as never[] }
  }

  it('counts the matches in the bound repositories, and remembers the count for a minute', async () => {
    const searches = serveSearch({
      names: NAMES,
      labels: LABELS,
      issues: [
        labeled(ghc('a/x', 1, '2026-07-01T00:00:00Z'), 'type:bug'),
        labeled(ghc('b/y', 2, '2026-07-01T00:00:00Z'), 'type:bug'),
        labeled(ghc('c/z', 3, '2026-07-01T00:00:00Z'), 'type:bug'),
      ],
    })
    const opts = { projectKeys: ['1', '2'], issueTypeIds: ['11', '21'], rawFilter: 'label:bug' }
    expect(await githubInboundProvider.validateScopeFilter!(CONN, opts)).toEqual({ ok: true, count: 2 })
    expect(await githubInboundProvider.validateScopeFilter!(CONN, opts)).toEqual({ ok: true, count: 2 })
    expect(searches).toHaveLength(1)
    expect(searches[0]!.searchParams.get('per_page')).toBe('1')
  })

  it('counts only issues carrying a label set to requirement or defect, as the import list shows', async () => {
    const searches = serveSearch({
      names: NAMES,
      labels: LABELS,
      issues: [
        labeled(ghc('a/x', 1, '2026-07-01T00:00:00Z'), 'type:bug'),
        labeled(ghc('a/x', 2, '2026-07-01T00:00:00Z'), 'type:feature'),
        labeled(ghc('a/x', 3, '2026-07-01T00:00:00Z'), 'type:bug', 'type:feature'),
        labeled(ghc('a/x', 4, '2026-07-01T00:00:00Z'), 'type:feature', 'question'),
        labeled(ghc('a/x', 5, '2026-07-01T00:00:00Z'), 'question'),
        ghc('a/x', 6, '2026-07-01T00:00:00Z'),
        ghc('a/x', 7, '2026-07-01T00:00:00Z'),
      ],
    })
    // 99 is a deleted label: no repository has it, so it adds nothing.
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['12', '11', '99'], rawFilter: 'is:closed' }))
      .toEqual({ ok: true, count: 4 })
    expect(searches[0]!.searchParams.get('q'))
      .toBe('is:issue repo:a/x (is:closed) (repo:a/x (label:"type:bug" OR label:"type:feature"))')
  })

  it('counts the issues the import list shows once every page is read', async () => {
    serveSearch({
      names: NAMES,
      labels: LABELS,
      issues: [
        labeled(ghc('a/x', 1, '2026-07-01T00:00:00Z'), 'type:bug'),
        labeled(ghc('a/x', 2, '2026-07-02T00:00:00Z'), 'type:feature'),
        labeled(ghc('a/x', 3, '2026-07-03T00:00:00Z'), 'type:bug', 'type:feature'),
        labeled(ghc('a/x', 4, '2026-07-04T00:00:00Z'), 'type:feature', 'question'),
        labeled(ghc('a/x', 5, '2026-07-05T00:00:00Z'), 'question'),
        ghc('a/x', 6, '2026-07-06T00:00:00Z'),
        // b/y's own `type:bug`, which isn't set.
        labeled(ghc('b/y', 7, '2026-07-07T00:00:00Z'), 'type:bug'),
      ],
    })
    const binding = { classificationScheme: 'label' as const, requirementLabelIds: ['12'], defectLabelIds: ['11'] }
    const projectKeys = ['1', '2']
    const counted = await githubInboundProvider.validateScopeFilter!(CONN, {
      projectKeys, issueTypeIds: mappedClassifierIds(binding), rawFilter: 'is:closed',
    })
    // The list as the import list builds it: every page, then each issue
    // sorted by the shared rule, and those sorted nowhere left off.
    const shown: string[] = []
    let cursor: string | undefined
    do {
      const page = await githubInboundProvider.listIssues(CONN, { projectKeys, limit: 2, rawFilter: 'is:closed', ...(cursor ? { cursor } : {}) })
      shown.push(...page.issues.filter((i) => classifyExternalIssue(i, binding) !== 'none').map((i) => i.displayKey))
      cursor = page.nextCursor
    } while (cursor)
    expect(shown.sort()).toEqual(['a/x#1', 'a/x#2', 'a/x#3', 'a/x#4'])
    expect(counted).toEqual({ ok: true, count: shown.length })
  })

  it("doesn't count a same-named label in another repository that isn't set", async () => {
    serveSearch({
      names: NAMES,
      labels: LABELS,
      issues: [
        labeled(ghc('a/x', 1, '2026-07-01T00:00:00Z'), 'type:bug'),
        labeled(ghc('b/y', 2, '2026-07-01T00:00:00Z'), 'type:bug'),
      ],
    })
    // Only a/x's bug label (11) is set; b/y's (21) has the same name.
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1', '2'], issueTypeIds: ['11'], rawFilter: 'is:closed' }))
      .toEqual({ ok: true, count: 1 })
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1', '2'], issueTypeIds: ['11', '21'], rawFilter: 'is:closed' }))
      .toEqual({ ok: true, count: 2 })
  })

  it('counts 0 without a search when no label is set to requirement or defect', async () => {
    const searches = serveSearch({ names: NAMES, labels: LABELS, issues: [ghc('a/x', 1, '2026-07-01T00:00:00Z')] })
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: [], rawFilter: 'is:closed' }))
      .toEqual({ ok: true, count: 0 })
    // The labels set are all gone from the repository.
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['99'], rawFilter: 'is:closed' }))
      .toEqual({ ok: true, count: 0 })
    expect(searches).toHaveLength(0)
  })

  it("counts 0 without a search, never the whole filter, when the only label set can't be searched", async () => {
    const searches = serveSearch({
      names: NAMES,
      labels: { '1': [{ id: 14, name: `it's "odd"` }] },
      issues: [ghc('a/x', 1, '2026-07-01T00:00:00Z')],
    })
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['14'], rawFilter: 'is:closed' }))
      .toEqual({ ok: true, count: 0 })
    expect(searches).toHaveLength(0)
  })

  it('counts again when the labels change, rather than reusing the count for the old ones', async () => {
    const searches = serveSearch({
      names: NAMES,
      labels: LABELS,
      issues: [labeled(ghc('a/x', 1, '2026-07-01T00:00:00Z'), 'type:bug'), labeled(ghc('a/x', 2, '2026-07-01T00:00:00Z'), 'type:feature')],
    })
    const count = (issueTypeIds: string[]) =>
      githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds, rawFilter: 'is:closed' })
    expect(await count(['11'])).toEqual({ ok: true, count: 1 })
    expect(await count(['11', '12'])).toEqual({ ok: true, count: 2 })
    expect(searches).toHaveLength(2)
    // The same labels in another order are the same count.
    expect(await count(['12', '11'])).toEqual({ ok: true, count: 2 })
    expect(searches).toHaveLength(2)
  })

  it('refuses a filter GitHub cannot read, and one that could widen the search', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/repositories/1') return new Response(JSON.stringify({ id: 1, full_name: 'a/x' }), { status: 200 })
      if (url.pathname === '/repositories/1/labels') return new Response(JSON.stringify(LABELS['1']), { status: 200 })
      return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 })
    })
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['11'], rawFilter: 'label:' }))
      .toMatchObject({ ok: false, reason: 'invalid' })
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['11'], rawFilter: 'repo:a/b' }))
      .toEqual({ ok: false, reason: 'invalid', message: FILTER_WIDENS_MESSAGE })
  })

  it('says it is busy, not invalid, when the search budget is used up', async () => {
    serveSearch({ names: NAMES, labels: LABELS, issues: [] })
    for (let i = 0; i < 30; i++) {
      await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['11'], rawFilter: `label:l${i}` })
    }
    expect(await githubInboundProvider.validateScopeFilter!(CONN, { projectKeys: ['1'], issueTypeIds: ['11'], rawFilter: 'label:next' }))
      .toEqual({ ok: false, reason: 'busy', message: SEARCH_BUSY_MESSAGE })
  })
})

describe('getIssue', () => {
  it('reads by the rename-proof handle when there is one', async () => {
    const { calls } = stubGitHub([
      [/repositories\/77\/issues\/7$/, () => [gh('acme/renamed', 7, '2026-07-01T00:00:00Z')]],
      [/repos\/acme\/renamed$/, () => [{ id: 77 }]],
    ])
    const issue = await githubInboundProvider.getIssue(CONN, { displayKey: 'acme/old#7', readHandle: '77/7' })
    expect(calls[0]).toContain('/repositories/77/issues/7')
    expect(issue).toMatchObject({ displayKey: 'acme/renamed#7', projectKey: '77', readHandle: '77/7' })
  })

  it('takes the repository from the reply, so a transferred issue reports where it is now', async () => {
    // GitHub redirects the old handle to the issue's new home.
    stubGitHub([
      [/repositories\/77\/issues\/7$/, () => [gh('acme/other', 3, '2026-07-01T00:00:00Z')]],
      [/repos\/acme\/other$/, () => [{ id: 88 }]],
    ])
    const issue = await githubInboundProvider.getIssue(CONN, { displayKey: 'acme/web#7', readHandle: '77/7' })
    expect(issue).toMatchObject({ projectKey: '88', projectId: '88', displayKey: 'acme/other#3', readHandle: '88/3' })
  })

  it('falls back to the display key, and refuses a pull request', async () => {
    stubGitHub([
      [/repos\/acme\/web\/issues\/8$/, () => [pr('acme/web', 8, '2026-07-01T00:00:00Z')]],
    ])
    await expect(githubInboundProvider.getIssue(CONN, { displayKey: 'acme/web#8' })).rejects.toBeInstanceOf(GitHubHttpError)
  })
})

describe('listProjectFields', () => {
  it('offers title, body and the headings of recent issues, without stamps or pull requests', async () => {
    const { calls } = stubGitHub([[/repositories\/1\/issues\?state=all&sort=updated&direction=desc/, () => [[
      gh('a/x', 1, 't', { body: '## Acceptance criteria\nx\n## CLAUDE — 2026-10-24\ny' }),
      pr('a/x', 2, 't'),
      gh('a/x', 3, 't', { body: '## Steps to reproduce\nz' }),
    ]]], [/repositories\/1$/, () => [{ id: 1 }]]])
    const fields = await githubInboundProvider.listProjectFields(CONN, '1')
    expect(fields.map((f) => f.id)).toEqual(['summary', 'description', 'section:acceptance criteria', 'section:steps to reproduce'])
    await githubInboundProvider.listProjectFields(CONN, '1')
    // Cached: the second call only checks the repository is still visible.
    expect(calls.filter((u) => /\/issues/.test(u))).toHaveLength(1)
  })

  it('reads past pages of only pull requests until it has seen issues', async () => {
    const base = 'https://api.github.com/repositories/5/issues?state=all&sort=updated&direction=desc&per_page=100'
    const prPage = (n: number) => Array.from({ length: 100 }, (_, i) => pr('a/x', n * 100 + i, 't'))
    stubGitHub([
      [/repositories\/5\/issues.*page=3/, () => [[gh('a/x', 1, 't', { body: '## Acceptance criteria\nx' })]]],
      [/repositories\/5\/issues.*page=2/, () => [prPage(2), `${base}&page=3`]],
      [/repositories\/5\/issues/, () => [prPage(1), `${base}&page=2`]],
    ])
    const fields = await githubInboundProvider.listProjectFields(CONN, '5')
    expect(fields.map((f) => f.id)).toContain('section:acceptance criteria')
  })

  it('stops after 200 issues', async () => {
    const base = 'https://api.github.com/repositories/6/issues?state=all&sort=updated&direction=desc&per_page=100'
    const page = (n: number) => Array.from({ length: 100 }, (_, i) => gh('a/x', n * 100 + i, 't'))
    const { calls } = stubGitHub([
      [/repositories\/6\/issues.*page=3/, () => [[gh('a/x', 1, 't', { body: '## Too old\nx' })]]],
      [/repositories\/6\/issues.*page=2/, () => [page(2), `${base}&page=3`]],
      [/repositories\/6\/issues/, () => [page(1), `${base}&page=2`]],
    ])
    const fields = await githubInboundProvider.listProjectFields(CONN, '6')
    expect(fields.map((f) => f.id)).not.toContain('section:too old')
    expect(calls.filter((u) => /\/issues/.test(u))).toHaveLength(2)
  })

  it('offers only the base fields with no repository', async () => {
    expect((await githubInboundProvider.listProjectFields(CONN, '')).map((f) => f.id)).toEqual(['summary', 'description'])
  })
})

describe('currentDisplayKeys', () => {
  it("gives the new keys of a renamed repository's issues, and nothing for one it can't see", async () => {
    stubGitHub([
      [/repositories\/77$/, () => [{ id: 77, full_name: 'acme/site' }]],
      [/repositories\/78$/, () => { throw new GitHubHttpError('getRepository', 404, new Headers()) }],
    ])
    const out = await githubInboundProvider.currentDisplayKeys!(CONN, [
      { externalId: '1', displayKey: 'acme/web#5', readHandle: '77/5' },
      { externalId: '2', displayKey: 'acme/site#6', readHandle: '77/6' },
      { externalId: '3', displayKey: 'acme/old#1', readHandle: '78/1' },
      { externalId: '4', displayKey: 'acme/web#9' },
    ], ['77', '78'])
    expect(out).toEqual([{ externalId: '1', displayKey: 'acme/site#5' }])
  })
})

describe('currentDisplayKeys — a remembered name', () => {
  it('asks GitHub again before a remembered old name could undo a newer saved key', async () => {
    let name = 'acme/web'
    const { calls } = stubGitHub([[/repositories\/77$/, () => [{ id: 77, full_name: name }]]])
    // Warm the remembered name.
    expect(await githubInboundProvider.currentDisplayKeys!(CONN, [{ externalId: '1', displayKey: 'acme/web#5', readHandle: '77/5' }], ['77'])).toEqual([])
    // The repository is renamed and an import saves the new key.
    name = 'acme/site'
    const out = await githubInboundProvider.currentDisplayKeys!(CONN, [{ externalId: '1', displayKey: 'acme/site#5', readHandle: '77/5' }], ['77'])
    expect(out).toEqual([])
    expect(calls.filter((u) => /repositories\/77$/.test(u))).toHaveLength(2)
  })
})

describe('validateConnection', () => {
  it("refuses an install that can't read issues, in plain words", async () => {
    expect(await githubInboundProvider.validateConnection({ ...CONN, credentials: { token: 't', issuesPermission: 'none' } }))
      .toEqual({ ok: false, reason: 'missing_permission', message: NO_ISSUES_PERMISSION_MESSAGE })
    expect(await githubInboundProvider.validateConnection(CONN)).toEqual({ ok: true })
  })
})

describe('a personal token', () => {
  const TOKEN_CONN: ResolvedConnection = { connectionId: 'c9', provider: 'github', credentials: { token: 'ghp_x' }, signIn: 'token' }
  /** Replies by URL; anything unlisted is a 404, as GitHub gives for a
   * repository the token can't see. */
  function reply(routes: Array<[RegExp, number, unknown?, Record<string, string>?]>) {
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      calls.push(url)
      const hit = routes.find(([re]) => re.test(url))
      if (!hit) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify(hit[2] ?? {}), { status: hit[1], headers: { 'content-type': 'application/json', ...hit[3] } })
    })
    return calls
  }
  const USER: [RegExp, number, unknown] = [/\/user$/, 200, { login: 'mlee' }]
  const REPOS = (n: number): [RegExp, number, unknown] =>
    [/\/user\/repos\?/, 200, Array.from({ length: n }, (_, i) => ({ id: 100 + i, full_name: `acme/r${i}` }))]

  it('is accepted when one of the first repositories lets it read issues, and says whose it is', async () => {
    const calls = reply([USER, REPOS(3), [/repositories\/101\/issues/, 200, []]])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN)).toEqual({ ok: true, account: 'mlee' })
    // Stops at the first read that works.
    expect(calls.filter((u) => u.includes('/issues')).map((u) => /repositories\/(\d+)/.exec(u)![1])).toEqual(['100', '101'])
  })

  it('is refused when GitHub rejects it', async () => {
    reply([[/\/user$/, 401]])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN))
      .toEqual({ ok: false, reason: 'invalid_credentials', message: TOKEN_REJECTED_MESSAGE })
  })

  it('is refused when it sees no repositories, since listing them proves nothing about issues', async () => {
    reply([USER, REPOS(0)])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN))
      .toEqual({ ok: false, reason: 'missing_permission', message: TOKEN_NO_REPOSITORIES_MESSAGE })
  })

  it('is refused when every read is denied, trying only the first five repositories', async () => {
    const calls = reply([USER, REPOS(8), [/\/issues/, 403]])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN))
      .toEqual({ ok: false, reason: 'missing_permission', message: TOKEN_NO_ISSUES_MESSAGE })
    expect(calls.filter((u) => u.includes('/issues'))).toHaveLength(5)
  })

  it('skips a repository with issues turned off', async () => {
    reply([USER, REPOS(2), [/repositories\/100\/issues/, 410], [/repositories\/101\/issues/, 200, []]])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN)).toEqual({ ok: true, account: 'mlee' })
  })

  it('a rate limit says to try again, not that the token is wrong', async () => {
    reply([USER, REPOS(2), [/\/issues/, 403, {}, { 'x-ratelimit-remaining': '0' }]])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN))
      .toEqual({ ok: false, reason: 'unreachable', message: TOKEN_BUSY_MESSAGE })
    reply([[/\/user$/, 429]])
    expect(await githubInboundProvider.validateConnection(TOKEN_CONN)).toMatchObject({ reason: 'unreachable', message: TOKEN_BUSY_MESSAGE })
  })

  it("lists the person's repositories, not an install's", async () => {
    const calls = reply([[/\/user\/repos\?/, 200, [{ id: 7, full_name: 'acme/web' }]]])
    expect(await githubInboundProvider.listProjects(TOKEN_CONN)).toEqual([{ id: '7', key: '7', name: 'acme/web' }])
    expect(calls[0]).toContain('/user/repos?')
    expect(calls.some((u) => u.includes('/installation/'))).toBe(false)
  })
})

describe('classifyGitHubError', () => {
  const err = (status: number, headers: Record<string, string> = {}, subject?: string) =>
    new GitHubHttpError('op', status, new Headers(headers), subject)

  it.each([
    [err(410), { kind: 'not_found', permanent: true }],
    [err(404, {}, 'acme/web'), { kind: 'project_not_visible', permanent: true, subject: 'acme/web' }],
    [err(401), { kind: 'sign_in_rejected', permanent: true }],
    [err(403), { kind: 'sign_in_rejected', permanent: true }],
    [err(403, { 'x-ratelimit-remaining': '0' }), { kind: 'rate_limited', permanent: false }],
    [err(429), { kind: 'rate_limited', permanent: false }],
    [err(502), { kind: 'unreachable', permanent: false }],
    [new TypeError('fetch failed'), { kind: 'unreachable', permanent: false }],
    [new SignInUnavailableError('not_installed', 'acme'), { kind: 'not_installed', permanent: true, subject: 'acme' }],
  ])('%s', (e, expected) => {
    expect(classifyGitHubError(e)).toMatchObject(expected)
  })

  it("takes the wait from GitHub's headers", async () => {
    const { rateLimitResetOf } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    const now = Date.parse('2026-10-25T12:00:00Z')
    expect(rateLimitResetOf(new Headers({ 'retry-after': '90' }), now)?.toISOString()).toBe('2026-10-25T12:01:30.000Z')
    expect(rateLimitResetOf(new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 300) }), now)?.toISOString())
      .toBe('2026-10-25T12:05:00.000Z')
    expect(rateLimitResetOf(new Headers({ 'x-ratelimit-remaining': '12' }), now)).toBeNull()
    expect(classifyGitHubError(err(403, { 'retry-after': '30' })).retryAt).toBeInstanceOf(Date)
  })

  it('never says a 404 means the issue is gone', () => {
    expect(classifyGitHubError(err(404)).reason).toBe('OttoTester can no longer see this repository')
  })
})

describe('githubDescriptor', () => {
  it('sorts by label, and signs in through the App install or a personal token', () => {
    expect(githubDescriptor).toMatchObject({
      provider: 'github', displayName: 'GitHub', connectionName: 'GitHub Issues', logoKey: 'github', projectNoun: 'repository', issueTypeNoun: 'label',
      classificationScheme: 'label', credentialSource: 'workspace-github-app', strictFieldPrefix: 'section:',
      credentialSchema: [{ key: 'token', label: 'Personal token', secret: true }],
    })
  })
})

describe("listProjectIssueTypes — a repository's labels", () => {
  it('gives each label its id, name and color', async () => {
    stubGitHub([[/repositories\/9\/labels/, () => [[{ id: 5, name: 'bug', color: 'd73a4a' }, { id: 6, name: 'plain' }]]]])
    expect(await githubInboundProvider.listProjectIssueTypes(CONN, '9')).toEqual([
      { id: '5', name: 'bug', color: 'd73a4a' },
      { id: '6', name: 'plain' },
    ])
  })
})

describe('listProjectFields — kept apart per install', () => {
  const connFor = (installationId: string): ResolvedConnection => ({
    connectionId: `c-${installationId}`, provider: 'github', credentials: { token: `t-${installationId}`, issuesPermission: 'read', installationId },
  })

  it("never serves one install's cached headings to another", async () => {
    const { calls } = stubGitHub([
      [/repositories\/9\/issues/, () => [[gh('a/private', 1, 't', { body: '## Secret plan\nx' })]]],
      [/repositories\/9$/, () => [{ id: 9 }]],
    ])
    await githubInboundProvider.listProjectFields(connFor('1'), '9')
    await githubInboundProvider.listProjectFields(connFor('2'), '9')
    // The second install read the repository itself, with its own token.
    expect(calls.filter((u) => /repositories\/9\/issues/.test(u))).toHaveLength(2)
  })

  it('checks the install can still see the repository before serving a cached list', async () => {
    let visible = true
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (/repositories\/9\/issues/.test(url)) return new Response(JSON.stringify([gh('a/x', 1, 't', { body: '## A\nb' })]), { status: 200 })
      if (/repositories\/9$/.test(url)) return new Response('{}', { status: visible ? 200 : 404 })
      return new Response('{}', { status: 404 })
    })
    await githubInboundProvider.listProjectFields(connFor('1'), '9')
    expect((await githubInboundProvider.listProjectFields(connFor('1'), '9')).map((f) => f.id)).toContain('section:a')
    visible = false
    await expect(githubInboundProvider.listProjectFields(connFor('1'), '9')).rejects.toBeInstanceOf(GitHubHttpError)
  })
})

describe("the filter builder's pickers — read the selected repositories, never search", () => {
  const LABELS: Record<string, unknown[]> = {
    '1': [{ id: 1, name: 'area:auth' }, { id: 2, name: 'bug' }],
    '2': [{ id: 3, name: 'Area:Billing' }, { id: 4, name: 'bug' }],
  }
  function serveValues(opts: { failRepo?: string } = {}) {
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      const m = /^\/repositories\/(\d+)\/(labels|milestones|assignees)$/.exec(url.pathname)
      if (!m || m[1] === opts.failRepo) return new Response('{}', { status: m ? 500 : 404 })
      const [, repo, kind] = m
      const body = kind === 'labels'
        ? LABELS[repo!] ?? []
        : kind === 'milestones'
          ? [{ number: 1, title: repo === '1' ? 'v2' : 'v3', state: 'open' }, { number: 2, title: 'launch', state: 'closed' }]
          : [{ login: repo === '1' ? 'octocat' : 'hubot' }, { login: 'octo-dev' }]
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    return calls
  }

  it('suggests labels across the selected repositories, once each, by name', async () => {
    const calls = serveValues()
    expect(await githubInboundProvider.suggestLabels!(CONN, 'area', ['1', '2'])).toEqual(['area:auth', 'Area:Billing'])
    expect(await githubInboundProvider.suggestLabels!(CONN, 'bug', ['1', '2'])).toEqual(['bug'])
    expect(calls.some((p) => p.startsWith('/search'))).toBe(false)
    // Read once per repository within the minute, not once per keystroke.
    expect(calls.filter((p) => p.endsWith('/labels'))).toHaveLength(2)
  })

  it('suggests nothing with no repository selected', async () => {
    const calls = serveValues()
    expect(await githubInboundProvider.suggestLabels!(CONN, 'a', [])).toEqual([])
    expect(await githubInboundProvider.searchUsers!(CONN, 'a', [])).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('searches the people who can be assigned there, by login', async () => {
    serveValues()
    expect(await githubInboundProvider.searchUsers!(CONN, 'octo', ['1', '2'])).toEqual([
      { accountId: 'octo-dev', displayName: 'octo-dev' },
      { accountId: 'octocat', displayName: 'octocat' },
    ])
  })

  it("lists a repository's milestones, open and closed", async () => {
    serveValues()
    expect(await githubInboundProvider.listVersions!(CONN, '1')).toEqual([
      { id: '1', name: 'v2', released: false },
      { id: '2', name: 'launch', released: true },
    ])
  })

  it('checks saved names: found in any repository, missing only when every repository was read', async () => {
    serveValues()
    expect(await githubInboundProvider.checkFilterValues!(CONN, 'versions', ['v3', 'v1-beta', 'LAUNCH'], ['1', '2'])).toEqual({
      v3: 'found', 'v1-beta': 'missing', LAUNCH: 'found',
    })
  })

  it("says couldn't check, never missing, when a list runs past the page guard", async () => {
    // Every page of milestones links to another, so the list never ends.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      const page = Number(url.searchParams.get('page') ?? '1')
      url.searchParams.set('page', String(page + 1))
      return new Response(JSON.stringify([{ id: page, number: page, title: `m${page}`, state: 'open' }]), {
        status: 200, headers: { link: `<${url.toString()}>; rel="next"` },
      })
    })
    expect(await githubInboundProvider.checkFilterValues!(CONN, 'versions', ['m3', 'far-away'], ['1'])).toEqual({
      m3: 'unknown', 'far-away': 'unknown',
    })
  })

  it("says couldn't check, never missing, when one repository's read failed", async () => {
    serveValues({ failRepo: '2' })
    expect(await githubInboundProvider.checkFilterValues!(CONN, 'labels', ['area:auth', 'Area:Billing'], ['1', '2'])).toEqual({
      'area:auth': 'found', 'Area:Billing': 'unknown',
    })
  })
})

describe('the issue list search box', () => {
  // Each test has its own connection, so the per-install search budget
  // other tests spent doesn't carry over.
  let n = 0
  const box = (): ResolvedConnection => ({ ...CONN, connectionId: `box-${++n}` })

  /** GitHub search over `issues` for the box's two shapes: `in:title` and
   * words (every word in the title), or a bare number (the issue with that
   * number, and any whose body mentions it, as GitHub matches both). */
  function serveBox(issues: Array<ReturnType<typeof gh>>, incomplete = false) {
    const searches: URL[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      const byId = /^\/repositories\/(\d+)$/.exec(url.pathname)
      if (byId) return new Response(JSON.stringify({ id: Number(byId[1]), full_name: NAMES[byId[1] as unknown as keyof typeof NAMES] }), { status: 200 })
      const byName = /^\/repos\/(.+)$/.exec(url.pathname)
      if (byName) {
        const id = Object.entries(NAMES).find(([, nm]) => nm === byName[1])?.[0]
        return new Response(JSON.stringify({ id: Number(id) }), { status: 200 })
      }
      if (url.pathname !== '/search/issues') return new Response('{}', { status: 404 })
      searches.push(url)
      const q = url.searchParams.get('q')!
      const repos = [...q.matchAll(/repo:([^\s()]+)/g)].map((m) => m[1])
      const words = /in:title (.+)$/.exec(q)?.[1]?.toLowerCase().split(' ')
      const num = words ? undefined : /\s(\d+)$/.exec(q)?.[1]
      const rows = issues
        .filter((i) => repos.includes(i.repository_url.replace('https://api.github.com/repos/', '')))
        .filter((i) => (words ? words.every((w) => i.title.toLowerCase().includes(w)) : String(i.number) === num || (num !== undefined && String(i.body).includes(num))))
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
      const per = Number(url.searchParams.get('per_page'))
      const page = Number(url.searchParams.get('page') ?? '1')
      return new Response(JSON.stringify({ total_count: rows.length, incomplete_results: incomplete, items: rows.slice((page - 1) * per, page * per) }), { status: 200 })
    })
    return searches
  }

  it('turns typed text into terms that can only narrow', () => {
    expect(gitHubSearchBoxTerms('#7')).toEqual({ terms: '7', number: 7 })
    expect(gitHubSearchBoxTerms(' 7 ')).toEqual({ terms: '7', number: 7 })
    expect(gitHubSearchBoxTerms('#123456')).toEqual({ terms: '123456', number: 123456 })
    expect(gitHubSearchBoxTerms('Proposed tab')).toEqual({ terms: 'in:title Proposed tab' })
    // Search syntax typed into the box is reduced to plain words.
    const typed = gitHubSearchBoxTerms('repo:other/repo "a b" (x OR y) -label:bug is:pr')!
    expect(typed.terms).toBe('in:title repo other repo a b x y label bug is pr')
    expect(checkGitHubFilterText(typed.terms)).toBeNull()
    expect(gitHubSearchBoxTerms(':"()-')).toBeNull()
  })

  it('finds the issue with a typed number, inside the filter, and not the ones that mention it', async () => {
    const searches = serveBox([
      gh('a/x', 7, '2026-11-01T00:00:00Z'),
      gh('a/x', 8, '2026-11-02T00:00:00Z', { body: 'Follows up #7.' }),
    ])
    const page = await githubInboundProvider.listIssues(box(), { projectKeys: ['1'], limit: 25, rawFilter: 'is:closed', text: '#7' })
    expect(page.issues.map((i) => i.displayKey)).toEqual(['a/x#7'])
    expect(page.nextCursor).toBeUndefined()
    const q = searches[0]!.searchParams
    expect(q.get('q')).toBe('is:issue repo:a/x (is:closed) 7')
    // Best match, so the issue itself is on the one page read.
    expect(q.get('sort')).toBeNull()
  })

  it('matches words in titles, newest change first, a page at a time', async () => {
    const searches = serveBox([
      gh('a/x', 1, '2026-11-01T00:00:00Z', { title: 'Proposed tab counts archived tests' }),
      gh('b/y', 2, '2026-11-03T00:00:00Z', { title: 'Read Excel files on the Proposed tab' }),
      gh('a/x', 3, '2026-11-02T00:00:00Z', { title: 'Run Tests lists other suites' }),
      gh('a/x', 4, '2026-11-04T00:00:00Z', { title: 'Proposed tab toolbar' }),
    ])
    const conn = box()
    const opts = { projectKeys: ['1', '2'], limit: 2, text: 'proposed tab' }
    const first = await githubInboundProvider.listIssues(conn, opts)
    expect(first.issues.map((i) => i.displayKey)).toEqual(['a/x#4', 'b/y#2'])
    const second = await githubInboundProvider.listIssues(conn, { ...opts, cursor: first.nextCursor })
    expect(second.issues.map((i) => i.displayKey)).toEqual(['a/x#1'])
    expect(second.nextCursor).toBeUndefined()
    const q = searches[0]!.searchParams
    expect(q.get('q')).toBe('is:issue (repo:a/x OR repo:b/y) in:title proposed tab')
    expect([q.get('sort'), q.get('order'), q.get('per_page')]).toEqual(['updated', 'desc', '2'])
    // A page value made for one search is refused for another.
    await expect(githubInboundProvider.listIssues(conn, { ...opts, text: 'toolbar', cursor: first.nextCursor })).rejects.toBeInstanceOf(InvalidCursorError)
  })

  it('keeps the Status filter with the search text, and on the next page', async () => {
    const searches = serveBox([
      gh('a/x', 1, '2026-11-01T00:00:00Z', { title: 'Installer progress' }),
      gh('a/x', 2, '2026-11-02T00:00:00Z', { title: 'Installer image' }),
    ])
    const conn = box()
    const opts = { projectKeys: ['1'], limit: 1, text: 'installer', state: 'open' as const }
    const first = await githubInboundProvider.listIssues(conn, opts)
    expect(searches[0]!.searchParams.get('q')).toBe('is:issue repo:a/x state:open in:title installer')
    await githubInboundProvider.listIssues(conn, { ...opts, cursor: first.nextCursor })
    expect(searches[1]!.searchParams.get('q')).toBe('is:issue repo:a/x state:open in:title installer')
    // A page value made under one Status is refused under another.
    await expect(githubInboundProvider.listIssues(conn, { ...opts, state: 'closed', cursor: first.nextCursor }))
      .rejects.toBeInstanceOf(InvalidCursorError)
  })

  it("stops with a wait, not an empty page, once the minute's searches are used", async () => {
    serveBox([])
    const conn = box()
    for (let i = 0; i < 30; i++) await githubInboundProvider.listIssues(conn, { projectKeys: ['1'], limit: 25, text: 'anything' })
    await expect(githubInboundProvider.listIssues(conn, { projectKeys: ['1'], limit: 25, text: 'anything' })).rejects.toBeInstanceOf(SearchBudgetError)
  })

  it('refuses results GitHub says are incomplete, rather than reporting a number as not in play', async () => {
    serveBox([gh('a/x', 8, '2026-11-02T00:00:00Z', { body: 'Follows up #7.' })], true)
    await expect(githubInboundProvider.listIssues(box(), { projectKeys: ['1'], limit: 25, text: '7' })).rejects.toBeInstanceOf(SearchIncompleteError)
  })

  it('reads nothing when no word is left to search', async () => {
    const searches = serveBox([gh('a/x', 1, '2026-11-01T00:00:00Z')])
    expect(await githubInboundProvider.listIssues(box(), { projectKeys: ['1'], limit: 25, text: '"()"' })).toEqual({ issues: [] })
    expect(searches).toHaveLength(0)
  })
})
