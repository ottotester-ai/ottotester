/**
 * Inbound issue-tracker contract.
 *
 * The provider-neutral surface for *reading* an external tracker —
 * discovery + issue read — kept **separate** from the outbound
 * `IssueTrackingProvider` in `./types.ts` (create/find/close an issue on
 * failure). Inbound and outbound are independent capabilities: a
 * provider may support one, both, or neither, so they are modeled as
 * separate interfaces behind a capability flag rather than one interface
 * full of throwing stubs.
 *
 * The four contract decisions locked in the epic — and validated on
 * paper against Azure DevOps as provider #2 — are encoded here:
 *   1. **Identity** is `(provider, connectionId, externalId)`;
 *      `displayKey` is display-only. A raw key like `PROJ-123` is
 *      Jira-shaped — ADO work-item IDs are bare integers — so downstream
 *      keys on the external identity, never the display key.
 *   2. **Change signal** is an opaque `revisionToken` the adapter
 *      supplies (Jira: `updated`; ADO: `rev`; others: ETag/hash);
 *      `updatedAt` is display-only and the ingest never interprets the
 *      token.
 *   3. **Classification** is a provider capability (`classificationScheme`)
 *      — the persisted binding config stays provider-specific; the
 *      adapter translates the provider taxonomy into the app's neutral
 *      Requirement/Defect at the seam (that translation is binding-
 *      relative, so it is NOT part of `ExternalIssue`).
 *   4. **Description** is normalized to plain text at the adapter (Jira
 *      ADF, ADO HTML, GitHub Markdown → plain).
 */

/** A project/repo/team the tracker groups issues by. What a "project"
 * *is* varies by provider; discovery returns whatever the provider
 * calls one. */
export interface ExternalProject {
  /** Stable project id (used for identity/keys). */
  id: string
  /** Human/display key, e.g. Jira `PROJ`. */
  key: string
  name: string
}

/** A classifier the provider distinguishes issues by — a Jira/ADO issue
 * *type*, or (for label-based providers) a label. Discovery returns the
 * available classifiers so the binding UI maps them the same way
 * regardless of provider. */
export interface ExternalIssueType {
  /** Stable id (Jira issue-type IDs are global across the instance). */
  id: string
  name: string
  /** The label's color as six hex digits, for a tracker whose labels have
   * one (GitHub). Shown as a dot beside the label's name. */
  color?: string
}

/** A label on an issue. `id` is the tracker's stable id for it, so a rename
 * in the tracker doesn't break a mapping; a tracker whose labels have no id
 * of their own (Jira) uses the name as the id. */
export interface ExternalLabel {
  id: string
  name: string
}

/** A content field of an issue the operator can choose to feed the
 * Proposer (Jira: Summary / Description / a custom Acceptance-Criteria
 * field; GitHub: title/body/labels). */
export interface ExternalField {
  id: string
  name: string
}

/** A release/version defined in a project (the fix-version
 * filter's value list). `released` / `archived` let the picker annotate or
 * group; the filter stores the version NAME (what JQL `fixVersion` matches). */
export interface ExternalVersion {
  id: string
  name: string
  released?: boolean
  archived?: boolean
}

/** An issue priority (the priority filter's value list). The
 * filter stores the priority NAME (what JQL `priority` matches). */
export interface ExternalPriority {
  id: string
  name: string
}

/** A user for the assignee/reporter filter's people picker. The
 * filter stores the opaque `accountId` (JQL matches on it); `displayName` is
 * cached for the UI so a saved filter reads "Jane Doe", not a bare id. */
export interface ExternalUser {
  accountId: string
  displayName: string
}

/**
 * A normalized issue attachment. Provider-neutral:
 * the adapter exposes the metadata plus a lazy byte loader, and never a
 * provider-specific download URL — so nothing above the adapter is
 * Jira-specific. `loadBytes` fetches the binary on demand (authenticated
 * inside the adapter); callers only download the attachments they decide
 * to use, so metadata-only consumers pay nothing.
 */
export interface ExternalAttachment {
  /** Original filename, e.g. `repro.png` / `spec.pdf`. */
  filename: string
  /** MIME type reported by the provider, e.g. `image/png`. */
  mimeType: string
  /** Byte size from the issue metadata, when the provider reports it —
   * used by the ingest's byte-cap pre-check. */
  sizeBytes?: number
  /** Download the attachment bytes. Authenticated inside the adapter;
   * throws on a non-OK response. */
  loadBytes(): Promise<Uint8Array>
}

