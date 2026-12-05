/**
 * Jira Cloud inbound adapter.
 *
 * Implements `InboundIssueProvider` (read + discovery) against the Jira
 * Cloud REST API v3, plus the provider descriptor. Auth is HTTP Basic
 * with `base64(email:apiToken)` — the Jira Cloud pattern.
 *
 * **Verified live against a Jira Cloud sandbox (2026-07-22).** All six
 * `InboundIssueProvider` methods were exercised against a real instance:
 * auth (`/myself`), project + issue-type + field discovery, the
 * token-cursor `/search/jql` search across multiple pages, and `getIssue`
 * normalization (identity/revision split + ADF→text). The endpoint shapes
 * below held. Request-building + normalization are also unit-tested
 * against a mocked HTTP surface (`jira.test.ts`).
 *
 * Content-field normalization: the content-field
 * map (`fields`) flattens scalar strings, ADF, and **string arrays**
 * (notably **Labels** → "a, b") so any text-bearing field the operator
 * maps in the binding actually yields text. Object-valued fields (status,
 * priority) and object-arrays (components / fix-versions) are still
 * omitted — they are structured metadata, not prose the Proposer reads.
 *
 * Endpoints (confirmed live, Jira Cloud REST v3):
 *   - validate:   GET  /rest/api/3/myself
 *   - projects:   GET  /rest/api/3/project/search?maxResults&startAt   → { values:[{id,key,name}], isLast }
 *   - types:      GET  /rest/api/3/project/{key}?expand=issueTypes     → { issueTypes:[{id,name}] }
 *   - fields:     GET  /rest/api/3/field                               → [{id,name}]   (instance-global)
 *   - search:     POST /rest/api/3/search/jql                          → { issues, nextPageToken, isLast }
 *                 (the token-cursor "enhanced JQL" search that replaced
 *                  the deprecated offset-based GET /rest/api/3/search)
 *   - issue:      GET  /rest/api/3/issue/{key}?fields=*navigable
 *
 * Change signal (`revisionToken`) = the issue's `updated` timestamp, per
 * the epic. Identity = `externalId` (the numeric issue id, stable);
 * `displayKey` (`PROJ-101`) is display-only.
 */
import type {
  InboundIssueProvider,
  ProviderDescriptor,
  ResolvedConnection,
  ConnectValidationResult,
  ExternalProject,
  ExternalIssueType,
  ExternalField,
  ExternalVersion,
  ExternalPriority,
  ExternalUser,
  ExternalIssue,
  ExternalAttachment,
  IssuePage,
  ListIssuesOptions,
  ScopeFilterValidation,
  ClassifiedTrackerError,
  IssueRef,
} from './inbound.js'
import { UNBALANCED_FILTER_MESSAGE } from './inbound.js'
import { issueKeySearched, issueNumberSearched, searchWordsOf } from '@ottotester/shared-types'

// ── Credentials + transport ──────────────────────────────────────────────

interface JiraCredentials {
  baseUrl: string
  email: string
  token: string
}

/** Narrow the resolved connection's credential blob to Jira's shape and
 * normalize the base URL (drop trailing slashes). Throws if a required
 * field is missing — a connection can't call Jira without all three. */
function creds(conn: ResolvedConnection): JiraCredentials {
  const baseUrl = conn.credentials.baseUrl
  const email = conn.credentials.email
  const token = conn.credentials.token
  if (!baseUrl || !email || !token) {
    throw new Error('[jira] connection is missing baseUrl / email / token')
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), email, token }
}

function authHeader(c: JiraCredentials): string {
  return 'Basic ' + Buffer.from(`${c.email}:${c.token}`).toString('base64')
}

async function jiraFetch(c: JiraCredentials, path: string, init?: RequestInit): Promise<Response> {
  // Normalize any header input (object / array / `Headers`) then force the
  // computed Basic auth LAST — so a caller can neither override it nor
  // silently drop it by passing a `Headers` instance (object spread would
  // skip its entries).
  const headers = new Headers(init?.headers)
  headers.set('Authorization', authHeader(c))
  if (!headers.has('Accept')) headers.set('Accept', 'application/json')
  return fetch(`${c.baseUrl}${path}`, { ...init, headers })
}

