/**
 * Issue-tracker app-binding orchestration.
 *
 * Sub-module of `application/issueTracking`: the connection lifecycle lives
 * in `./index.ts`; this file owns the app-binding concerns Slice 1b adds —
 * stage-2 binding validation (project access + union type check +
 * disjoint), the union issue-type list the mapping UI reads, and the
 * project-scoped read-only issue browse. Kept as a sibling file within the
 * existing module (not a new application module) per the module-home rule.
 */
import { resolveConnection, resolveWorkspaceConnection, listProjects, listProjectIssueTypes, listVersions } from './index.js'
import { getInboundProvider, getProviderDescriptor } from '@server/infrastructure/issueTracking/index.js'
import * as issueTrackersRepo from '@server/domain/issueTrackers/index.js'
import type { IAppIssueSourceBinding } from '@server/domain/applications/applicationRepository.js'
import type {
  ExternalIssue,
  ExternalIssueType,
  ExternalVersion,
  IssuePage,
  ListIssuesOptions,
} from '@server/infrastructure/issueTracking/index.js'
import type { IssueRef } from '@server/infrastructure/issueTracking/inbound.js'
import { trackerBusyMessage } from '@ottotester/shared-types'

/** How a binding sorts one issue.
 *   - `requirement` / `defect`: imported under that heading.
 *   - `conflict`: a label tracker's issue with both a requirement label and
 *     a defect label. Not imported; the import screen says why. Picking one
 *     silently would hide a mislabeled issue, and importing it twice would
 *     count it twice in coverage.
 *   - `none`: nothing mapped applies. Not imported. */
export type IssueSorting = 'requirement' | 'defect' | 'conflict' | 'none'

/** The plain reason a `conflict` issue was left out. */
export const BOTH_LABELS_REASON = 'has both a requirement label and a defect label'
/** The plain reason a label tracker's issue with neither label was left out. */
export const NO_LABEL_REASON = 'has no requirement or defect label'

/** The parts of a binding the sorting rule reads. */
export type SortingBinding = Pick<
  IAppIssueSourceBinding,
  'classificationScheme' | 'requirementIssueTypeIds' | 'defectIssueTypeIds' | 'requirementLabelIds' | 'defectLabelIds'
>

/**
 * The one rule for sorting an issue into requirement or defect. The import,
 * sync, the issue browser, live coverage and the recount of a saved run all
 * call it, so they can't disagree.
 *
 * A type tracker (Jira) sorts by the issue's type id; the two type lists are
 * disjoint, so there is never a conflict. A label tracker sorts by label id:
 * a requirement label and no defect label is a requirement, the reverse is a
 * defect, both is a conflict, and neither is none. Labels are matched by id,
 * so a rename in the tracker changes nothing.
 */
export function classifyIssue(
  issue: { typeId: string; labelIds: readonly string[] },
  binding: SortingBinding,
): IssueSorting {
  if (binding.classificationScheme === 'label') {
    const req = new Set(binding.requirementLabelIds ?? [])
    const def = new Set(binding.defectLabelIds ?? [])
    const isReq = issue.labelIds.some((id) => req.has(id))
    const isDef = issue.labelIds.some((id) => def.has(id))
    if (isReq && isDef) return 'conflict'
    if (isReq) return 'requirement'
    if (isDef) return 'defect'
    return 'none'
  }
  if ((binding.requirementIssueTypeIds ?? []).includes(issue.typeId)) return 'requirement'
  if ((binding.defectIssueTypeIds ?? []).includes(issue.typeId)) return 'defect'
  return 'none'
}

/** `classifyIssue` for an issue as the tracker returned it. */
export function classifyExternalIssue(issue: ExternalIssue, binding: SortingBinding): IssueSorting {
  return classifyIssue({ typeId: issue.type?.id ?? '', labelIds: (issue.labels ?? []).map((l) => l.id) }, binding)
}

/** The classifier ids a binding maps (types or labels, by scheme): both
 * sides, or only the requirement or defect side when `side` is given. */
export function mappedClassifierIds(binding: SortingBinding, side?: 'requirement' | 'defect'): string[] {
  const byLabel = binding.classificationScheme === 'label'
  const req = (byLabel ? binding.requirementLabelIds : binding.requirementIssueTypeIds) ?? []
  const def = (byLabel ? binding.defectLabelIds : binding.defectIssueTypeIds) ?? []
  if (side === 'requirement') return [...req]
  if (side === 'defect') return [...def]
  return [...req, ...def]
}

/** Stage-2 binding-validation outcome. Typed so the route/UI shows a
 * specific reason, never a bare "invalid binding". */