/**
 * A normalized issue. Identity, revision, and display are separate
 * concerns (decision #1/#2 above). `type` is the raw provider
 * discriminator (issue type / label), NOT the neutral Requirement/Defect
 * classification — that is resolved binding-relatively at ingest.
 */
export interface ExternalIssue {
  provider: string
  connectionId: string
  /** Stable per-provider identity (never the display key). */
  externalId: string
  /** Display-only, e.g. `PROJ-101`. Do not use for identity/dedup. */
  displayKey: string
  projectId: string
  projectKey: string
  projectName: string
  /** Raw provider discriminator (issue type) — `{ id, name }`. A tracker
   * that sorts by label may leave it empty. */
  type: ExternalIssueType
  /** The issue's labels, by stable id with the name for display. A label
   * tracker sorts by these; a type tracker carries them without using them.
   * Empty when the issue has none. */
  labels: ExternalLabel[]
  status: string
  summary: string
  /** Normalized to plain text at the adapter (decision #4). */
  description: string
  /** Normalized `fieldId → plain text` map, so the ingest can assemble
   * the binding's selected content fields (Slice 1b / Slice 2). */
  fields: Record<string, string>
  /** Opaque, adapter-supplied change signal (decision #2). */
  revisionToken: string
  /** Display-only timestamp (ISO 8601). Not the change signal. */
  updatedAt: string
  /** The issue's own page on the tracker, for a person to open. Always an
   * http or https address. Absent when the tracker gave none. */
  url?: string
  /** Issue attachments. Populated by `getIssue` (a
   * single-issue read); omitted by `listIssues` (the browse/search path
   * doesn't fetch them). Absent when the issue has none. */
  attachments?: ExternalAttachment[]
  /** True for an issue closed as not to be built (GitHub: "not planned" or
   * "duplicate"). It is imported and shown, but coverage leaves it out. */
  notPlanned?: boolean
  /** A handle that finds the issue again after a rename, when the display
   * key would not (GitHub: `repositoryId/number`). The import reads by it
   * when it has one. Absent for a tracker whose display key never changes. */
  readHandle?: string
}

/** How the import names the issue it wants to read: always the display key,
 * and the read handle when the tracker gave one. */
export interface IssueRef {
  displayKey: string
  readHandle?: string
}

/** A page of issues + an opaque cursor for the next page. The cursor
 * spans the combined multi-project result set (stable sort); callers
 * treat it as opaque and never construct it. */
export interface IssuePage {
  issues: ExternalIssue[]
  nextCursor?: string
  /** An issue updated at or after this time may have been passed over
   * while this listing ran. The next listing must start no later than it.
   * Carried on every later page of the same listing. */
  recheckFrom?: string
}

/** How a provider distinguishes a requirement from a defect. The
 * persisted binding config shape is discriminated on this (Slice 1b);
 * only the scheme is provider-neutral. */
export type ClassificationScheme = 'issueType' | 'label'

/** A resolved connection handed to an adapter: the id + provider + the
 * decrypted, provider-specific credential blob (Jira:
 * `{ baseUrl, email, token }`). The adapter narrows `credentials` to its
 * own shape; the domain never sees the shape. */
export interface ResolvedConnection {
  connectionId: string
  provider: string
  credentials: Record<string, string>
  /** How these credentials were obtained, for a tracker that offers more
   * than one way to sign in: `'app'` is a short-lived token from the app
   * install, `'token'` is a token someone typed in. The two can see
   * different things (an install's repositories, or a person's), so the
   * adapter asks the matching endpoints. Absent for a tracker with only one
   * way to sign in. */
  signIn?: SignInMethod
}

/** The ways a tracker can sign in when it offers a choice: through the
 * workspace's app install, or with a token typed into the connect form. */
export type SignInMethod = 'app' | 'token'

/** Stage-1 connection validation result — proves the credentials
 * authenticate and the instance is reachable. It does NOT check any
 * project (there are none bound at connect time); project + issue-type
 * access is stage-2 binding validation (Slice 1b). */
export type ConnectValidationResult =
  /** `account`: who the credentials sign in as, when the tracker can tell.
   * Worked out by the tracker, never taken from the connect form, so a
   * caller can't save a made-up name. */
  | { ok: true; account?: string }
  | {
      ok: false
      /** Discriminated so the UI shows a specific message, never a bare
       * "connection failed". A tracker that signs in through an app install
       * adds two: the install is gone (`not_installed`), or it can't read
       * issues yet (`missing_permission`), so the card can point at the fix. */
      reason: 'invalid_credentials' | 'unreachable' | 'network' | 'not_installed' | 'missing_permission'
      message: string
    }

