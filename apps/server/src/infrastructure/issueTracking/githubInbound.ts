/**
 * GitHub Issues inbound adapter.
 *
 * Reads a GitHub App installation's issues for the shared issue import:
 * repositories are its projects, labels sort issues into requirements and
 * defects, and each level-two heading in an issue body is a content field.
 * It signs in one of two ways, which the connection saves: a short-lived
 * installation token that the application layer mints for every use
 * (`credentialSource: 'workspace-github-app'`, nothing stored), or a
 * personal token typed into the connect form (stored encrypted). Reading is
 * the same either way. Only the sign-in check and the repository list
 * differ, because an install and a person see different repositories.
 *
 * Kept apart from `github.ts`, which is the outbound filer ("open an issue
 * when a test fails"). Reading and filing are separate capabilities under
 * separate contracts, as `inbound.ts` explains.
 *
 * Identity:
 *   - An issue's id is GitHub's numeric issue id; its display key is
 *     `owner/repo#123`, because issue numbers repeat across repositories.
 *   - A repository's project key is its numeric id, so a rename of the
 *     repository or its owner keeps the binding.
 *   - `readHandle` is `repositoryId/number`, which still finds the issue
 *     after a rename. The import reads by it.
 *
 * Revision: a fingerprint of the title, the body (HTML comments removed,
 * task-list checkmarks ignored), the label ids, and open or closed with its
 * reason. GitHub's own update time moves on every comment and reaction, and
 * would re-run suggestions for issues whose text never changed.
 *
 * Listing: with no scope filter, each repository's plain issue list; with
 * one, GitHub's issue search over the bound repositories. Both are read by
 * time, the same way (see `RepoPosition`). Search has a small budget (30 a
 * minute per install) and lags behind recent edits, which the descriptor
 * declares (`cursorLagSeconds`).
 */
import { createHash } from 'crypto'
import type {
  InboundIssueProvider,
  ProviderDescriptor,
  ResolvedConnection,
  ConnectValidationResult,
  ExternalProject,
  ExternalIssueType,
  ExternalField,
  ExternalIssue,
  IssuePage,
  IssueRef,
  ListIssuesOptions,
  ClassifiedTrackerError,
  ExternalVersion,
  ExternalUser,
  FilterValueStatus,
} from './inbound.js'
import { InvalidCursorError, SignInUnavailableError, UNBALANCED_FILTER_MESSAGE } from './inbound.js'
import { issueNumberSearched, searchWordsOf, trackerBusyMessage } from '@ottotester/shared-types'
import type { ScopeFilterValidation } from './inbound.js'

const API = 'https://api.github.com'

// ── Transport ─────────────────────────────────────────────────────────────

/** A non-OK GitHub reply. The message is fixed text with the status, as the
 * other adapters use; `subject` names the repository involved, when known,
 * for the card. */
export class GitHubHttpError extends Error {
  constructor(
    op: string,
    readonly status: number,
    readonly headers: Headers,
    readonly subject?: string,
  ) {
    super(`[github] ${op}: ${status}`)
    this.name = 'GitHubHttpError'
  }
}

/**
 * The same error from a GitHub call made through the SDK (the install
 * lookup and token mint), so one classifier reads both. An SDK error
 * carries its status and response headers; anything else is returned
 * unchanged.
 */
export function asGitHubHttpError(err: unknown, op: string): unknown {
  if (err instanceof GitHubHttpError) return err
  const e = err as { status?: unknown; response?: { headers?: Record<string, unknown> } } | null
  if (typeof e?.status !== 'number') return err
  const headers = new Headers()
  for (const [k, v] of Object.entries(e.response?.headers ?? {})) {
    if (v !== undefined && v !== null) headers.set(k, String(v))
  }
  return new GitHubHttpError(op, e.status, headers)
}

function token(conn: ResolvedConnection): string {
  const t = conn.credentials.token
  if (!t) throw new Error('[github] connection has no token')
  return t
}

/** Whether the connection signs in with a token someone typed in, rather
 * than the app install's. The two see different repositories, so a few
 * calls ask different endpoints. */
function viaTypedToken(conn: ResolvedConnection): boolean {
  return conn.signIn === 'token'
}

async function ghFetch(conn: ResolvedConnection, pathOrUrl: string, op: string, subject?: string): Promise<Response> {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${API}${pathOrUrl}`
  // Only ever send the token to GitHub's API host: a bookmark URL comes
  // from GitHub's own Link header, but check rather than trust it.
  if (new URL(url).origin !== API) throw new Error('[github] refusing a non-GitHub URL')
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token(conn)}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!res.ok) throw new GitHubHttpError(op, res.status, res.headers, subject)
  return res
}

/** The `rel="next"` URL from a Link header, or null on the last page. */
export function nextLink(res: Response): string | null {
  const link = res.headers.get('link')
  if (!link) return null
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part)
    if (m) return m[1]!
  }
  return null
}

// ── Raw shapes ────────────────────────────────────────────────────────────

interface GhLabel { id: number; name: string; color?: string }
interface GhIssue {
  id: number
  number: number
  title: string
  body: string | null
  state: 'open' | 'closed'
  state_reason?: string | null
  labels: Array<GhLabel | string>
  updated_at: string
  created_at?: string
  repository_url: string
  /** The issue's page on github.com (or the GitHub Enterprise host). */
  html_url?: string
  pull_request?: unknown
}

// ── Body sections ─────────────────────────────────────────────────────────

/** A date like `2026-10-24` marks a per-post stamp heading, not a field. */
const DATED_HEADING = /\b\d{4}-\d{2}-\d{2}\b/

/** The prefix of every body-section field id. */
export const SECTION_PREFIX = 'section:'

/** A section's field id: the prefix plus the heading, lowercased with its
 * spaces collapsed, so differently capitalized headings are one field. */
export function sectionFieldId(heading: string): string {
  return SECTION_PREFIX + heading.toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Remove HTML comments, such as the hints issue templates leave. */
export function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '')
}

export interface BodySection {
  id: string
  /** The heading as first written in this body. */
  name: string
  text: string
}

/**
 * Split an issue body into its level-two sections.
 *
 * A section starts at a `## ` heading outside a fenced code block and ends
 * at the next level-one or level-two heading outside one, or at the end of
 * the body. Deeper headings stay inside. Underlined (`---`) headings are not
 * sections. A heading with a date in it is a stamp: it still ends the
 * section before it, but is not a section itself. A heading repeated in one
 * body joins its sections in order. Empty sections are left out.
 */
export function splitSections(body: string): BodySection[] {
  const lines = stripHtmlComments(body).split(/\r?\n/)
  const out = new Map<string, BodySection>()
  let current: { id: string; name: string; lines: string[] } | null = null
  let fence: string | null = null
  const close = () => {
    if (!current) return
    const text = current.lines.join('\n').trim()
    if (text) {
      const prior = out.get(current.id)
      if (prior) prior.text = `${prior.text}\n\n${text}`
      else out.set(current.id, { id: current.id, name: current.name, text })
    }
    current = null
  }
  for (const line of lines) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (f) {
      const marker = f[1]!
      if (fence === null) fence = marker[0]!.repeat(marker.length)
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null
      current?.lines.push(line)
      continue
    }
    if (fence === null) {
      const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
      if (h && h[1]!.length <= 2) {
        close()
        const name = h[2]!.trim()
        if (h[1]!.length === 2 && name && !DATED_HEADING.test(name)) {
          current = { id: sectionFieldId(name), name, lines: [] }
        }
        continue
      }
    }
    current?.lines.push(line)
  }
  close()
  return [...out.values()]
}

// ── Normalization ─────────────────────────────────────────────────────────

/** `owner/repo` from an issue's `repository_url`. */
function repoFullName(repositoryUrl: string): string {
  const m = /\/repos\/([^/]+\/[^/]+)$/.exec(repositoryUrl)
  return m ? m[1]! : repositoryUrl
}

function labelsOf(issue: GhIssue): Array<{ id: string; name: string }> {
  return issue.labels
    .filter((l): l is GhLabel => typeof l === 'object' && l !== null && typeof l.id === 'number')
    .map((l) => ({ id: String(l.id), name: l.name }))
}

/** States that mean "nobody intends to build this". */
const NOT_PLANNED_REASONS = new Set(['not_planned', 'duplicate'])

/** The change fingerprint (see the header). Task-list checkmarks are
 * normalized so ticking a box is not a change. */