export type BindingValidationResult =
  /** For a label binding, `missingLabelIds` lists mapped labels no selected
   * project has. Not a refusal: the save lands and the card warns. */
  | {
      ok: true
      missingLabelIds?: string[]
      labelNames?: Record<string, string>
      /** Readable names for selected projects whose key is a bare id (a
       * GitHub repository's numeric id), so the card can show
       * `owner/repo`. A project with a readable key of its own (Jira's
       * `SHOP`) is left out: its key is what the card shows. */
      projectNames?: Record<string, string>
    }
  | {
      ok: false
      reason: 'overlap' | 'connection_missing' | 'project_inaccessible' | 'type_unavailable' | 'no_labels' | 'wrong_scheme'
      message: string
    }

/** The deduped union of issue types across the given projects (union
 * semantics: a type present in ANY selected project counts). Returns
 * `null` when the connection is missing. */
export async function listUnionIssueTypes(
  connectionId: string,
  workspaceId: string,
  projectKeys: string[],
): Promise<ExternalIssueType[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const byId = new Map<string, ExternalIssueType>()
  for (const key of projectKeys) {
    const types = await listProjectIssueTypes(connectionId, workspaceId, key)
    if (!types) continue
    for (const t of types) if (!byId.has(t.id)) byId.set(t.id, t)
  }
  return [...byId.values()]
}

/** The deduped union of fix versions across the selected projects (the
 * fix-version filter's value list). Deduped by NAME, not id: the
 * filter stores the version name (JQL `fixVersion` matches by name across
 * projects), so the same name in two projects is one pickable value. When
 * names collide, prefer a non-archived instance. Returns `null` when the
 * connection is missing. */
export async function listUnionVersions(
  connectionId: string,
  workspaceId: string,
  projectKeys: string[],
): Promise<ExternalVersion[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const byName = new Map<string, ExternalVersion>()
  for (const key of projectKeys) {
    const versions = await listVersions(connectionId, workspaceId, key)
    if (!versions) continue
    for (const v of versions) {
      const existing = byName.get(v.name)
      if (!existing || (existing.archived && !v.archived)) byName.set(v.name, v)
    }
  }
  return [...byName.values()]
}

/** How long a connection's visible projects are trusted for the filter
 * builder's lookups, which run on every pause in typing. */
const VISIBLE_PROJECTS_MS = 60_000
const visibleProjectsCache = new Map<string, { at: number; keys: Set<string> }>()

/** Test-only reset. */
export function _resetVisibleProjectsCache(): void {
  visibleProjectsCache.clear()
}

/**
 * The selected projects a lookup may read, checked against what the
 * connection can see. Returns `null` when the connection is missing, or the
 * keys it can't see (empty when all are fine). A request naming a project
 * outside the connection's view is refused by the route, so a lookup can
 * never read a repository the install was not given. The view is kept for a
 * minute; the tracker's own access check still applies to every read.
 */
export async function projectsNotVisible(
  connectionId: string,
  workspaceId: string,
  projectKeys: string[],
): Promise<string[] | null> {
  if (projectKeys.length === 0) return (await resolveConnection(connectionId, workspaceId)) ? [] : null
  const cacheKey = `${workspaceId}:${connectionId}`
  let visible = visibleProjectsCache.get(cacheKey)
  if (!visible || Date.now() - visible.at >= VISIBLE_PROJECTS_MS) {
    const projects = await listProjects(connectionId, workspaceId)
    if (projects === null) return null
    visible = { at: Date.now(), keys: new Set(projects.map((p) => p.key)) }
    visibleProjectsCache.set(cacheKey, visible)
  }
  return projectKeys.filter((k) => !visible!.keys.has(k))
}

/** Can the workspace's GitHub Issues connection see this repository, the
 * one an app's failed tests open issues in? Returns a plain refusal, or
 * null when it can. The repository is GitHub's numeric id, the same key the
 * connection lists repositories under. */
export async function checkFailedTestRepository(workspaceId: string, repositoryId: string): Promise<string | null> {
  const conn = await resolveWorkspaceConnection(workspaceId, 'github')
  if (!conn) return 'Connect GitHub Issues in Workspace Settings before picking a repository.'
  const notVisible = await projectsNotVisible(conn.connectionId, workspaceId, [repositoryId])
  if (notVisible === null) return 'Connect GitHub Issues in Workspace Settings before picking a repository.'
  return notVisible.length > 0 ? "The GitHub Issues connection can't see that repository." : null
}