/** The filter fields whose saved values can be checked: labels, and
 * versions (GitHub: milestones). */
export type FilterValueField = 'labels' | 'versions'

/** One saved filter value's check result. */
export type FilterValueStatus = 'found' | 'missing' | 'unknown'

/** Options for a combined multi-project issue read. */
export interface ListIssuesOptions {
  projectKeys: string[]
  /** Restrict to these classifier ids (issue-type / label ids). */
  issueTypeIds?: string[]
  /** Opaque cursor from a prior page; omit for the first page. */
  cursor?: string
  limit: number
  /** Only issues changed at/after this instant (ISO-8601). The provider
   * narrows its query as an efficiency filter; exact-boundary correctness
   * is the caller's job (the continuous sync diffs revision tokens, so an
   * over-broad narrowing is absorbed as no-ops). Omit for a full listing.
   * Added for the continuous-sync cursor. */
  updatedSince?: string
  /** Sort direction over the change timestamp. `updatedDesc` (default)
   * for the human browser (newest first); `updatedAsc` for the sync's
   * forward, resumable cursor walk. */
  order?: 'updatedAsc' | 'updatedDesc'
  /** Provider-specific raw scope fragment AND-ed into the query — the
   * binding's saved scope filter. Jira interprets it as a JQL
   * clause; another provider would interpret its own dialect. Never
   * carries ordering (the provider owns ORDER BY). Kept provider-generic
   * here so the neutral interface doesn't bake in "JQL". */
  rawFilter?: string
  /** What a person typed in the issue list's search box. An issue number
   * or key matches that one issue; other words match the title. Plain
   * text, never query syntax: each provider turns it into terms of its own
   * that can only narrow the listing, on top of the projects, types and
   * `rawFilter` above. */
  text?: string
  /** Only open or only closed issues, from the issue list's Status filter.
   * Each provider maps it to its own idea of open (Jira: any status outside
   * the Done category). Omit for both. Like `text`, it can only narrow. */
  state?: 'open' | 'closed'
}

/** Result of validating a binding's saved scope filter. `count`
 * is the provider's current (approximate) match count for the composed
 * project + type + filter scope — surfaced so the operator sees "matches
 * N" and a 0-match filter can be warned (not blocked) up front. */
export type ScopeFilterValidation =
  | { ok: true; count: number }
  | {
      ok: false
      /** `invalid` = the filter didn't parse; `forbidden` = the credential
       * can't run it; `busy` = the tracker's limit on checks is used up for
       * now, so nothing is known either way. Discriminated so the route
       * shows a specific message. */
      reason: 'invalid' | 'forbidden' | 'busy'
      message: string
    }

/**
 * The inbound read + discovery capability. A provider that implements it
 * declares `capabilities.inboundIssues: true` in its descriptor; a
 * provider without it (today's GitHub *outbound*-only provider) simply
 * does not, and no throwing stubs are needed.
 */