// ── ADF → plain text ──────────────────────────────────────────────────────

/** Block-level ADF node types that should end with a newline so the
 * flattened text stays readable for the Proposer. */
const ADF_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'listItem',
  'blockquote',
  'codeBlock',
  'rule',
])

/**
 * Flatten an Atlassian Document Format (ADF) value into plain text.
 * Jira Cloud v3 returns rich fields (description, custom text fields) as
 * an ADF JSON tree; the Proposer needs plain text. Defensive:
 *   - a plain string passes through (older API / already-flat),
 *   - `null` / non-object → empty string,
 *   - collects `text` nodes, treats `hardBreak` as a newline, and ends
 *     block nodes with a newline.
 * Exported for unit testing.
 */
export function adfToText(node: unknown): string {
  const raw = adfWalk(node)
  // Collapse 3+ newlines to 2, trim edges.
  return raw.replace(/\n{3,}/g, '\n\n').trim()
}

function adfWalk(node: unknown): string {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (typeof node !== 'object') return ''
  const n = node as { type?: string; text?: string; content?: unknown[] }
  if (n.type === 'text' && typeof n.text === 'string') return n.text
  if (n.type === 'hardBreak') return '\n'
  let out = ''
  if (Array.isArray(n.content)) out = n.content.map(adfWalk).join('')
  if (n.type && ADF_BLOCK_TYPES.has(n.type)) out += '\n'
  return out
}

/** True if a value looks like an ADF document (has a `type`/`content`
 * shape) rather than a scalar. */
function isAdf(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('content' in (value as object) || (value as { type?: string }).type === 'doc')
  )
}

// ── Normalization ─────────────────────────────────────────────────────────

/** One entry in Jira's `fields.attachment[]`. `content`
 * is the authenticated download URL. */
interface JiraAttachment {
  filename?: string
  mimeType?: string
  content?: string
  size?: number
}

interface JiraIssue {
  id: string
  key: string
  fields: Record<string, unknown> & {
    summary?: string
    description?: unknown
    updated?: string
    status?: { name?: string }
    issuetype?: { id?: string; name?: string }
    project?: { id?: string; key?: string; name?: string }
    labels?: unknown
    attachment?: JiraAttachment[]
  }
}

/** Normalize a single content field value into plain text: strings pass
 * through, ADF is flattened, anything else is skipped (returned
 * undefined so the caller omits it from the `fields` map). */
function normalizeFieldValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (isAdf(value)) return adfToText(value)
  // Array-valued fields: join the text-bearing elements so a field the
  // operator maps as content actually yields text. `labels` is an array
  // of strings → "a, b". Object-arrays (components / fix-versions)
  // contribute nothing and drop out — they are structured metadata, not
  // prose.
  if (Array.isArray(value)) {
    const parts = value
      .map((el) => (typeof el === 'string' ? el : isAdf(el) ? adfToText(el) : ''))
      .filter((s) => s.length > 0)
    return parts.length > 0 ? parts.join(', ') : undefined
  }
  return undefined
}

/** An issue's page on the Jira site: the connection's address plus
 * `/browse/<key>`. Undefined when the address isn't http or https, so a
 * mistyped one never becomes a link. */
export function jiraIssueUrl(baseUrl: string, key: string): string | undefined {
  if (!key) return undefined
  try {
    const site = new URL(baseUrl)
    if (site.protocol !== 'https:' && site.protocol !== 'http:') return undefined
  } catch {
    return undefined
  }
  return `${baseUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`
}

/** Map a raw Jira issue into the normalized `ExternalIssue`. `baseUrl` is
 * the connection's site address, for the issue's own page. */