export interface ValidateBindingInput {
  projectKeys: string[]
  /** Defaults to `issueType`. */
  classificationScheme?: 'issueType' | 'label'
  requirementIssueTypeIds: string[]
  defectIssueTypeIds: string[]
  requirementLabelIds?: string[]
  defectLabelIds?: string[]
}

/**
 * Stage-2 binding validation: the requirement/defect type sets are
 * disjoint, every selected project is accessible to the connection, and
 * every mapped type exists in AT LEAST ONE selected project (union
 * semantics — a project with a narrower type scheme doesn't break the
 * binding). No credentials — the connection is resolved server-side from
 * its id. Cheap checks (disjoint) run before the network ones.
 *
 * A label binding is checked the same way with labels in place of types,
 * except that a mapped label missing from every selected project is
 * reported (`missingLabelIds`) rather than refused: labels come and go in a
 * tracker, and the card warns instead of blocking the save. It must name at
 * least one label, and the binding's scheme must be the tracker's.
 */
export async function validateBinding(
  connectionId: string,
  workspaceId: string,
  input: ValidateBindingInput,
): Promise<BindingValidationResult> {
  const scheme = input.classificationScheme ?? 'issueType'
  const isLabel = scheme === 'label'
  const reqIds = (isLabel ? input.requirementLabelIds : input.requirementIssueTypeIds) ?? []
  const defIds = (isLabel ? input.defectLabelIds : input.defectIssueTypeIds) ?? []

  // Disjoint check: no network, so do it first.
  const reqSet = new Set(reqIds)
  const overlap = defIds.filter((id) => reqSet.has(id))
  if (overlap.length > 0) {
    return {
      ok: false,
      reason: 'overlap',
      message: isLabel
        ? "A label can't mean both a requirement and a defect. Pick it on one side only."
        : `An issue type can't be both a requirement and a defect (overlap: ${overlap.join(', ')}).`,
    }
  }
  if (isLabel && reqIds.length === 0 && defIds.length === 0) {
    return { ok: false, reason: 'no_labels', message: 'Pick at least one label for requirements or defects.' }
  }

  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) {
    return {
      ok: false,
      reason: 'connection_missing',
      message: 'That issue-tracker connection no longer exists.',
    }
  }
  const trackerScheme = getProviderDescriptor(conn.provider)?.classificationScheme
  if (trackerScheme && trackerScheme !== scheme) {
    return {
      ok: false,
      reason: 'wrong_scheme',
      message: trackerScheme === 'label'
        ? 'This tracker sorts issues by label. Pick labels for requirements and defects.'
        : 'This tracker sorts issues by type. Pick issue types for requirements and defects.',
    }
  }

  // Every selected project must be accessible to the connection.
  const projects = await listProjects(connectionId, workspaceId)
  const accessible = new Set((projects ?? []).map((p) => p.key))
  const missingProjects = input.projectKeys.filter((k) => !accessible.has(k))
  const projectNames: Record<string, string> = {}
  for (const p of projects ?? []) {
    if (p.key === p.id && p.name && input.projectKeys.includes(p.key)) projectNames[p.key] = p.name
  }
  const named = Object.keys(projectNames).length > 0 ? { projectNames } : {}
  if (missingProjects.length > 0) {
    return {
      ok: false,
      reason: 'project_inaccessible',
      message: `These projects aren't accessible with this connection: ${missingProjects.join(', ')}.`,
    }
  }

  // Union check: each mapped type must exist in ≥1 selected project.
  // The same discovery returns a label tracker's labels.
  const union = await listUnionIssueTypes(connectionId, workspaceId, input.projectKeys)
  const available = new Set((union ?? []).map((t) => t.id))
  const missingTypes = [...reqIds, ...defIds].filter((id) => !available.has(id))
  if (isLabel) {
    const labelNames: Record<string, string> = {}
    for (const t of union ?? []) if (reqSet.has(t.id) || defIds.includes(t.id)) labelNames[t.id] = t.name
    return { ok: true, missingLabelIds: missingTypes, labelNames, ...named }
  }
  if (missingTypes.length > 0) {
    return {
      ok: false,
      reason: 'type_unavailable',
      message: `These issue types don't exist in any of the selected projects: ${missingTypes.join(', ')}.`,
    }
  }

  return { ok: true, ...named }
}

/** Local checks on a scope filter's text, before the tracker is asked.
 * Returns a plain refusal, or null when the text is fine. What counts as a
 * bad filter depends on the tracker's filter language (Jira refuses a sort
 * order and unmatched parentheses), so the tracker's adapter decides. A
 * tracker without a check accepts any text. */