export function revisionOf(issue: GhIssue): string {
  const body = stripHtmlComments(issue.body ?? '').replace(/^(\s*[-*+]\s+)\[[xX]\]/gm, '$1[ ]')
  const labelIds = labelsOf(issue).map((l) => l.id).sort()
  return createHash('sha256')
    .update(JSON.stringify([issue.title, body, labelIds, issue.state, issue.state_reason ?? null]))
    .digest('hex')
}

function statusOf(issue: GhIssue): string {
  if (issue.state === 'open') return 'Open'
  if (issue.state_reason === 'not_planned') return 'Closed · not planned'
  if (issue.state_reason === 'duplicate') return 'Closed · duplicate'
  return 'Closed'
}

/** GitHub's own address for the issue's page, kept only when it is an http
 * or https address, so nothing else can become a link. */
function pageUrlOf(issue: GhIssue): string | undefined {
  if (typeof issue.html_url !== 'string') return undefined
  try {
    const u = new URL(issue.html_url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? issue.html_url : undefined
  } catch {
    return undefined
  }
}

export function normalizeIssue(connectionId: string, repoId: string, issue: GhIssue): ExternalIssue {
  const fullName = repoFullName(issue.repository_url)
  const url = pageUrlOf(issue)
  const description = stripHtmlComments(issue.body ?? '').trim()
  const fields: Record<string, string> = {}
  if (issue.title) fields.summary = issue.title
  if (description) fields.description = description
  for (const s of splitSections(issue.body ?? '')) fields[s.id] = s.text
  return {
    provider: 'github',
    connectionId,
    externalId: String(issue.id),
    displayKey: `${fullName}#${issue.number}`,
    projectId: repoId,
    projectKey: repoId,
    projectName: fullName,
    // GitHub issues have no type; labels do the sorting.
    type: { id: '', name: '' },
    labels: labelsOf(issue),
    status: statusOf(issue),
    summary: issue.title,
    description,
    fields,
    revisionToken: revisionOf(issue),
    updatedAt: issue.updated_at,
    notPlanned: issue.state === 'closed' && NOT_PLANNED_REASONS.has(issue.state_reason ?? ''),
    readHandle: `${repoId}/${issue.number}`,
    ...(url ? { url } : {}),
  }
}

// ── The merged listing ────────────────────────────────────────────────────

/**
 * How far the listing has read in one repository, by time, not by page.
 *
 * GitHub's issue list pages by number, so a saved page plus offset is not
 * safe: when an issue already read is edited it moves to the end, the rest
 * shift up one place, and an unread issue slips behind the saved spot. So
 * each read asks again for issues updated at or after `since`, the update
 * time of the last item used, and skips the ones at exactly that time it
 * already used (`seen`). An edit can only move an issue later, where it is
 * read again, never earlier.
 *
 * `tiePage` handles one case time can't: more than a full GitHub page of
 * items sharing one update time. The listing then steps by page number
 * inside that time, and an edit during that step can shift an unread item
 * past it. The group is remembered (`ties`). An edited item moves to a
 * later time, so the listing reads it again before it ends; when an item
 * of a remembered group comes back later, the listing reports that group's
 * time as `recheckFrom`, and the next listing starts no later than it.
 */
interface RepoPosition {
  since?: string
  seen: number[]
  tiePage: number
  done: boolean
  /** Groups read by page number: their time and the items used in them. */
  ties?: Array<{ at: string; ids: number[] }>
  /** Search only: reading a group of more than 1,000 issues updated in one
   * second, which search can't page through, by creation time instead. */
  created?: {
    since?: string
    seen: number[]
    tiePage: number
    /** GitHub's count for the whole second when this pass began. */
    startTotal?: number
    /** This pass used an issue. A pass is run again until one finds
     * nothing new and the count at its end matches its start: an issue
     * leaving the search mid-pass can shift an unread one onto a page
     * already read, the same as in a check of one second. */
    found?: boolean
  }
  /** Search only: reading the second at `since` again before moving past
   * it, because it was read page by page. An issue that leaves the search
   * (an edit, a label removed) while the pages are read shifts an unread
   * one onto a page already read; the edited issue may never come back to
   * be noticed. A pass that finds nothing new while GitHub's count for the
   * second holds steady proves nothing slipped. `total` is that count at
   * the pass's first page; `dirty` says the pass found something new or
   * the count moved, so it runs again. */
  verify?: { total?: number; dirty: boolean }
}
/** The listing's progress. `scope`, `filter` and `issueState` say what it
 * lists, so a cursor can't be used for anything else. Search reads every
 * repository in one query, so its progress is one position under
 * `SEARCH_SOURCE`. */
interface ListCursor {
  repos: Record<string, RepoPosition>
  scope: string[]
  filter: string
  /** The Status filter the listing was started with; absent for both. */
  issueState?: 'open' | 'closed'
  recheckFrom?: string
}
const SEARCH_SOURCE = '*'

/** A cursor as the caller carries it: JSON, base64url-encoded. The listing
 * and the search box both page this way, so both write and read it here. */
function encodeCursor(c: ListCursor | TextCursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url')
}
/** The JSON inside a cursor, unchecked. Refused as an invalid cursor when
 * it is not JSON at all; each caller then checks it names what was asked. */
function readCursor<T>(s: string): T {
  try {
    return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as T
  } catch {
    throw new InvalidCursorError()
  }
}
/** Read a cursor back, and refuse it unless it lists exactly what was
 * asked for: the same repositories, the same filter and the same Status
 * filter. The cursor came from the caller, and following it as-is would
 * read whatever it names. */
function decodeCursor(s: string, projectKeys: string[], filter: string, issueState: 'open' | 'closed' | undefined): ListCursor {
  const c = readCursor<ListCursor>(s)
  if (!c || typeof c.repos !== 'object' || c.repos === null || !Array.isArray(c.scope)) throw new InvalidCursorError()
  const asked = [...new Set(projectKeys)].sort()
  const scope = [...c.scope].sort()
  if (scope.length !== asked.length || scope.some((k, i) => k !== asked[i]) || c.filter !== filter) throw new InvalidCursorError()
  if ((c.issueState ?? '') !== (issueState ?? '')) throw new InvalidCursorError()
  const sources = Object.keys(c.repos).sort()
  const expected = filter ? [SEARCH_SOURCE] : asked
  if (sources.length !== expected.length || sources.some((k, i) => k !== expected[i])) throw new InvalidCursorError()
  return c
}

/** GitHub pages one returned page may read, so pull requests can't spend
 * the sweep's page budget. */
const MAX_GITHUB_PAGES_PER_PAGE = 10
const GITHUB_PAGE_SIZE = 100

function pageUrl(repoId: string, since: string | undefined, page: number, issueState: 'open' | 'closed' | undefined): string {
  const q = new URLSearchParams({ state: issueState ?? 'all', sort: 'updated', direction: 'asc', per_page: String(GITHUB_PAGE_SIZE) })
  if (since) q.set('since', since)
  if (page > 1) q.set('page', String(page))
  return `${API}/repositories/${encodeURIComponent(repoId)}/issues?${q.toString()}`
}

// ── Search ────────────────────────────────────────────────────────────────

/** Search returns at most this many results for one query: page 11 of 100
 * is refused. */
const SEARCH_MAX_PAGES = 10

/**
 * The one builder for every GitHub search: the match count, the save check,
 * browsing and sync. `is:issue`, the bound repositories as one group (with
 * advanced search a space between `repo:` terms means AND, so they are
 * joined with OR), then the admin's filter in its own parentheses, then
 * `state:` when the list's Status filter asks for one, then the label group
 * when `labels` is given, then the time terms.
 * `checkScopeFilter` has already refused anything that could widen this.
 *
 * `labels` is for the match count, which must count only issues the import
 * list can show: those carrying a label set to requirement or defect. Each
 * repository gets its own labels, `(repo:a/x (label:"bug" OR label:"feature"))`,
 * because a label is set by id in one repository and search matches labels
 * by name: a same-named label in another repository must not count. The
 * group is joined to the rest with AND, so it can only narrow. The listing
 * doesn't pass it, because it sorts each issue by label id itself.
 */
export function buildGitHubSearchQuery(
  repoFullNames: string[],
  filter: string,
  terms: {
    updatedFrom?: string
    updatedAt?: string
    createdFrom?: string
    createdAt?: string
    labels?: Array<{ repo: string; names: string[] }>
    /** The issue list's Status filter, after the admin's filter. */
    state?: 'open' | 'closed'
  } = {},
): string {
  const repos = repoFullNames.map((n) => `repo:${n}`)
  const parts = ['is:issue', repos.length === 1 ? repos[0]! : `(${repos.join(' OR ')})`]
  if (filter.trim()) parts.push(`(${filter.trim()})`)
  if (terms.state) parts.push(`state:${terms.state}`)
  const byRepo = (terms.labels ?? []).flatMap((g) => {
    const names = g.names.map(labelTerm).filter((t): t is string => t !== null)
    if (names.length === 0) return []
    return [`repo:${g.repo} ${names.length === 1 ? names[0]! : `(${names.join(' OR ')})`}`]
  })
  if (byRepo.length === 1) parts.push(`(${byRepo[0]!})`)
  else if (byRepo.length > 1) parts.push(`(${byRepo.map((g) => `(${g})`).join(' OR ')})`)
  if (terms.updatedAt) parts.push(`updated:${terms.updatedAt}..${terms.updatedAt}`)
  else if (terms.updatedFrom) parts.push(`updated:>=${terms.updatedFrom}`)
  if (terms.createdAt) parts.push(`created:${terms.createdAt}..${terms.createdAt}`)
  else if (terms.createdFrom) parts.push(`created:>=${terms.createdFrom}`)
  return parts.join(' ')
}

/** A label name as a search term, or null when search can't hold it.
 * Search has no escape character, and refuses a double quote inside double
 * quotes even after a backslash. It also takes single quotes, so a name
 * with a double quote goes in those. A name with both kinds can't be
 * written. A backslash is an ordinary character. */
function labelTerm(name: string): string | null {
  if (!name.includes('"')) return `label:"${name}"`
  if (!name.includes("'")) return `label:'${name}'`
  return null
}

/** A search URL. `sort` null asks for GitHub's best match first, which the
 * search box uses to put an issue whose number was typed at the top. */
function searchUrl(
  query: string,
  sort: 'updated' | 'created' | null,
  page: number,
  perPage = GITHUB_PAGE_SIZE,
  order: 'asc' | 'desc' = 'asc',
): string {
  const q = new URLSearchParams({ q: query, advanced_search: 'true' })
  if (sort) {
    q.set('sort', sort)
    q.set('order', order)
  }
  q.set('per_page', String(perPage))
  if (page > 1) q.set('page', String(page))
  return `${API}/search/issues?${q.toString()}`
}

/** GitHub allows an install 30 searches a minute. Counted here, per install,
 * so a listing stops before GitHub refuses it. */
const SEARCHES_PER_MINUTE = 30
const searchLog = new Map<string, number[]>()

/** Take one search from the install's budget, or say when one is free. */
function takeSearch(conn: ResolvedConnection, now = Date.now()): { ok: true } | { ok: false; retryAt: Date } {
  const key = conn.credentials.installationId ?? conn.connectionId
  const recent = (searchLog.get(key) ?? []).filter((t) => now - t < 60_000)
  if (recent.length >= SEARCHES_PER_MINUTE) {
    searchLog.set(key, recent)
    return { ok: false, retryAt: new Date(recent[0]! + 60_000) }
  }
  recent.push(now)
  searchLog.set(key, recent)
  return { ok: true }
}

/** Thrown when this install's search budget is used up and nothing could be
 * read; classified as a rate limit, with the time one frees up. */
export class SearchBudgetError extends Error {
  constructor(readonly retryAt: Date) {
    super('[github] search budget used up for this minute')
    this.name = 'SearchBudgetError'
  }
}

/** GitHub said a search's results were incomplete: not counted as read. */
export class SearchIncompleteError extends Error {
  constructor() {
    super("[github] search results were incomplete")
    this.name = 'SearchIncompleteError'
  }
}

/** More than 1,000 issues were created and updated in the same second, so
 * search can't read them all. The scan pauses with its progress kept. */
export class TooManyAtOnceError extends Error {
  constructor(readonly at: string) {
    super(`[github] more than 1,000 issues changed at ${at}`)
    this.name = 'TooManyAtOnceError'
  }
}

/** One second after `iso`, in GitHub's second-precision form. */
function nextSecond(iso: string): string {
  return new Date(Date.parse(iso) + 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** The bound repositories' current `owner/name`, for the search query. One
 * the install can't see is reported like the plain listing reports it. */
async function repoNamesFor(conn: ResolvedConnection, repoIds: string[]): Promise<string[]> {
  const names: string[] = []
  for (const id of repoIds) {
    const name = await repositoryNameOf(conn, id)
    if (!name) throw new GitHubHttpError('listIssues', 404, new Headers(), id)
    names.push(name)
  }
  return names
}

// ── Search box ────────────────────────────────────────────────────────────

/**
 * What a person typed in the issue list's search box, as search terms that
 * can only narrow. A number (`7`, `#7`) is searched as itself, and
 * the caller keeps only the issue with that number: GitHub's search also
 * matches issues that mention the number. Anything else becomes words
 * matched against titles, cleaned by `searchWordsOf` so no qualifier,
 * quote or operator reaches the query. Null when nothing is left to search.
 */
export function gitHubSearchBoxTerms(text: string): { terms: string; number?: number } | null {
  const n = issueNumberSearched(text)
  if (n) return { terms: n, number: Number(n) }
  const words = searchWordsOf(text)
  return words.length > 0 ? { terms: `in:title ${words.join(' ')}` } : null
}

/** The search box's progress: the next page, and what it searches, so a
 * cursor made for one search is refused for any other. */
interface TextCursor {
  scope: string[]
  filter: string
  terms: string
  /** The Status filter; absent for both. */
  issueState?: 'open' | 'closed'
  page: number
}

/** The last page a search can reach: GitHub returns at most 1,000 results
 * for one query, whatever the page size. */
function lastSearchPage(perPage: number): number {
  return Math.floor((SEARCH_MAX_PAGES * GITHUB_PAGE_SIZE) / perPage)
}

function decodeTextCursor(s: string, want: Omit<TextCursor, 'page'>, perPage: number): number {
  const c = readCursor<TextCursor>(s)
  const same = c && Array.isArray(c.scope)
    && c.scope.length === want.scope.length && c.scope.every((k, i) => k === want.scope[i])
    && c.filter === want.filter && c.terms === want.terms
    && (c.issueState ?? '') === (want.issueState ?? '')
  if (!same || !Number.isInteger(c.page) || c.page < 2 || c.page > lastSearchPage(perPage)) throw new InvalidCursorError()
  return c.page
}

/**
 * One page of the search box's results: one GitHub search through the same
 * query builder as every other search, with the box's terms added after the
 * admin's filter. Newest change first for words; best match for a number,
 * so the issue with that number comes back on the first page, which is the
 * only page a number search has.
 *
 * Spends one of the install's searches per page. With none left, it throws
 * `SearchBudgetError`, which the shared listing reports as "try again in a
 * minute" rather than an empty result.
 */
async function listByText(conn: ResolvedConnection, opts: ListIssuesOptions, text: string): Promise<IssuePage> {
  const search = gitHubSearchBoxTerms(text)
  if (!search) return { issues: [] }
  const filter = (opts.rawFilter ?? '').trim()
  const scope = [...new Set(opts.projectKeys)].sort()
  const asked = { scope, filter, terms: search.terms, ...(opts.state ? { issueState: opts.state } : {}) }
  const perPage = search.number !== undefined ? GITHUB_PAGE_SIZE : Math.min(Math.max(opts.limit, 1), GITHUB_PAGE_SIZE)
  const page = opts.cursor ? decodeTextCursor(opts.cursor, asked, perPage) : 1
  const take = takeSearch(conn)
  if (!take.ok) throw new SearchBudgetError(take.retryAt)
  const names = await repoNamesFor(conn, scope)
  const query = `${buildGitHubSearchQuery(names, filter, opts.state ? { state: opts.state } : {})} ${search.terms}`
  const url = search.number !== undefined
    ? searchUrl(query, null, 1, perPage)
    : searchUrl(query, 'updated', page, perPage, 'desc')
  const data = (await (await ghFetch(conn, url, 'searchIssues')).json()) as { incomplete_results?: boolean; items?: GhIssue[]; total_count?: number }
  // GitHub stops a slow search early and says so. Its partial results are
  // refused, as the listing refuses them: a number searched for could be
  // missing from them, and the list would then say it isn't in play.
  if (data.incomplete_results) throw new SearchIncompleteError()
  const inScope = new Set(scope)
  const issues: ExternalIssue[] = []
  for (const item of data.items ?? []) {
    if (search.number !== undefined && item.number !== search.number) continue
    const repoId = await repositoryIdOf(conn, item.repository_url)
    // The query names only the bound repositories; an issue moved out of
    // them since is still left out.
    if (inScope.has(repoId)) issues.push(normalizeIssue(conn.connectionId, repoId, item))
  }
  const more = search.number === undefined && page < lastSearchPage(perPage) && (data.total_count ?? 0) > page * perPage
  return {
    issues,
    ...(more
      ? { nextCursor: encodeCursor({ ...asked, page: page + 1 } satisfies TextCursor) }
      : {}),
  }
}

/**
 * One page of issues across the bound repositories, merged into one order
 * by update time, oldest first, as the shared sync expects: it saves the
 * latest time on each page as its position.
 *
 * Each repository is read from its saved time (see `RepoPosition`) and pull
 * requests are dropped. A repository whose loaded items run out is read
 * further before anything else is taken, because its next issue could be
 * older than every other repository's next one. When that would pass the
 * GitHub page budget, the page ends there, short or even empty, with the
 * cursor saying where each repository stopped. Sync ends a listing only
 * when no cursor is left.
 */
async function listMerged(conn: ResolvedConnection, opts: ListIssuesOptions): Promise<IssuePage> {
  const filter = (opts.rawFilter ?? '').trim()
  // The Status filter: `state=` on a plain list, `state:` in a search.
  const issueState = opts.state
  const start = (): RepoPosition => ({ ...(opts.updatedSince ? { since: opts.updatedSince } : {}), seen: [], tiePage: 1, done: false })
  const state: ListCursor = opts.cursor
    ? decodeCursor(opts.cursor, opts.projectKeys, filter, issueState)
    : {
        repos: filter
          ? { [SEARCH_SOURCE]: start() }
          : Object.fromEntries(opts.projectKeys.map((k) => [k, start()])),
        scope: [...new Set(opts.projectKeys)].sort(),
        filter,
        ...(issueState ? { issueState } : {}),
      }
  /** The search query for this listing, with its time terms. */
  const query = (terms: Parameters<typeof buildGitHubSearchQuery>[2] = {}) =>
    buildGitHubSearchQuery(repoNames, filter, { ...terms, ...(issueState ? { state: issueState } : {}) })
  const repoIds = Object.keys(state.repos)
  const scope = new Set(state.scope)
  const repoNames = filter ? await repoNamesFor(conn, state.scope) : []
  /** Search ran out of its budget before this page read anything. */
  let searchWait: Date | undefined
  /** The repository an item belongs to: the source itself for a plain
   * list, looked up from the item for search. */
  const repoOf = async (source: string, item: GhIssue): Promise<string> =>
    source === SEARCH_SOURCE ? repositoryIdOf(conn, item.repository_url) : source
  // Every repository needs at least one read to start.
  let budget = Math.max(MAX_GITHUB_PAGES_PER_PAGE, repoIds.length + 1)
  /** Items read but not used yet, oldest first, per repository. */
  const buffered = new Map<string, GhIssue[]>()

  /** Repositories whose last read was a short page: done once used up. */
  const markLastPage = new Set<string>()

  /** Mark an item used: it moves the repository's time forward. */
  const use = (pos: RepoPosition, item: GhIssue) => {
    if (item.updated_at !== pos.since) {
      // Leaving a group read by page number: remember it.
      if (pos.tiePage > 1 && pos.since) pos.ties = [...(pos.ties ?? []), { at: pos.since, ids: [...pos.seen] }]
      pos.since = item.updated_at
      pos.seen = []
      pos.tiePage = 1
    }
    // An item of a remembered group, back at a later time, was edited while
    // the listing ran: that group may have lost an unread item.
    for (const tie of pos.ties ?? []) {
      if (item.updated_at > tie.at && tie.ids.includes(item.id) && !(state.recheckFrom && state.recheckFrom <= tie.at)) {
        state.recheckFrom = tie.at
      }
    }
    pos.seen.push(item.id)
    if (pos.created) {
      if (item.created_at !== pos.created.since) {
        pos.created.since = item.created_at
        pos.created.seen = []
        pos.created.tiePage = 1
      }
      pos.created.seen.push(item.id)
    }
  }

  /** One raw page for a source, whether more lies beyond it, and for search
   * GitHub's count for the query; or null when the search budget is used
   * up. A plain list has no count, so a full page means maybe more; search
   * says exactly, so exactly 1,000 results is not mistaken for more. */
  const fetchRaw = async (source: string, pos: RepoPosition): Promise<{ raw: GhIssue[]; more: boolean; total?: number } | null> => {
    if (source !== SEARCH_SOURCE) {
      const res = await ghFetch(conn, pageUrl(source, pos.since, pos.tiePage, issueState), 'listIssues', source)
      const raw = (await res.json()) as GhIssue[]
      return { raw, more: raw.length >= GITHUB_PAGE_SIZE }
    }
    const take = takeSearch(conn)
    if (!take.ok) {
      searchWait = take.retryAt
      return null
    }
    const page = pos.created ? pos.created.tiePage : pos.tiePage
    const url = pos.created
      ? searchUrl(query({
          updatedAt: pos.since, ...(pos.created.since ? { createdFrom: pos.created.since } : {}),
        }), 'created', page)
      : pos.verify
        ? searchUrl(query({ updatedAt: pos.since }), 'updated', page)
        : searchUrl(query(pos.since ? { updatedFrom: pos.since } : {}), 'updated', page)
    const res = await ghFetch(conn, url, 'searchIssues')
    const data = (await res.json()) as { incomplete_results?: boolean; items?: GhIssue[]; total_count?: number }
    if (data.incomplete_results) throw new SearchIncompleteError()
    const raw = data.items ?? []
    const total = typeof data.total_count === 'number' ? data.total_count : undefined
    return { raw, more: total !== undefined ? total > page * GITHUB_PAGE_SIZE : raw.length >= GITHUB_PAGE_SIZE, ...(total !== undefined ? { total } : {}) }
  }

  /** GitHub's count of issues in the second at `pos.since` now, or null
   * when the search budget is used up. */
  const countSecond = async (pos: RepoPosition, createdAt?: string): Promise<number | null> => {
    const take = takeSearch(conn)
    if (!take.ok) {
      searchWait = take.retryAt
      return null
    }
    const url = searchUrl(query({ updatedAt: pos.since, ...(createdAt ? { createdAt } : {}) }), 'created', 1, 1)
    const data = (await (await ghFetch(conn, url, 'searchIssues')).json()) as { incomplete_results?: boolean; total_count?: number }
    if (data.incomplete_results) throw new SearchIncompleteError()
    return data.total_count ?? 0
  }

  /** Done with the second at `pos.since`: every issue in it is used. */
  const pastSecond = (pos: RepoPosition) => {
    pos.ties = [...(pos.ties ?? []), { at: pos.since!, ids: [...pos.seen] }]
    pos.since = nextSecond(pos.since!)
    pos.seen = []
    pos.tiePage = 1
    delete pos.created
    delete pos.verify
  }

  /** Items of a raw page not used yet. */
  const unused = (pos: RepoPosition, raw: GhIssue[]): GhIssue[] => {
    if (pos.created) {
      // By creation time inside one second: skip what this second already
      // used, in either pass, and what lies before the creation position.
      const c = pos.created
      const used = new Set(pos.seen)
      return raw.filter((i) => !used.has(i.id) && !(c.since && i.created_at && i.created_at < c.since))
    }
    const seen = new Set(pos.seen)
    return raw.filter((i) => !(pos.since && (i.updated_at < pos.since || (i.updated_at === pos.since && seen.has(i.id)))))
  }

  /** The next unused issue of a repository, using up pull requests on the
   * way. `undefined` when the repository has nothing more; `null` when the
   * budget ran out before it could tell. */
  const head = async (repoId: string): Promise<GhIssue | undefined | null> => {
    const pos = state.repos[repoId]!
    for (;;) {
      if (pos.done) return undefined
      let items = buffered.get(repoId)
      if (!items || items.length === 0) {
        if (budget <= 0) return null
        budget--
        const got = await fetchRaw(repoId, pos)
        if (got === null) return null
        const { raw, more } = got
        items = unused(pos, raw)
        if (pos.verify) {
          // The count moved, or the pass found an issue it hadn't used: run
          // the pass again once this one ends.
          if (pos.verify.total === undefined) pos.verify.total = got.total
          else if (got.total !== pos.verify.total) pos.verify.dirty = true
          if (items.length > 0) pos.verify.dirty = true
        }
        if (pos.created) {
          if (pos.created.since === undefined && pos.created.tiePage === 1 && pos.created.startTotal === undefined) {
            pos.created.startTotal = got.total
          }
          if (items.length > 0) pos.created.found = true
        }
        if (items.length === 0) {
          if (!more) {
            if (pos.created) {
              // The end of a pass. Clean (nothing new, and the second's count
              // unchanged): every issue of the second is read, carry on after
              // it. Otherwise run the pass again from the start.
              const endTotal = await countSecond(pos)
              if (endTotal === null) return null
              if (!pos.created.found && endTotal === pos.created.startTotal) pastSecond(pos)
              else pos.created = { seen: [], tiePage: 1 }
              continue
            }
            if (pos.verify) {
              if (pos.verify.dirty) pos.verify = { dirty: false }
              else pastSecond(pos)
              pos.tiePage = 1
              continue
            }
            if (repoId === SEARCH_SOURCE && pos.tiePage > 1) {
              // The listing ends inside a second read page by page: check it.
              pos.verify = { dirty: false }
              pos.tiePage = 1
              continue
            }
            // A short page with nothing new: this source is read to the end.
            pos.done = true
            return undefined
          }
          // A full page of items already used, all at one time: step on.
          if (pos.created) {
            const last = raw[raw.length - 1]!.created_at
            if (last && last !== pos.created.since) {
              // Used in the first pass, reaching a later creation second:
              // move the creation position there instead of paging, so
              // only one creation second is ever paged through.
              pos.created.since = last
              pos.created.tiePage = 1
              continue
            }
            if (pos.created.tiePage >= SEARCH_MAX_PAGES) {
              // Ten pages of one creation second are used. More results may
              // be later creation seconds: count this one exactly, and stop
              // only when it alone holds more than search can return.
              const exact = await countSecond(pos, pos.created.since)
              if (exact === null) return null
              if (exact > SEARCH_MAX_PAGES * GITHUB_PAGE_SIZE) throw new TooManyAtOnceError(pos.since!)
              pos.created.since = nextSecond(pos.created.since!)
              pos.created.tiePage = 1
              continue
            }
            pos.created.tiePage++
          } else if (repoId === SEARCH_SOURCE && pos.tiePage >= SEARCH_MAX_PAGES) {
            // Search can't page past 1,000: read this second by creation time.
            pos.created = { seen: [], tiePage: 1 }
          } else {
            pos.tiePage++
          }
          continue
        }
        buffered.set(repoId, items)
        // Nothing lies beyond these, for now. Not in the creation pass or a
        // check of one second, whose end is only the end of that second;
        // and not after paging through a second, which is checked first:
        // the next read finds nothing new and starts that check.
        const pagedSecond = repoId === SEARCH_SOURCE && pos.tiePage > 1
        if (!more && !pos.created && !pos.verify && !pagedSecond) markLastPage.add(repoId)
      }
      const item = items[0]!
      if (repoId === SEARCH_SOURCE && !pos.created && !pos.verify && pos.tiePage > 1 && pos.since && item.updated_at > pos.since) {
        // About to move past a second read page by page: check it first.
        buffered.delete(repoId)
        markLastPage.delete(repoId)
        pos.verify = { dirty: false }
        pos.tiePage = 1
        continue
      }
      if (item.pull_request === undefined) return item
      items.shift()
      use(pos, item)
      if (items.length === 0 && markLastPage.has(repoId)) { pos.done = true; return undefined }
    }
  }
  const out: ExternalIssue[] = []
  merge: while (out.length < opts.limit) {
    let best: { repoId: string; issue: GhIssue } | null = null
    for (const repoId of repoIds) {
      const h = await head(repoId)
      if (h === null) break merge
      if (h === undefined) continue
      if (!best || h.updated_at < best.issue.updated_at || (h.updated_at === best.issue.updated_at && h.id < best.issue.id)) {
        best = { repoId, issue: h }
      }
    }
    if (!best) break
    const repoId = await repoOf(best.repoId, best.issue)
    // Search is limited to the bound repositories already; an issue moved
    // into another one between pages is still left out.
    if (scope.has(repoId)) out.push(normalizeIssue(conn.connectionId, repoId, best.issue))
    const items = buffered.get(best.repoId)!
    items.shift()
    use(state.repos[best.repoId]!, best.issue)
    if (items.length === 0 && markLastPage.has(best.repoId)) state.repos[best.repoId]!.done = true
  }
  // Nothing read because the search budget ran out: wait, as for GitHub's
  // own rate limit, rather than hand back an empty page to be asked again.
  if (out.length === 0 && searchWait) throw new SearchBudgetError(searchWait)
  const finished = repoIds.every((id) => state.repos[id]!.done)
  return {
    issues: out,
    ...(finished ? {} : { nextCursor: encodeCursor(state) }),
    ...(state.recheckFrom ? { recheckFrom: state.recheckFrom } : {}),
  }
}

// ── Repository ids ────────────────────────────────────────────────────────

/** `repository_url` → repository id, kept briefly so reading many issues of
 * one repository costs one lookup. Keyed per install, like the field cache. */
const REPO_ID_CACHE_MS = 10 * 60 * 1000
const repoIdCache = new Map<string, { at: number; id: string }>()

async function repositoryIdOf(conn: ResolvedConnection, repositoryUrl: string): Promise<string> {
  const key = `${conn.credentials.installationId ?? conn.connectionId}:${repositoryUrl}`
  const hit = repoIdCache.get(key)
  if (hit && Date.now() - hit.at < REPO_ID_CACHE_MS) return hit.id
  const res = await ghFetch(conn, repositoryUrl, 'getRepository', repoFullName(repositoryUrl))
  const id = String(((await res.json()) as { id: number }).id)
  repoIdCache.set(key, { at: Date.now(), id })
  return id
}

/** Repository id → its current `owner/name`, kept as briefly as the field
 * cache. A rename shows up once the entry expires. */
const repoNameCache = new Map<string, { at: number; name: string | null }>()

/** The repository's current `owner/name`, or null when this install can no
 * longer see it (the listing reports that case itself). */
async function repositoryNameOf(conn: ResolvedConnection, repoId: string, fresh = false): Promise<string | null> {
  const key = `${conn.credentials.installationId ?? conn.connectionId}:${repoId}`
  const hit = repoNameCache.get(key)
  if (!fresh && hit && Date.now() - hit.at < FIELD_CACHE_MS) return hit.name
  let name: string | null
  try {
    const res = await ghFetch(conn, `/repositories/${encodeURIComponent(repoId)}`, 'getRepository', repoId)
    name = ((await res.json()) as { full_name: string }).full_name
  } catch (err) {
    if (err instanceof GitHubHttpError && err.status === 404) name = null
    else throw err
  }
  repoNameCache.set(key, { at: Date.now(), name })
  return name
}

// ── Field discovery cache ─────────────────────────────────────────────────

const FIELD_CACHE_MS = 15 * 60 * 1000
/** Issues, not counting pull requests, whose headings field discovery reads. */
const FIELD_SAMPLE_ISSUES = 200
const fieldCache = new Map<string, { at: number; fields: ExternalField[] }>()

/** Test-only reset. */
export function _resetGitHubFieldCache(): void {
  fieldCache.clear()
  valueCache.clear()
  repoIdCache.clear()
  repoNameCache.clear()
  searchLog.clear()
  countCache.clear()
}

/** How long a repository's labels, milestones and assignable people are
 * kept for the filter builder's pickers, which ask on every pause in typing. */
const VALUE_CACHE_MS = 60_000
const valueCache = new Map<string, { at: number; values: unknown }>()

/** Read one of a repository's value lists (labels, milestones, people),
 * served from a minute's cache per install. Plain REST reads, never a
 * search, so the 30-a-minute search budget is not spent on them. */
async function repoValues<T>(
  conn: ResolvedConnection,
  kind: 'labels' | 'milestones' | 'assignees',
  repoId: string,
  read: () => Promise<T[]>,
): Promise<T[]> {
  const key = `${conn.credentials.installationId ?? conn.connectionId}:${kind}:${repoId}`
  const hit = valueCache.get(key)
  if (hit && Date.now() - hit.at < VALUE_CACHE_MS) return hit.values as T[]
  const values = await read()
  valueCache.set(key, { at: Date.now(), values })
  return values
}

/** Every page of a repository list endpoint, within a page guard. */
async function readAllPages<T>(conn: ResolvedConnection, firstUrl: string, op: string, subject: string): Promise<T[]> {
  const out: T[] = []
  let url: string | null = firstUrl
  for (let guard = 0; url && guard < 50; guard++) {
    const res = await ghFetch(conn, url, op, subject)
    out.push(...((await res.json()) as T[]))
    url = nextLink(res)
  }
  // A list cut short is not the whole list: a caller reading it as complete
  // would call a name on a later page missing.
  if (url) throw new Error(`[github] ${op} exceeded the pagination guard`)
  return out
}

interface GhMilestone { number: number; title: string; state?: string }
interface GhUser { login: string }

/** A repository's milestones, open and closed. */
function milestonesOf(conn: ResolvedConnection, repoId: string): Promise<ExternalVersion[]> {
  return repoValues(conn, 'milestones', repoId, async () =>
    (await readAllPages<GhMilestone>(conn, `${API}/repositories/${encodeURIComponent(repoId)}/milestones?state=all&per_page=100`, 'listMilestones', repoId))
      .map((m) => ({ id: String(m.number), name: m.title, released: m.state === 'closed' })),
  )
}

/** A repository's labels, with their ids. */
function repoLabelsOf(conn: ResolvedConnection, repoId: string): Promise<ExternalIssueType[]> {
  return repoValues(conn, 'labels', repoId, () => githubInboundProvider.listProjectIssueTypes(conn, repoId))
}

/** A repository's label names. */
async function labelNamesOf(conn: ResolvedConnection, repoId: string): Promise<string[]> {
  return (await repoLabelsOf(conn, repoId)).map((l) => l.name)
}

/** Each repository's names for the given label ids, in `repoIds` order, for
 * a search. A label id belongs to one repository, so it names a label only
 * there. An id no repository has (a deleted label) names nothing, and so
 * does a name search can't hold, so its issues aren't counted. */
async function labelNamesByRepo(conn: ResolvedConnection, repoIds: string[], labelIds: string[]): Promise<string[][]> {
  const wanted = new Set(labelIds)
  const out: string[][] = []
  for (const repoId of repoIds) {
    const labels = (await repoLabelsOf(conn, repoId)).filter((l) => wanted.has(l.id) && labelTerm(l.name) !== null)
    out.push(labels.map((l) => l.name).sort())
  }
  return out
}

/** People who can be assigned issues in a repository, by login. */
function assigneesOf(conn: ResolvedConnection, repoId: string): Promise<string[]> {
  return repoValues(conn, 'assignees', repoId, async () =>
    (await readAllPages<GhUser>(conn, `${API}/repositories/${encodeURIComponent(repoId)}/assignees?per_page=100`, 'listAssignees', repoId))
      .map((u) => u.login),
  )
}

/** How many suggestions a picker gets at once. */
const MAX_SUGGESTIONS = 20

/** The names across the repositories that contain the query, once each,
 * ignoring case, those starting with it first. */
function matchingNames(lists: string[][], query: string): string[] {
  const q = query.trim().toLowerCase()
  const seen = new Map<string, string>()
  for (const list of lists) for (const n of list) if (!seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n)
  return [...seen.values()]
    .filter((n) => n.toLowerCase().includes(q))
    .sort((a, b) => Number(!a.toLowerCase().startsWith(q)) - Number(!b.toLowerCase().startsWith(q)) || a.localeCompare(b))
    .slice(0, MAX_SUGGESTIONS)
}

/** The base fields every GitHub issue has. */
const BASE_FIELDS: ExternalField[] = [
  { id: 'summary', name: 'Title' },
  { id: 'description', name: 'Body' },
]

// ── Provider ──────────────────────────────────────────────────────────────

/** The plain message for an install that can't read issues. */
export const NO_ISSUES_PERMISSION_MESSAGE =
  "The GitHub App can't read issues. In the App's settings, set Issues to Read and write, then approve the change on your GitHub account."

/** The plain messages for a typed-in token that can't be used. */
export const TOKEN_REJECTED_MESSAGE = "GitHub didn't accept that token. Check it was copied in full and hasn't expired."
export const TOKEN_NO_REPOSITORIES_MESSAGE = "That token can't see any repositories. Give it access to the repositories you want, then try again."
export const TOKEN_NO_ISSUES_MESSAGE =
  "That token can't read issues. Give it Issues: read access (for a fine-grained token) or the repo scope (for a classic token), then try again."
export const TOKEN_BUSY_MESSAGE = 'GitHub is limiting requests right now. Try again in a few minutes.'

/** How many repositories the token check tries to read issues from. */
const TOKEN_PROBE_REPOSITORIES = 5

/**
 * Check a typed-in token can read issues. Listing repositories needs only
 * Metadata access, so it proves nothing about issues, and fine-grained
 * tokens don't report their permissions in GitHub's replies. So this reads
 * one page of issues from each of the first few repositories, and accepts
 * the token when any read succeeds. Public issues are readable by any
 * token, so a token that sees only public repositories is accepted. Works
 * for classic and fine-grained tokens alike. Says who the token belongs to,
 * worked out from GitHub, so a caller never supplies the name.
 */
async function validateTypedToken(conn: ResolvedConnection): Promise<ConnectValidationResult> {
  const busy = (err: unknown) =>
    err instanceof GitHubHttpError && (err.status === 429 || (err.status === 403 && rateLimitResetOf(err.headers) !== null))
  const refuse = (reason: 'invalid_credentials' | 'unreachable' | 'missing_permission', message: string): ConnectValidationResult =>
    ({ ok: false, reason, message })
  let login: string
  let repos: Array<{ id: number }>
  try {
    login = ((await (await ghFetch(conn, '/user', 'tokenUser')).json()) as { login: string }).login
    repos = (await (await ghFetch(conn, '/user/repos?per_page=100&sort=full_name', 'tokenRepositories')).json()) as Array<{ id: number }>
  } catch (err) {
    if (err instanceof GitHubHttpError && err.status === 401) return refuse('invalid_credentials', TOKEN_REJECTED_MESSAGE)
    if (busy(err)) return refuse('unreachable', TOKEN_BUSY_MESSAGE)
    if (err instanceof GitHubHttpError || err instanceof TypeError) return refuse('unreachable', "OttoTester couldn't reach GitHub. Try again in a few minutes.")
    throw err
  }
  if (repos.length === 0) return refuse('missing_permission', TOKEN_NO_REPOSITORIES_MESSAGE)
  for (const repo of repos.slice(0, TOKEN_PROBE_REPOSITORIES)) {
    try {
      await ghFetch(conn, `/repositories/${repo.id}/issues?per_page=1&state=all`, 'tokenIssueProbe')
      return { ok: true, account: login }
    } catch (err) {
      if (busy(err)) return refuse('unreachable', TOKEN_BUSY_MESSAGE)
      // Denied, hidden, or issues turned off (410): try the next one.
      if (err instanceof GitHubHttpError && [403, 404, 410].includes(err.status)) continue
      if (err instanceof GitHubHttpError || err instanceof TypeError) return refuse('unreachable', "OttoTester couldn't reach GitHub. Try again in a few minutes.")
      throw err
    }
  }
  return refuse('missing_permission', TOKEN_NO_ISSUES_MESSAGE)
}

export const githubInboundProvider: InboundIssueProvider = {
  async validateConnection(conn: ResolvedConnection): Promise<ConnectValidationResult> {
    if (viaTypedToken(conn)) return validateTypedToken(conn)
    const perm = conn.credentials.issuesPermission
    if (perm !== 'read' && perm !== 'write') {
      return { ok: false, reason: 'missing_permission', message: NO_ISSUES_PERMISSION_MESSAGE }
    }
    return conn.credentials.token
      ? { ok: true }
      : { ok: false, reason: 'invalid_credentials', message: 'The GitHub App install could not sign in.' }
  },

  /** The repositories the sign-in can see: the install's, or for a typed-in
   * token, the person's own, the ones they collaborate on, and their
   * organizations'. The two endpoints reply in different shapes. */
  async listProjects(conn: ResolvedConnection): Promise<ExternalProject[]> {
    const out: ExternalProject[] = []
    const typed = viaTypedToken(conn)
    let url: string | null = typed
      ? `${API}/user/repos?per_page=100&sort=full_name`
      : `${API}/installation/repositories?per_page=100`
    for (let guard = 0; url && guard < 100; guard++) {
      const res = await ghFetch(conn, url, 'listProjects')
      const body = (await res.json()) as unknown
      const repos = (typed ? body : (body as { repositories?: unknown }).repositories ?? []) as Array<{ id: number; full_name: string }>
      for (const r of repos) out.push({ id: String(r.id), key: String(r.id), name: r.full_name })
      url = nextLink(res)
    }
    if (url) throw new Error('[github] listProjects exceeded the pagination guard')
    return out
  },

  /** A repository's labels: the classifiers a label binding maps. */
  async listProjectIssueTypes(conn: ResolvedConnection, projectKey: string): Promise<ExternalIssueType[]> {
    const out: ExternalIssueType[] = []
    let url: string | null = `${API}/repositories/${encodeURIComponent(projectKey)}/labels?per_page=100`
    for (let guard = 0; url && guard < 50; guard++) {
      const res = await ghFetch(conn, url, 'listLabels', projectKey)
      for (const l of (await res.json()) as GhLabel[]) {
        out.push({ id: String(l.id), name: l.name, ...(l.color ? { color: l.color } : {}) })
      }
      url = nextLink(res)
    }
    if (url) throw new Error('[github] listLabels exceeded the pagination guard')
    return out
  },

  /** Title, body, and the level-two headings found in the repository's 200
   * most recently updated issues, cached 15 minutes per repository. */
  async listProjectFields(conn: ResolvedConnection, projectKey: string): Promise<ExternalField[]> {
    if (!projectKey) return BASE_FIELDS
    // Kept per install, so one workspace's view of a repository is never
    // served to another. A cached list is served only after a cheap check
    // that this install can still see the repository, so access removed
    // within the cache's life is noticed.
    const cacheKey = `${conn.credentials.installationId ?? conn.connectionId}:${projectKey}`
    const cached = fieldCache.get(cacheKey)
    if (cached && Date.now() - cached.at < FIELD_CACHE_MS) {
      await ghFetch(conn, `/repositories/${encodeURIComponent(projectKey)}`, 'checkRepository', projectKey)
      return cached.fields
    }
    const byId = new Map<string, ExternalField>()
    let url: string | null =
      `${API}/repositories/${encodeURIComponent(projectKey)}/issues?state=all&sort=updated&direction=desc&per_page=100`
    // Pull requests come back in the same list and don't count, so pages
    // are read until 200 issues are seen, within the listing's page budget.
    let issuesSeen = 0
    for (let pages = 0; url && pages < MAX_GITHUB_PAGES_PER_PAGE && issuesSeen < FIELD_SAMPLE_ISSUES; pages++) {
      const res = await ghFetch(conn, url, 'listFields', projectKey)
      for (const issue of (await res.json()) as GhIssue[]) {
        if (issue.pull_request !== undefined || issuesSeen >= FIELD_SAMPLE_ISSUES) continue
        issuesSeen++
        for (const s of splitSections(issue.body ?? '')) if (!byId.has(s.id)) byId.set(s.id, { id: s.id, name: s.name })
      }
      url = nextLink(res)
    }
    const fields = [...BASE_FIELDS, ...[...byId.values()].sort((a, b) => a.name.localeCompare(b.name))]
    fieldCache.set(cacheKey, { at: Date.now(), fields })
    return fields
  },

  /** A repository rename changes every issue's `owner/name#number` key
   * without updating the issues, so the listing never returns them. Checks
   * each bound repository's current name and gives the new keys. */
  async currentDisplayKeys(conn, issues, projectKeys) {
    const out: Array<{ externalId: string; displayKey: string }> = []
    for (const repoId of projectKeys) {
      const mine = issues.filter((i) => i.readHandle?.startsWith(`${repoId}/`))
      if (mine.length === 0) continue
      let name = await repositoryNameOf(conn, repoId)
      if (!name) continue
      const keyOf = (n: string, i: (typeof mine)[number]) => `${n}#${i.readHandle!.slice(repoId.length + 1)}`
      // A saved key that disagrees with a remembered name may be the newer
      // one (an import read the issue after a rename): ask GitHub again
      // before calling it a rename, so a stale name never undoes it.
      if (mine.some((i) => keyOf(name!, i) !== i.displayKey)) {
        name = await repositoryNameOf(conn, repoId, true)
        if (!name) continue
      }
      for (const i of mine) {
        const key = keyOf(name, i)
        if (key !== i.displayKey) out.push({ externalId: i.externalId, displayKey: key })
      }
    }
    return out
  },

  async listIssues(conn: ResolvedConnection, opts: ListIssuesOptions): Promise<IssuePage> {
    // Checked at save; a filter stored some other way is checked again, so
    // one that could widen the search is never run.
    const refusal = opts.rawFilter ? checkGitHubFilterText(opts.rawFilter) : null
    if (refusal) throw new GitHubFilterError(refusal)
    if (opts.text?.trim()) return listByText(conn, opts, opts.text)
    return listMerged(conn, opts)
  },

  /** Whether the filter runs, and how many issues it matches in the bound
   * repositories. Remembered for a minute, because every check spends one
   * of the install's 30 searches a minute.
   *
   * `issueTypeIds` holds the label ids set to requirement or defect. Only
   * issues carrying one of them, in the repository that label belongs to,
   * are counted, because the import list leaves the rest out. With none set,
   * or none of them still in the repositories, the count is 0 and no search
   * is spent. */
  async validateScopeFilter(conn, opts): Promise<ScopeFilterValidation> {
    const refusal = checkGitHubFilterText(opts.rawFilter)
    if (refusal) return { ok: false, reason: 'invalid', message: refusal }
    if (opts.issueTypeIds.length === 0) return { ok: true, count: 0 }
    const key = [
      conn.credentials.installationId ?? conn.connectionId,
      [...opts.projectKeys].sort().join(','),
      [...new Set(opts.issueTypeIds)].sort().join(','),
      opts.rawFilter.trim(),
    ].join(':')
    const hit = countCache.get(key)
    if (hit && Date.now() - hit.at < COUNT_CACHE_MS) return { ok: true, count: hit.count }
    const labelNames = await labelNamesByRepo(conn, opts.projectKeys, opts.issueTypeIds)
    if (labelNames.every((n) => n.length === 0)) return { ok: true, count: 0 }
    const take = takeSearch(conn)
    if (!take.ok) return { ok: false, reason: 'busy', message: SEARCH_BUSY_MESSAGE }
    const names = await repoNamesFor(conn, opts.projectKeys)
    const labels = names.map((repo, i) => ({ repo, names: labelNames[i]! }))
    let res: Response
    try {
      res = await ghFetch(conn, searchUrl(buildGitHubSearchQuery(names, opts.rawFilter, { labels }), 'updated', 1, 1), 'countIssues')
    } catch (err) {
      if (err instanceof GitHubHttpError && err.status === 422) return { ok: false, reason: 'invalid', message: FILTER_NOT_READ_MESSAGE }
      if (err instanceof GitHubHttpError && classifyGitHubError(err).kind === 'rate_limited') {
        return { ok: false, reason: 'busy', message: SEARCH_BUSY_MESSAGE }
      }
      throw err
    }
    const count = ((await res.json()) as { total_count?: number }).total_count ?? 0
    countCache.set(key, { at: Date.now(), count })
    return { ok: true, count }
  },

  async getIssue(conn: ResolvedConnection, ref: IssueRef): Promise<ExternalIssue> {
    // By read handle when there is one: it survives a rename.
    const handle = ref.readHandle && /^(\d+)\/(\d+)$/.exec(ref.readHandle)
    let res: Response
    if (handle) {
      res = await ghFetch(conn, `/repositories/${handle[1]}/issues/${handle[2]}`, 'getIssue', ref.displayKey.split('#')[0])
    } else {
      const m = /^([^/#]+\/[^#]+)#(\d+)$/.exec(ref.displayKey)
      if (!m) throw new Error(`[github] not an issue key: ${ref.displayKey}`)
      res = await ghFetch(conn, `/repos/${m[1]}/issues/${m[2]}`, 'getIssue', m[1])
    }
    const issue = (await res.json()) as GhIssue
    if (issue.pull_request !== undefined) throw new GitHubHttpError('getIssue', 404, new Headers(), ref.displayKey)
    // The repository the issue is in NOW, from GitHub's reply, never the
    // handle's: GitHub redirects a read of a transferred issue, and an issue
    // moved into a repository the app doesn't use must fail the import's
    // bound-repository check. The handle is refreshed from it too.
    const repoId = await repositoryIdOf(conn, issue.repository_url)
    return normalizeIssue(conn.connectionId, repoId, issue)
  },

  /** A repository's milestones: the Milestone filter's values. */
  async listVersions(conn: ResolvedConnection, projectKey: string): Promise<ExternalVersion[]> {
    return milestonesOf(conn, projectKey)
  },

  /** Labels in the selected repositories whose name contains the query. */
  async suggestLabels(conn: ResolvedConnection, query: string, projectKeys: string[] = []): Promise<string[]> {
    if (projectKeys.length === 0) return []
    return matchingNames(await Promise.all(projectKeys.map((k) => labelNamesOf(conn, k))), query)
  },

  /** People who can be assigned in the selected repositories, by login. The
   * login is what GitHub search's `assignee:` takes, so it is both the value
   * and the name shown. */
  async searchUsers(conn: ResolvedConnection, query: string, projectKeys: string[] = []): Promise<ExternalUser[]> {
    if (projectKeys.length === 0) return []
    const logins = matchingNames(await Promise.all(projectKeys.map((k) => assigneesOf(conn, k))), query)
    return logins.map((login) => ({ accountId: login, displayName: login }))
  },

  /** Whether each saved label or milestone name is still in the selected
   * repositories. Each repository is read on its own, so one that fails
   * makes a name not found elsewhere "unknown", never "missing". */
  async checkFilterValues(conn, field, names, projectKeys) {
    const reads = await Promise.all(projectKeys.map(async (k) => {
      try {
        const list = field === 'labels' ? await labelNamesOf(conn, k) : (await milestonesOf(conn, k)).map((m) => m.name)
        return new Set(list.map((n) => n.toLowerCase()))
      } catch {
        return null
      }
    }))
    const failed = reads.some((r) => r === null)
    const out: Record<string, FilterValueStatus> = {}
    for (const name of names) {
      const found = reads.some((r) => r?.has(name.toLowerCase()))
      out[name] = found ? 'found' : failed || projectKeys.length === 0 ? 'unknown' : 'missing'
    }
    return out
  },

  checkScopeFilter: checkGitHubFilterText,

  classifyError: classifyGitHubError,
}

// ── Scope filter text ─────────────────────────────────────────────────────

export const FILTER_WIDENS_MESSAGE = 'The filter can only narrow the repositories this app uses.'
/** The order is OttoTester's to set, so `sort:` is refused with the same words. */
export const FILTER_SORT_MESSAGE = FILTER_WIDENS_MESSAGE
export const FILTER_QUOTE_MESSAGE = 'The filter has a quote that is never closed.'
export const FILTER_NOT_READ_MESSAGE = "GitHub couldn't read that filter. Check how each term is spelled."
export const SEARCH_BUSY_MESSAGE = trackerBusyMessage('GitHub')

/** A refused filter met at listing time, classified as a bad filter. */
export class GitHubFilterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitHubFilterError'
  }
}

const WIDENING_TERM = /^-?(repo|org|user):/i
const PULL_REQUEST_TERM = /^-?(is|type):(pr|pull-request|pullrequest)$/i
const SORT_TERM = /^-?sort:/i

/**
 * Local checks on a GitHub search filter, before GitHub is asked. The
 * filter is placed inside its own parentheses next to the bound
 * repositories, so it may only narrow: outside quotes it may not name a
 * repository, owner or pull requests, or set the order, and its
 * parentheses and quotes must close. Inside quotes anything goes, so
 * `label:"repo:tools"` is a label name.
 */
export function checkGitHubFilterText(text: string): string | null {
  const terms: string[] = []
  let term = ''
  let depth = 0
  let quoted = false
  const flush = () => { if (term) terms.push(term); term = '' }
  for (const ch of text) {
    if (ch === '"') { quoted = !quoted; term += ch; continue }
    if (quoted) { term += ch; continue }
    if (ch === '(' || ch === ')') {
      flush()
      depth += ch === '(' ? 1 : -1
      if (depth < 0) return UNBALANCED_FILTER_MESSAGE
      continue
    }
    if (/\s/.test(ch)) { flush(); continue }
    term += ch
  }
  if (quoted) return FILTER_QUOTE_MESSAGE
  if (depth !== 0) return UNBALANCED_FILTER_MESSAGE
  flush()
  for (const t of terms) {
    if (WIDENING_TERM.test(t) || PULL_REQUEST_TERM.test(t)) return FILTER_WIDENS_MESSAGE
    if (SORT_TERM.test(t)) return FILTER_SORT_MESSAGE
  }
  return null
}

const COUNT_CACHE_MS = 60_000
const countCache = new Map<string, { at: number; count: number }>()

/** When GitHub says calls may resume, from a rate-limit reply's headers,
 * or null when the reply isn't a rate limit. `retry-after` (seconds) is
 * GitHub's answer for its secondary limits; `x-ratelimit-reset` (epoch
 * seconds, with no requests left) for its primary ones. A reply with
 * neither but no requests left waits a minute. */
export function rateLimitResetOf(headers: Headers, now = Date.now()): Date | null {
  const after = Number(headers.get('retry-after'))
  if (headers.has('retry-after') && Number.isFinite(after) && after >= 0) return new Date(now + after * 1000)
  if (headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(headers.get('x-ratelimit-reset'))
    return Number.isFinite(reset) && reset > 0 ? new Date(Math.max(reset * 1000, now)) : new Date(now + 60_000)
  }
  return null
}

/** What a failed GitHub call means. */
export function classifyGitHubError(err: unknown): ClassifiedTrackerError {
  if (err instanceof SignInUnavailableError) {
    return {
      kind: 'not_installed',
      permanent: true,
      reason: 'the GitHub App is no longer installed',
      ...(err.subject ? { subject: err.subject } : {}),
    }
  }
  if (err instanceof GitHubHttpError) {
    const subject = err.subject ? { subject: err.subject } : {}
    if (err.status === 410) return { kind: 'not_found', permanent: true, reason: 'the issue was deleted' }
    if (err.status === 404) {
      return { kind: 'project_not_visible', permanent: true, reason: 'OttoTester can no longer see this repository', ...subject }
    }
    if (err.status === 401) return { kind: 'sign_in_rejected', permanent: true, reason: "the connection's credentials were rejected" }
    if (err.status === 403 || err.status === 429) {
      // A rate limit is not a refused sign-in: wait for GitHub's reset time.
      const retryAt = rateLimitResetOf(err.headers)
      if (retryAt || err.status === 429) {
        return { kind: 'rate_limited', permanent: false, reason: 'GitHub asked OttoTester to slow down', retryAt: retryAt ?? new Date(Date.now() + 60_000) }
      }
      return { kind: 'sign_in_rejected', permanent: true, reason: "the connection isn't allowed to read this" }
    }
    // A search GitHub couldn't run: the filter, not the connection.
    if (err.status === 422) return { kind: 'bad_filter', permanent: true, reason: FILTER_NOT_READ_MESSAGE }
    if (err.status >= 500) return { kind: 'unreachable', permanent: false, reason: err.message }
  }
  if (err instanceof SearchBudgetError) {
    return { kind: 'rate_limited', permanent: false, reason: 'GitHub asked OttoTester to slow down', retryAt: err.retryAt }
  }
  // Not read: asked again next time, from where the scan stopped.
  if (err instanceof SearchIncompleteError) return { kind: 'unreachable', permanent: false, reason: "GitHub's search didn't finish" }
  if (err instanceof TooManyAtOnceError) {
    return { kind: 'too_many_at_once', permanent: false, reason: 'more than 1,000 issues changed in the same second' }
  }
  if (err instanceof GitHubFilterError) return { kind: 'bad_filter', permanent: true, reason: err.message }
  if (err instanceof TypeError) return { kind: 'unreachable', permanent: false, reason: err.message }
  const msg = err instanceof Error ? err.message : String(err)
  return { kind: 'other', permanent: false, reason: msg }
}

/** GitHub Issues' self-description. Signs in through the workspace's GitHub
 * App install by default, or with a personal token for a team whose org
 * hasn't approved the App. */
export const githubDescriptor: ProviderDescriptor = {
  provider: 'github',
  displayName: 'GitHub',
  connectionName: 'GitHub Issues',
  logoKey: 'github',
  projectNoun: 'repository',
  issueTypeNoun: 'label',
  credentialSource: 'workspace-github-app',
  durableCursor: true,
  // Search lags behind recent edits; each listing starts this far back.
  cursorLagSeconds: 300,
  filterLanguage: 'github-search',
  strictFieldPrefix: SECTION_PREFIX,
  capabilities: { inboundIssues: true },
  classificationScheme: 'label',
  credentialSchema: [{ key: 'token', label: 'Personal token', secret: true }],
  pagination: 'cursor',
}