function normalizeIssue(connectionId: string, issue: JiraIssue, baseUrl: string): ExternalIssue {
  const f = issue.fields ?? {}
  // Build the content-field map (fieldId → plain text) for the ingest to
  // assemble the binding's selected fields (Slice 1b / Slice 2). Only
  // text-bearing fields (string or ADF) land here.
  const fields: Record<string, string> = {}
  for (const [fieldId, value] of Object.entries(f)) {
    const text = normalizeFieldValue(value)
    if (text !== undefined && text !== '') fields[fieldId] = text
  }
  const url = jiraIssueUrl(baseUrl, issue.key)
  return {
    provider: 'jira',
    connectionId,
    externalId: issue.id,
    displayKey: issue.key,
    projectId: f.project?.id ?? '',
    projectKey: f.project?.key ?? '',
    projectName: f.project?.name ?? '',
    type: { id: f.issuetype?.id ?? '', name: f.issuetype?.name ?? '' },
    // Jira labels are plain strings with no id of their own, so the name is
    // the id. Carried for completeness; Jira sorts by type, not label.
    labels: Array.isArray(f.labels)
      ? f.labels.filter((l): l is string => typeof l === 'string' && l.length > 0).map((l) => ({ id: l, name: l }))
      : [],
    status: f.status?.name ?? '',
    summary: f.summary ?? '',
    description: adfToText(f.description),
    fields,
    // Opaque change signal — Jira's `updated` timestamp (decision #2).
    revisionToken: f.updated ?? '',
    updatedAt: f.updated ?? '',
    ...(url ? { url } : {}),
  }
}

/** True when `url` is on the same origin as the connection's Jira host.
 * Guards against sending the Basic-auth header to an unexpected host if a
 * `content` URL is ever cross-origin or tampered. */
function isSameOrigin(url: string, baseUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(baseUrl).origin
  } catch {
    return false
  }
}

/** Download one attachment's bytes. The `content` URL is
 * absolute; we only send Basic auth when it is SAME-ORIGIN as the
 * connection's Jira host, so a cross-origin or tampered URL can never
 * receive the credentials. Jira may then 302 to a signed media URL —
 * `fetch` strips the Authorization header on that cross-origin redirect
 * (correct: the media URL is pre-signed), so a single redirect-following
 * fetch downloads the bytes. */