export function checkScopeFilterText(provider: string, text: string): string | null {
  return getInboundProvider(provider)?.checkScopeFilter?.(text) ?? null
}

/** `checkScopeFilterText` for a stored connection, looked up by id. Used where
 * only the binding is at hand, like the issue browser re-checking a filter
 * saved before a check existed. A missing connection returns null and is
 * left to the caller's own connection lookup to report. */
export async function checkScopeFilterForConnection(
  connectionId: string,
  workspaceId: string,
  text: string,
): Promise<string | null> {
  const doc = await issueTrackersRepo.findOneByIdInWorkspace(connectionId, workspaceId)
  return doc ? checkScopeFilterText(doc.provider, text) : null
}

/** Outcome of validating a binding's saved scope filter. Adds the
 * application-level `connection_missing` / `unsupported` reasons to the
 * provider's `invalid` / `forbidden`, so the route shows a specific message. */
export type ScopeFilterCheck =
  | { ok: true; count: number }
  | {
      ok: false
      reason: 'connection_missing' | 'unsupported' | 'invalid' | 'forbidden' | 'busy'
      message: string
    }

/**
 * Validate a binding's scope filter against its composed project +
 * type scope: confirm it parses + the credential can run it, and return the
 * current match count. Same connection-resolution seam as `listIssues` /
 * `validateBinding`. The tracker's local text checks run first, so a filter
 * they refuse never reaches the tracker. `unsupported` = the provider has no
 * cheap validate/count surface (the route then saves the filter without a
 * count rather than blocking). The caller composes `issueTypeIds` from the
 * mapped requirement/defect types so the count reflects exactly what will
 * sync.
 */
export async function validateScopeFilter(
  connectionId: string,
  workspaceId: string,
  input: { projectKeys: string[]; issueTypeIds: string[]; scopeFilter: string },
): Promise<ScopeFilterCheck> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) {
    return { ok: false, reason: 'connection_missing', message: 'That issue-tracker connection no longer exists.' }
  }
  const refusal = checkScopeFilterText(conn.provider, input.scopeFilter)
  if (refusal) return { ok: false, reason: 'invalid', message: refusal }
  const adapter = getInboundProvider(conn.provider)
  if (!adapter?.validateScopeFilter) {
    return { ok: false, reason: 'unsupported', message: 'This connection can\'t check filters.' }
  }
  const res = await adapter.validateScopeFilter(conn, {
    projectKeys: input.projectKeys,
    issueTypeIds: input.issueTypeIds,
    rawFilter: input.scopeFilter,
  })
  return res.ok ? { ok: true, count: res.count } : { ok: false, reason: res.reason, message: res.message }
}

/** New keys for issues whose key changed while the issue did not (a
 * renamed project), from the tracker's adapter. Empty when the tracker has
 * no such check or the connection is missing. */
export async function currentDisplayKeys(
  connectionId: string,
  workspaceId: string,
  issues: Array<IssueRef & { externalId: string }>,
  projectKeys: string[],
): Promise<Array<{ externalId: string; displayKey: string }>> {
  if (issues.length === 0) return []
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return []
  const adapter = getInboundProvider(conn.provider)
  return adapter?.currentDisplayKeys ? adapter.currentDisplayKeys(conn, issues, projectKeys) : []
}

/**
 * A project-scoped, cursor-paginated page of issues for the read-only
 * browser. Callers (the app browse route) pass ONLY the app's bound
 * project keys — the authorization boundary is enforced there, not here.
 * Returns `null` when the connection is missing.
 */
export async function listIssues(
  connectionId: string,
  workspaceId: string,
  opts: ListIssuesOptions,
): Promise<IssuePage | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter) {
    throw new Error(`[issueTracking] no inbound adapter registered for provider: ${conn.provider}`)
  }
  return adapter.listIssues(conn, opts)
}

/**
 * What to tell a person when a listing failed because the tracker asked
 * OttoTester to wait, such as GitHub's limit of 30 searches a minute: a
 * plain sentence naming the tracker. Null for any other failure.
 *
 * Asked for by the browse route only. `listIssues` itself rethrows the
 * adapter's own error untouched, because the sync reads that error's
 * `classifyError` kind to decide when to try again.
 */
export async function searchBusyMessage(connectionId: string, workspaceId: string, err: unknown): Promise<string | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  if (getInboundProvider(conn.provider)?.classifyError?.(err)?.kind !== 'rate_limited') return null
  const name = getProviderDescriptor(conn.provider)?.displayName ?? 'The issue tracker'
  return trackerBusyMessage(name)
}