export interface InboundIssueProvider {
  /** Stage-1 validation: base URL reachable + credentials authenticate.
   * No project checks. */
  validateConnection(conn: ResolvedConnection): Promise<ConnectValidationResult>
  /** Projects accessible to the connection. */
  listProjects(conn: ResolvedConnection): Promise<ExternalProject[]>
  /** The classifiers (issue types / labels) available in a project. */
  listProjectIssueTypes(conn: ResolvedConnection, projectKey: string): Promise<ExternalIssueType[]>
  /** The content fields available in a project (for the content-field
   * mapping in Slice 1b). */
  listProjectFields(conn: ResolvedConnection, projectKey: string): Promise<ExternalField[]>
  /** A cursor-paginated page of issues across the given projects. */
  listIssues(conn: ResolvedConnection, opts: ListIssuesOptions): Promise<IssuePage>
  /** A single issue (used by the ingest in Slice 2), by its read handle when
   * it has one, else its display key. Callers enforce the app's
   * bound-project authorization boundary. */
  getIssue(conn: ResolvedConnection, ref: IssueRef): Promise<ExternalIssue>
  /** Validate a saved scope filter (the binding's `rawFilter`) against the
   * composed project + type scope: confirm it parses and the credential
   * can run it, and return the current match count. Optional — a
   * provider without a cheap validate/count surface simply omits it and
   * the route skips filter validation for it. `issueTypeIds` holds the
   * mapped classifiers: issue type ids for a type tracker, label ids for a
   * label tracker. */
  validateScopeFilter?(
    conn: ResolvedConnection,
    opts: { projectKeys: string[]; issueTypeIds: string[]; rawFilter: string },
  ): Promise<ScopeFilterValidation>
  /** Releases/versions defined in a project (the fix-version
   * filter's value list). Optional — a provider without versions omits it. */
  listVersions?(conn: ResolvedConnection, projectKey: string): Promise<ExternalVersion[]>
  /** The instance's issue priorities (the priority filter's
   * value list). Optional. */
  listPriorities?(conn: ResolvedConnection): Promise<ExternalPriority[]>
  /** Label suggestions matching a query — the labels filter's type-ahead.
   * Returns the matching label strings. Optional.
   * `projectKeys` are the selected projects: a tracker whose labels belong
   * to a project (GitHub) searches those only; one whose labels are
   * instance-wide (Jira) ignores them. */
  suggestLabels?(conn: ResolvedConnection, query: string, projectKeys?: string[]): Promise<string[]>
  /** Users matching a query — the assignee/reporter filter's people search.
   * Returns accountId + displayName. Optional. `projectKeys`
   * as for `suggestLabels` (GitHub: people who can be assigned there). */
  searchUsers?(conn: ResolvedConnection, query: string, projectKeys?: string[]): Promise<ExternalUser[]>
  /** Whether each saved filter value still exists in the selected projects,
   * for the builder's "not found" / "couldn't check" marks. A name is
   * `found` when any project has it, `missing` only when every project was
   * read and none has it, and `unknown` when a read failed. Optional. */
  checkFilterValues?(
    conn: ResolvedConnection,
    field: FilterValueField,
    names: string[],
    projectKeys: string[],
  ): Promise<Record<string, FilterValueStatus>>
  /** Local checks on a scope filter's text in this tracker's filter
   * language, run before the tracker is asked. Returns a plain refusal, or
   * null when the text is fine. Optional: a tracker without one accepts any
   * text and leaves the checking to the tracker itself. */
  checkScopeFilter?(text: string): string | null
  /** Decide what a failed call means, from the error this adapter threw.
   * Only the adapter knows its own error shapes, so the shared import never
   * parses them. Optional: without one, every failure is treated as worth
   * retrying and reported as `other`. */
  classifyError?(err: unknown): ClassifiedTrackerError
  /** The current key of each issue given, for keys that change without the
   * issue changing (a renamed project), which a listing by update time never
   * returns. `projectKeys` are the bound projects. Returns only the issues
   * whose key changed. Optional: a tracker whose keys never change this way
   * has none. */
  currentDisplayKeys?(
    conn: ResolvedConnection,
    issues: Array<IssueRef & { externalId: string }>,
    projectKeys: string[],
  ): Promise<Array<{ externalId: string; displayKey: string }>>
}

/** What a failed tracker call means, as decided by its adapter.
 *   - `not_found`: the thing asked for is gone (an issue was deleted).
 *   - `sign_in_rejected`: the tracker refused the stored sign-in.
 *   - `not_installed`: the app install the tracker signs in through is gone.
 *   - `project_not_visible`: the sign-in can no longer see a bound project.
 *   - `unreachable`: the tracker didn't answer, or answered with a server error.
 *   - `rate_limited`: the tracker asked to be called again later; `retryAt`
 *     says when.
 *   - `bad_filter`: the saved scope filter can't be used as written.
 *   - `other`: anything else.
 * `permanent` says whether retrying the same call can help. `reason` is a
 * short plain description for logs and the import status; it is never shown
 * on the sync-failure line, which uses fixed text picked by `kind`.
 * `subject` is the one name such a line may show (an account or a project),
 * chosen by the adapter, never copied from error text. */
export interface ClassifiedTrackerError {
  kind:
    | 'not_found' | 'sign_in_rejected' | 'not_installed' | 'project_not_visible' | 'unreachable' | 'rate_limited'
    | 'bad_filter' | 'too_many_at_once' | 'other'
  permanent: boolean
  reason: string
  subject?: string
  /** For `rate_limited`: when the tracker said calls may resume. */
  retryAt?: Date
}

/**
 * Thrown when a tracker's sign-in source has nothing to sign in with: the
 * app install it uses was removed, or never made. Raised before any tracker
 * call, by the source itself, so every tracker reads it the same way.
 */