async function loadAttachmentBytes(c: JiraCredentials, contentUrl: string): Promise<Uint8Array> {
  if (!isSameOrigin(contentUrl, c.baseUrl)) {
    throw new Error('[jira] refusing to download attachment from a non-Jira-origin URL')
  }
  const res = await fetch(contentUrl, { headers: { Authorization: authHeader(c), Accept: '*/*' } })
  if (!res.ok) throw new Error(`[jira] attachment download failed: ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

/** Map Jira's `fields.attachment[]` into provider-neutral
 * `ExternalAttachment`s with a lazy, authenticated `loadBytes`.
 * Entries without a download URL are skipped; filename / mime
 * fall back to safe defaults. No Jira URL escapes the adapter. */
function buildAttachments(c: JiraCredentials, raw: JiraAttachment[] | undefined): ExternalAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: ExternalAttachment[] = []
  for (const a of raw) {
    if (!a || typeof a.content !== 'string' || a.content === '') continue
    const content = a.content
    out.push({
      filename: typeof a.filename === 'string' && a.filename ? a.filename : 'attachment',
      mimeType: typeof a.mimeType === 'string' && a.mimeType ? a.mimeType : 'application/octet-stream',
      // Only a finite, non-negative size — Slice 2's byte cap relies on it;
      // NaN / negative from malformed provider data is dropped (Copilot).
      ...(typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? { sizeBytes: a.size } : {}),
      loadBytes: () => loadAttachmentBytes(c, content),
    })
  }
  return out
}

/** The fields the search asks Jira to return — the identity/display set
 * plus `*navigable` so any operator-mapped custom content field is
 * present in the response for the `fields` map. */
const SEARCH_FIELDS = ['*navigable', 'summary', 'description', 'status', 'updated', 'issuetype', 'project', 'labels']

export interface BuildJqlOptions {
  projectKeys: string[]
  issueTypeIds?: string[]
  /** Raw JQL scope fragment AND-ed into the query — the binding's saved
   * scope filter. Wrapped in parentheses so its own AND/OR can't
   * bleed into the surrounding project/type/updated clauses. Must NOT carry
   * ORDER BY (rejected at the save route; ORDER BY is exclusively ours). */
  filterJql?: string
  /** ISO-8601 lower bound on the change timestamp. Emitted as a
   * conservative `updated >= "<date>"` clause via `formatUpdatedSince`. */
  updatedSince?: string
  /** Ordering. `updatedDesc` (default) = the human browser (newest first);
   * `updatedAsc` = the sync's forward, resumable cursor walk; `none` =
   * omit ORDER BY entirely (the approximate-count query needs no sort). */
  order?: 'updatedAsc' | 'updatedDesc' | 'none'
  /** One clause from the issue list's search box, made by `jiraTextSearch`
   * from the person's text and AND-ed in after the filter. Never the raw
   * text. */
  textJql?: string
  /** The issue list's Status filter. Open is any status outside Jira's
   * Done category, so To Do and In Progress both count; closed is Done. */
  state?: 'open' | 'closed'
}

/** Format an ISO-8601 instant into a Jira JQL date bound for `updated >=`.
 *
 * Jira JQL date comparisons are DATE-string based, interpreted in the
 * search user's timezone, and only minute-precise — comparing a raw UTC
 * instant risks a timezone-offset SKIP (silently missing a changed issue).
 * We trade precision for safety: floor to the day and step back one full
 * day, emitting `"yyyy-MM-dd"`. A one-day margin exceeds any real timezone
 * offset (±14h), so the bound can never be too NARROW (never skips a
 * changed issue) — only too BROAD, re-listing up to ~2 days of already-seen
 * issues, which the sync collapses to no-ops via its revision-token diff.
 * Tightening to minute precision in the instance timezone is a possible
 * future refinement. Returns '' on an unparseable cursor so the
 * caller omits the clause (a full listing) rather than emit broken JQL. */
export function formatUpdatedSince(iso: string): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const d = new Date(t - 24 * 60 * 60 * 1000)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Extract a human-readable message from a Jira error response body
 * (`errorMessages[]` or the `errors{}` map), falling back to `fallback`
 * when the body isn't the expected shape. Used to surface a specific
 * "that filter isn't valid" reason on a 400. */
async function extractJiraError(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { errorMessages?: unknown; errors?: Record<string, unknown> }
    if (Array.isArray(data.errorMessages) && typeof data.errorMessages[0] === 'string') {
      return data.errorMessages[0]
    }
    if (data.errors && typeof data.errors === 'object') {
      const first = Object.values(data.errors)[0]
      if (typeof first === 'string') return first
    }
  } catch {
    /* non-JSON body — use the fallback */
  }
  return fallback
}

/** The plain refusal for a filter whose parentheses don't pair up. */
export { UNBALANCED_FILTER_MESSAGE }

/** Do the filter's own parentheses pair up? The filter is wrapped in
 * parentheses so it can only narrow the app's projects and types. A filter
 * like `status = Done) OR (project = OTHER` closes that wrap early and widens
 * the query, yet has as many `(` as `)`, so counting totals is not enough.
 * This reads left to right and refuses when the open count drops below zero
 * or does not end at zero. Parentheses inside a quoted value don't count; a
 * backslash inside quotes escapes the next character, so `\"` stays part of
 * the value and `\\"` ends it. An unfinished quote is refused too. */
export function hasBalancedJqlParens(text: string): boolean {
  let depth = 0
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth < 0) return false
  }
  return depth === 0 && quote === null
}

/** The plain refusal for a filter that tries to sort. */
export const ORDER_BY_FILTER_MESSAGE =
  "The scope filter can't set a sort order — it only chooses which issues to include."

/** Local checks on a JQL scope filter, before Jira is asked. The filter only
 * chooses which issues to include, so it can't set a sort order, and its
 * parentheses must pair up so it can't close the wrap that keeps it inside
 * the app's projects and types. Returns a plain refusal, or null. */
export function checkJqlScopeFilter(text: string): string | null {
  if (/\border\s+by\b/i.test(text)) return ORDER_BY_FILTER_MESSAGE
  if (!hasBalancedJqlParens(text)) return UNBALANCED_FILTER_MESSAGE
  return null
}