/**
 * Why a page of the issue list came back empty. Each code claims only what
 * that one page's read can show, because the list reads a page at a time
 * and drops unsorted issues after reading it:
 *   - `nothing_sorted`: no types or labels are set as requirements or
 *     defects, so nothing can be listed. True on any page.
 *   - `no_sorted_labels`: a label tracker returned issues for this page,
 *     but none carries a sorted label. About this page only: a next page
 *     may still hold some.
 *   - `search_matches_none`: the search text found nothing.
 *   - `filter_matches_none`: the saved filter matches no issues.
 *   - `no_issues`: no filter is saved, and the projects hold no issue the
 *     list can show.
 * The last three are given only for a first page that came back empty with
 * no next page, because only then does the page speak for the whole list.
 */
export type EmptyIssueListCode =
  | 'nothing_sorted'
  | 'no_sorted_labels'
  | 'search_matches_none'
  | 'filter_matches_none'
  | 'no_issues'

/** The reason an empty issue list carries: the code, a plain sentence that
 * names the setting involved, and for `filter_matches_none` how many issues
 * match without the filter, when the tracker can count. */
export interface EmptyIssueListReason {
  code: EmptyIssueListCode
  message: string
  countWithoutFilter?: number
}

/** What the list route knows about an empty page, for `emptyPageReason`. */
export interface EmptyPageFacts {
  scheme: 'issueType' | 'label'
  /** Types or labels set as requirements or defects. */
  sortedCount: number
  /** The page was asked for with a cursor, so it is not the first. */
  laterPage: boolean
  /** Search text was given. */
  searched: boolean
  /** A filter is saved on the app's tracker settings. */
  filtered: boolean
  /** Issues the tracker returned for the page, before unsorted ones were
   * dropped. */
  readCount: number
  hasNextPage: boolean
  /** The list's Sorted as or Status filter was set. */
  quickFiltered?: boolean
}

/** The code for an empty page, or null when the page proves nothing. The
 * order matters: nothing sorted explains any page, and issues read but all
 * dropped explain the page whatever else is true of it.
 *
 * With a quick filter set, only `nothing_sorted` is given. The others
 * would each be wrong: a label tracker's issues may be dropped for sitting
 * on the other side, not for having no sorted label, and an empty search
 * or filter result may be the quick filter's doing. The issue list says
 * which quick filters left it empty itself. */
export function emptyPageReason(facts: EmptyPageFacts): EmptyIssueListCode | null {
  if (facts.sortedCount === 0) return 'nothing_sorted'
  if (facts.quickFiltered) return null
  // Only a label tracker lists issues it then drops: a type tracker's
  // listing is already narrowed to the sorted types, so issues read and
  // all dropped there prove nothing this list can name.
  if (facts.readCount > 0) return facts.scheme === 'label' ? 'no_sorted_labels' : null
  if (facts.laterPage || facts.hasNextPage) return null
  if (facts.searched) return 'search_matches_none'
  return facts.filtered ? 'filter_matches_none' : 'no_issues'
}

/** The reason for an empty page, in plain words an agent or a person can
 * act on. `scheme` picks "issue types" or "labels". */
export function describeEmptyPage(
  code: EmptyIssueListCode,
  opts: { scheme: 'issueType' | 'label'; hasNextPage: boolean; countWithoutFilter?: number },
): EmptyIssueListReason {
  const sorted = opts.scheme === 'label' ? 'labels' : 'issue types'
  switch (code) {
    case 'nothing_sorted':
      return {
        code,
        message: `No ${sorted} are set as requirements or defects yet. Pick them in the app's issue tracker settings.`,
      }
    case 'no_sorted_labels':
      return {
        code,
        message:
          'None of the issues on this page has a label set as a requirement or defect.' +
          (opts.hasNextPage ? ' There are more pages to read.' : ''),
      }
    case 'search_matches_none':
      return { code, message: 'No issue matches the search text.' }
    case 'filter_matches_none': {
      const n = opts.countWithoutFilter
      return {
        code,
        message:
          "The saved filter in the app's issue tracker settings matches no issues." +
          (n === undefined ? '' : ` Without it, ${n} ${n === 1 ? 'issue matches' : 'issues match'}.`),
        ...(n === undefined ? {} : { countWithoutFilter: n }),
      }
    }
    case 'no_issues':
      return {
        code,
        message: opts.scheme === 'label'
          ? 'The projects this app reads from have no issues.'
          : 'The projects this app reads from have no issues of the types set as requirements or defects.',
      }
  }
}