export class SignInUnavailableError extends Error {
  constructor(
    readonly reason: 'not_installed',
    /** The account the install was on, when known, for the card. */
    readonly subject?: string,
  ) {
    super('the sign-in this tracker uses is not available')
    this.name = 'SignInUnavailableError'
  }
}

/**
 * A "next page" value that doesn't belong to this listing: unreadable, or
 * made for a different set of projects. Refused rather than followed, so a
 * page value can never widen what a caller asked for. Plain text, safe to
 * show.
 */
export class InvalidCursorError extends Error {
  constructor() {
    super('That page of issues is out of date. Start again from the first page.')
    this.name = 'InvalidCursorError'
  }
}

/** The scope-filter language a tracker reads, e.g. `'jql'`. The frontend
 * picks its visual builder's field list and translator by this value, and
 * shows a plain text box for a language it has no translator for. A string,
 * not a fixed list, so a new tracker brings its language without an edit
 * here. */
export type FilterLanguage = string

/** The refusal for a scope filter whose parentheses don't pair up, in every
 * filter language. */
export const UNBALANCED_FILTER_MESSAGE = "The filter's parentheses don't match."

/** A field the connect UI renders for a provider's credential. `secret`
 * fields are write-only + masked. */
export interface CredentialFieldDescriptor {
  key: string
  label: string
  secret?: boolean
}

/**
 * A provider's self-description — read by the UI and routes so neither
 * branches on provider name. Carries no business logic (it does not
 * parse issue types or classify anything).
 */
export interface ProviderDescriptor {
  provider: string
  /** The tracker's name as people say it, e.g. "Jira". Shown on every
   * screen that names the tracker. */
  displayName: string
  /** What a workspace's connection to this tracker is called on screen,
   * when that differs from the tracker's name. GitHub is more than its
   * issues, so its connection is "GitHub Issues" while messages still say
   * "GitHub". Absent: the connection is called by `displayName`. */
  connectionName?: string
  /** Which logo the frontend draws. An unknown key gets a plain mark, so a
   * new tracker never needs a frontend change to appear. */
  logoKey: string
  /** What the tracker calls a group of issues, singular and lowercase
   * (Jira: "project"). Screens say "Projects" from this. */
  projectNoun: string
  /** What the tracker calls a kind of issue, singular and lowercase (Jira:
   * "issue type"). */
  issueTypeNoun: string
  /** The language the scope filter is written in. Absent when the tracker
   * has no filter language the builder knows; the screen then shows a plain
   * text box. */
  filterLanguage?: FilterLanguage
  /** How far behind recent edits the tracker's listing can be, in seconds.
   * Sync starts each listing at least this far before the last one began,
   * so an edit the tracker hadn't shown yet is read then. */
  cursorLagSeconds?: number
  /** Where the sign-in comes from when it isn't typed in, e.g.
   * `'workspace-github-app'`: a short-lived token from the workspace's app
   * install, looked up on every use and never stored. Absent for a tracker
   * that signs in only with the fields in `credentialSchema`. A tracker with
   * both offers a choice: the app install (the default, and the one the
   * screen recommends), or the typed-in fields. Each connection saves which
   * one it uses. */
  credentialSource?: string
  /** The listing's bookmark stays good between sweeps, so sync saves it
   * after every page and the next sweep carries on from it. Needed when a
   * page can come back empty (GitHub drops pull requests): without it a
   * sweep that ends on empty pages starts over and may never get past them.
   * Absent for a tracker whose bookmark expires (Jira); its sync restarts
   * from the saved time, as before. */
  durableCursor?: boolean
  /** Content fields whose ids start with this are strict: an issue missing
   * one gives no text for it, and when every mapped field is strict and
   * empty, the import writes no suggestions rather than falling back to the
   * whole description. GitHub's body sections use `section:`. */
  strictFieldPrefix?: string
  capabilities: {
    /** Whether the provider implements `InboundIssueProvider`. */
    inboundIssues: boolean
  }
  /** How this provider distinguishes requirements from defects. */
  classificationScheme: ClassificationScheme
  /** The credential fields the connect form renders (Jira: base URL,
   * email, API token). Provider-specific — no Jira shape is forced on
   * other providers. A tracker that signs in only through an app install
   * lists none, and then no secret is stored or decrypted. One that also
   * names a `credentialSource` uses these fields only for a connection that
   * chose to type them in. */
  credentialSchema: CredentialFieldDescriptor[]
  /** Pagination style (only cursor today; here so the UI/routes can
   * adapt without provider-name branching). */
  pagination: 'cursor'
}