/** What a failed Jira call means. Every adapter method throws
 * `[jira] <method>: <status>` on a non-OK answer, so the status is read off
 * the end of the message. A 404 means the issue is gone and a 401 or 403
 * means the sign-in was refused; both are permanent. A 5xx, or a fetch that
 * never got an answer (a `TypeError` from `fetch`), means Jira couldn't be
 * reached. The unbalanced-filter refusal from `buildJql` is a bad filter.
 * The wording of `reason` for 404 and 401/403 is the import status text the
 * shared import used before this rule moved here, kept word for word. */
export function classifyJiraError(err: unknown): ClassifiedTrackerError {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg === UNBALANCED_FILTER_MESSAGE) return { kind: 'bad_filter', permanent: true, reason: msg }
  const m = msg.match(/:\s*(\d{3})\s*$/)
  const status = m ? Number(m[1]) : undefined
  if (status === 404) return { kind: 'not_found', permanent: true, reason: 'the issue no longer exists' }
  if (status === 401 || status === 403) {
    return { kind: 'sign_in_rejected', permanent: true, reason: "the connection's credentials were rejected" }
  }
  if ((status !== undefined && status >= 500) || err instanceof TypeError) {
    return { kind: 'unreachable', permanent: false, reason: msg }
  }
  return { kind: 'other', permanent: false, reason: msg }
}

/**
 * What a person typed in the issue list's search box, as JQL that can only
 * narrow. An issue key of a bound project (`SHOP-12`) is looked up as that
 * key; text shaped like a key of any other project (`UTF-8`) is words. A
 * bare number is looked up in each bound project, because a Jira key
 * always carries its project. Anything else becomes a `summary ~` clause
 * over the words `searchWordsOf` keeps, so no JQL reaches the query. Null
 * when nothing is left to search.
 */
export function jiraTextSearch(text: string, projectKeys: string[]): { keys: string[] } | { summaryJql: string } | null {
  const key = issueKeySearched(text, projectKeys)
  if (key) return { keys: [key] }
  const n = issueNumberSearched(text)
  if (n) return { keys: projectKeys.map((p) => `${p}-${n}`) }
  const words = searchWordsOf(text)
  // Words keep only letters, digits and apostrophes, so nothing in them
  // can end the quoted string or escape out of it.
  return words.length > 0 ? { summaryJql: `summary ~ "${words.join(' ')}"` } : null
}

/** Build the JQL for a combined multi-project, type-filtered search. The
 * clause order is project → type → filter → updated, AND-ed together, with
 * a stable secondary sort (`key ASC`) so page boundaries don't drift when
 * issues share an `updated` timestamp. Order defaults to `updated DESC`
 * (the browser contract); the sync passes `updatedAsc` for its forward
 * cursor and `none` for the count query. */
export function buildJql(opts: BuildJqlOptions): string {
  const clauses: string[] = []
  if (opts.projectKeys.length > 0) {
    clauses.push(`project in (${opts.projectKeys.map((k) => `"${k}"`).join(',')})`)
  }
  if (opts.issueTypeIds && opts.issueTypeIds.length > 0) {
    clauses.push(`issuetype in (${opts.issueTypeIds.map((t) => `"${t}"`).join(',')})`)
  }
  const filter = opts.filterJql?.trim()
  if (filter) {
    // Save already refuses this; a filter stored before that check must
    // still never reach Jira. The message is fixed text, never the filter.
    if (!hasBalancedJqlParens(filter)) throw new Error(UNBALANCED_FILTER_MESSAGE)
    clauses.push(`(${filter})`)
  }
  if (opts.state === 'open') clauses.push('statusCategory != Done')
  else if (opts.state === 'closed') clauses.push('statusCategory = Done')
  if (opts.textJql) clauses.push(opts.textJql)
  const since = opts.updatedSince ? formatUpdatedSince(opts.updatedSince) : ''
  if (since) clauses.push(`updated >= "${since}"`)
  const where = clauses.length > 0 ? clauses.join(' AND ') + ' ' : ''
  const order = opts.order ?? 'updatedDesc'
  if (order === 'none') return where.trimEnd()
  const dir = order === 'updatedAsc' ? 'ASC' : 'DESC'
  return `${where}ORDER BY updated ${dir}, key ASC`
}

// ── Provider ──────────────────────────────────────────────────────────────

export const jiraInboundProvider: InboundIssueProvider = {
  async validateConnection(conn: ResolvedConnection): Promise<ConnectValidationResult> {
    let c: JiraCredentials
    try {
      c = creds(conn)
    } catch {
      return { ok: false, reason: 'invalid_credentials', message: 'Base URL, email, and API token are all required.' }
    }
    try {
      const res = await jiraFetch(c, '/rest/api/3/myself')
      if (res.ok) return { ok: true }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, reason: 'invalid_credentials', message: 'Jira rejected the email or API token.' }
      }
      return { ok: false, reason: 'network', message: `Jira returned an unexpected status (${res.status}).` }
    } catch {
      return { ok: false, reason: 'unreachable', message: `Couldn't reach ${c.baseUrl}.` }
    }
  },

  async listProjects(conn: ResolvedConnection): Promise<ExternalProject[]> {
    const c = creds(conn)
    const out: ExternalProject[] = []
    let startAt = 0
    let done = false
    // Paginate the offset-based project search until isLast; hard cap so a
    // malformed response can't loop forever.
    for (let guard = 0; guard < 200 && !done; guard++) {
      const res = await jiraFetch(c, `/rest/api/3/project/search?maxResults=50&startAt=${startAt}`)
      if (!res.ok) throw new Error(`[jira] listProjects: ${res.status}`)
      const data = (await res.json()) as { values?: { id: string; key: string; name: string }[]; isLast?: boolean }
      const values = data.values ?? []
      for (const p of values) out.push({ id: p.id, key: p.key, name: p.name })
      if (data.isLast || values.length === 0) done = true
      else startAt += values.length
    }
    // Throw rather than silently truncate if the guard is exhausted —
    // a cut-off list reads as "these are all your projects" when it isn't.
    if (!done) {
      throw new Error('[jira] listProjects exceeded the pagination guard (200 pages) — refusing to return a truncated list')
    }
    return out
  },

  async listProjectIssueTypes(conn: ResolvedConnection, projectKey: string): Promise<ExternalIssueType[]> {
    const c = creds(conn)
    const res = await jiraFetch(c, `/rest/api/3/project/${encodeURIComponent(projectKey)}?expand=issueTypes`)
    if (!res.ok) throw new Error(`[jira] listProjectIssueTypes(${projectKey}): ${res.status}`)
    const data = (await res.json()) as { issueTypes?: { id: string; name: string }[] }
    return (data.issueTypes ?? []).map((t) => ({ id: t.id, name: t.name }))
  },

  async listProjectFields(conn: ResolvedConnection, _projectKey: string): Promise<ExternalField[]> {
    const c = creds(conn)
    // Jira fields are instance-global; the field LIST is not project-
    // scoped (per-project availability is a createmeta concern). The
    // operator picks content fields from this global list, so `projectKey`
    // is unused today — kept in the signature for provider-neutrality.
    const res = await jiraFetch(c, `/rest/api/3/field`)
    if (!res.ok) throw new Error(`[jira] listProjectFields: ${res.status}`)
    const data = (await res.json()) as { id: string; name: string }[]
    return (data ?? []).map((f) => ({ id: f.id, name: f.name }))
  },

  async listIssues(conn: ResolvedConnection, opts: ListIssuesOptions): Promise<IssuePage> {
    const c = creds(conn)
    const search = opts.text?.trim() ? jiraTextSearch(opts.text, opts.projectKeys) : undefined
    if (search === null) return { issues: [] }
    const run = (textJql: string | undefined, cursor: string | undefined) => {
      const body: Record<string, unknown> = {
        jql: buildJql({
          projectKeys: opts.projectKeys,
          issueTypeIds: opts.issueTypeIds,
          updatedSince: opts.updatedSince,
          filterJql: opts.rawFilter,
          order: opts.order,
          textJql,
          state: opts.state,
        }),
        maxResults: opts.limit,
        fields: SEARCH_FIELDS,
      }
      if (cursor) body.nextPageToken = cursor
      return jiraFetch(c, `/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    }
    if (search && 'keys' in search) {
      // A key or number from the search box: one query per key, one page.
      // Jira refuses a whole query that names a key it doesn't have, so
      // each key is read first, and a 404 there is the only answer taken to
      // mean "no such issue". The scoped query then runs only for keys that
      // exist, and any error from it is a real one: a bad saved filter or a
      // project the connection can no longer read fails as it would anywhere.
      const issues: ExternalIssue[] = []
      for (const key of search.keys) {
        const exists = await jiraFetch(c, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary`)
        if (exists.status === 404) continue
        if (!exists.ok) throw new Error(`[jira] listIssues: ${exists.status}`)
        const res = await run(`key = "${key}"`, undefined)
        if (!res.ok) throw new Error(`[jira] listIssues: ${res.status}`)
        const data = (await res.json()) as { issues?: JiraIssue[] }
        issues.push(...(data.issues ?? []).map((i) => normalizeIssue(conn.connectionId, i, c.baseUrl)))
      }
      return { issues }
    }
    const res = await run(search?.summaryJql, opts.cursor)
    if (!res.ok) throw new Error(`[jira] listIssues: ${res.status}`)
    const data = (await res.json()) as { issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean }
    return {
      issues: (data.issues ?? []).map((i) => normalizeIssue(conn.connectionId, i, c.baseUrl)),
      // Only surface a cursor when there's more — a missing token or an
      // explicit isLast both mean "no more pages".
      nextCursor: data.isLast ? undefined : data.nextPageToken,
    }
  },

  async getIssue(conn: ResolvedConnection, ref: IssueRef): Promise<ExternalIssue> {
    // A Jira key is the read handle too: Jira redirects a moved issue's
    // old key, so there is nothing else to keep.
    const displayKey = ref.displayKey
    const c = creds(conn)
    // `attachment` added alongside `*navigable` so the
    // single-issue read carries the attachment metadata; the browse/search
    // path (SEARCH_FIELDS) deliberately does not fetch attachments.
    const res = await jiraFetch(
      c,
      `/rest/api/3/issue/${encodeURIComponent(displayKey)}?fields=*navigable,attachment`,
    )
    if (!res.ok) throw new Error(`[jira] getIssue(${displayKey}): ${res.status}`)
    const data = (await res.json()) as JiraIssue
    const issue = normalizeIssue(conn.connectionId, data, c.baseUrl)
    const attachments = buildAttachments(c, data.fields?.attachment)
    return attachments.length > 0 ? { ...issue, attachments } : issue
  },

  async validateScopeFilter(
    conn: ResolvedConnection,
    opts: { projectKeys: string[]; issueTypeIds: string[]; rawFilter: string },
  ): Promise<ScopeFilterValidation> {
    const c = creds(conn)
    // Compose the FULL scope (project + type + filter) so the count reflects
    // exactly what will sync, and so a filter that contradicts the binding
    // scope (a disjoint project / an unmapped type) surfaces as 0 — the route
    // warns on 0 rather than blocking. `order: 'none'` — a count needs no sort.
    const jql = buildJql({
      projectKeys: opts.projectKeys,
      issueTypeIds: opts.issueTypeIds,
      filterJql: opts.rawFilter,
      order: 'none',
    })
    // The enhanced-search era's dedicated count endpoint: parse + permission
    // check + an approximate match count in one call (the token-cursor
    // `/search/jql` deliberately returns no total).
    const res = await jiraFetch(c, `/rest/api/3/search/approximate-count`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jql }),
    })
    if (res.ok) {
      const data = (await res.json()) as { count?: number }
      return { ok: true, count: typeof data.count === 'number' ? data.count : 0 }
    }
    if (res.status === 400) {
      return { ok: false, reason: 'invalid', message: await extractJiraError(res, "That filter isn't valid.") }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'forbidden', message: "This connection isn't allowed to run that filter." }
    }
    throw new Error(`[jira] validateScopeFilter: ${res.status}`)
  },

  async listVersions(conn: ResolvedConnection, projectKey: string): Promise<ExternalVersion[]> {
    const c = creds(conn)
    // Project versions are a plain (non-paginated) array on Jira Cloud.
    const res = await jiraFetch(c, `/rest/api/3/project/${encodeURIComponent(projectKey)}/versions`)
    if (!res.ok) throw new Error(`[jira] listVersions(${projectKey}): ${res.status}`)
    const data = (await res.json()) as Array<{ id?: string; name?: string; released?: boolean; archived?: boolean }>
    return (data ?? [])
      .filter((v) => typeof v.name === 'string' && v.name.length > 0)
      .map((v) => ({ id: v.id ?? '', name: v.name as string, released: v.released, archived: v.archived }))
  },

  async listPriorities(conn: ResolvedConnection): Promise<ExternalPriority[]> {
    const c = creds(conn)
    // The enhanced (paginated) priority search — the bare `/priority` is
    // deprecated. Guarded pagination like listProjects.
    const out: ExternalPriority[] = []
    let startAt = 0
    let done = false
    for (let guard = 0; guard < 50 && !done; guard++) {
      const res = await jiraFetch(c, `/rest/api/3/priority/search?maxResults=100&startAt=${startAt}`)
      if (!res.ok) throw new Error(`[jira] listPriorities: ${res.status}`)
      const data = (await res.json()) as { values?: Array<{ id?: string; name?: string }>; isLast?: boolean }
      const values = data.values ?? []
      for (const p of values) if (typeof p.name === 'string' && p.name) out.push({ id: p.id ?? '', name: p.name })
      if (data.isLast || values.length === 0) done = true
      else startAt += values.length
    }
    if (!done) throw new Error('[jira] listPriorities exceeded the pagination guard (50 pages)')
    return out
  },

  async suggestLabels(conn: ResolvedConnection, query: string): Promise<string[]> {
    const c = creds(conn)
    // JQL field-value autocomplete — server-side prefix match, the same
    // surface Jira's own label picker uses.
    const res = await jiraFetch(
      c,
      `/rest/api/3/jql/autocompletedata/suggestions?fieldName=labels&fieldValue=${encodeURIComponent(query)}`,
    )
    if (!res.ok) throw new Error(`[jira] suggestLabels: ${res.status}`)
    const data = (await res.json()) as { results?: Array<{ value?: string }> }
    return (data.results ?? [])
      .map((r) => r.value)
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
  },

  async searchUsers(conn: ResolvedConnection, query: string): Promise<ExternalUser[]> {
    const c = creds(conn)
    // GDPR-era user search — `query` (name/email), never `username`.
    const res = await jiraFetch(c, `/rest/api/3/user/search?query=${encodeURIComponent(query)}`)
    if (!res.ok) throw new Error(`[jira] searchUsers: ${res.status}`)
    const data = (await res.json()) as Array<{ accountId?: string; displayName?: string }>
    return (data ?? [])
      .filter((u) => typeof u.accountId === 'string' && u.accountId.length > 0)
      .map((u) => ({ accountId: u.accountId as string, displayName: u.displayName ?? (u.accountId as string) }))
  },

  checkScopeFilter: checkJqlScopeFilter,

  classifyError: classifyJiraError,
}

/** Jira's self-description — read by the UI/routes so neither branches on
 * provider name. */
export const jiraDescriptor: ProviderDescriptor = {
  provider: 'jira',
  displayName: 'Jira',
  logoKey: 'jira',
  projectNoun: 'project',
  issueTypeNoun: 'issue type',
  filterLanguage: 'jql',
  capabilities: { inboundIssues: true },
  classificationScheme: 'issueType',
  credentialSchema: [
    { key: 'baseUrl', label: 'Base URL' },
    { key: 'email', label: 'Email' },
    { key: 'token', label: 'API token', secret: true },
  ],
  pagination: 'cursor',
}
