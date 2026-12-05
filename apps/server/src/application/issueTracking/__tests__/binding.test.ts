/**
 * Unit tests for the issueSource binding orchestration.
 * Mocks the connection service + adapter registry and exercises the stage-2
 * logic: disjoint-first, project access, UNION type semantics, and the
 * browse delegation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const idx = vi.hoisted(() => ({
  resolveConnection: vi.fn<(...a: unknown[]) => unknown>(),
  resolveWorkspaceConnection: vi.fn<(...a: unknown[]) => unknown>(),
  listProjects: vi.fn<(...a: unknown[]) => unknown>(),
  listProjectIssueTypes: vi.fn<(...a: unknown[]) => unknown>(),
}))
const infra = vi.hoisted(() => ({ getInboundProvider: vi.fn<(...a: unknown[]) => unknown>(), getProviderDescriptor: vi.fn<(...a: unknown[]) => unknown>() }))
const repo = vi.hoisted(() => ({ findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>() }))

vi.mock('@server/application/issueTracking/index.js', () => ({
  resolveConnection: (...a: unknown[]) => idx.resolveConnection(...a),
  resolveWorkspaceConnection: (...a: unknown[]) => idx.resolveWorkspaceConnection(...a),
  listProjects: (...a: unknown[]) => idx.listProjects(...a),
  listProjectIssueTypes: (...a: unknown[]) => idx.listProjectIssueTypes(...a),
}))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getInboundProvider: (...a: unknown[]) => infra.getInboundProvider(...a),
  getProviderDescriptor: (...a: unknown[]) => infra.getProviderDescriptor(...a),
}))
vi.mock('@server/domain/issueTrackers/index.js', () => ({
  findOneByIdInWorkspace: (...a: unknown[]) => repo.findOneByIdInWorkspace(...a),
}))

const {
  validateBinding, listUnionIssueTypes, listIssues, checkScopeFilterText, checkScopeFilterForConnection,
  validateScopeFilter, classifyIssue, classifyExternalIssue, projectsNotVisible, _resetVisibleProjectsCache,
  checkFailedTestRepository, searchBusyMessage, emptyPageReason, describeEmptyPage, mappedClassifierIds,
} = await import('@server/application/issueTracking/binding.js')
const { jiraInboundProvider } = await import('@server/infrastructure/issueTracking/jira.js')

const CONN = { connectionId: 'c-1', provider: 'jira', credentials: {} }

beforeEach(() => {
  vi.clearAllMocks()
  idx.resolveConnection.mockResolvedValue(CONN)
})

describe('validateBinding', () => {
  it('rejects overlapping requirement/defect types before any network call', async () => {
    const r = await validateBinding('c-1', 'ws', {
      projectKeys: ['PROJ'],
      requirementIssueTypeIds: ['1', '2'],
      defectIssueTypeIds: ['2'],
    })
    expect(r).toMatchObject({ ok: false, reason: 'overlap' })
    expect(idx.resolveConnection).not.toHaveBeenCalled() // disjoint is checked first
  })

  it('reports a missing connection', async () => {
    idx.resolveConnection.mockResolvedValue(null)
    const r = await validateBinding('c-x', 'ws', {
      projectKeys: ['PROJ'],
      requirementIssueTypeIds: [],
      defectIssueTypeIds: [],
    })
    expect(r).toMatchObject({ ok: false, reason: 'connection_missing' })
  })

  it('rejects an inaccessible project (naming it)', async () => {
    idx.listProjects.mockResolvedValue([{ id: '1', key: 'PROJ', name: 'P' }])
    const r = await validateBinding('c-1', 'ws', {
      projectKeys: ['PROJ', 'PLAT'],
      requirementIssueTypeIds: [],
      defectIssueTypeIds: [],
    })
    expect(r).toMatchObject({ ok: false, reason: 'project_inaccessible' })
    expect(r.ok === false && r.message).toContain('PLAT')
  })

  it('accepts a mapped type present in only ONE bound project (union semantics)', async () => {
    idx.listProjects.mockResolvedValue([
      { id: '1', key: 'PROJ', name: 'P' },
      { id: '2', key: 'PLAT', name: 'PL' },
    ])
    idx.listProjectIssueTypes.mockImplementation(async (_c: unknown, _w: unknown, key: unknown) =>
      key === 'PROJ' ? [{ id: '10', name: 'Story' }] : [{ id: '20', name: 'Task' }],
    )
    const r = await validateBinding('c-1', 'ws', {
      projectKeys: ['PROJ', 'PLAT'],
      requirementIssueTypeIds: ['10'], // only in PROJ
      defectIssueTypeIds: ['20'], // only in PLAT
    })
    expect(r).toEqual({ ok: true })
  })

  it('rejects a mapped type absent from every bound project', async () => {
    idx.listProjects.mockResolvedValue([{ id: '1', key: 'PROJ', name: 'P' }])
    idx.listProjectIssueTypes.mockResolvedValue([{ id: '10', name: 'Story' }])
    const r = await validateBinding('c-1', 'ws', {
      projectKeys: ['PROJ'],
      requirementIssueTypeIds: ['10'],
      defectIssueTypeIds: ['999'],
    })
    expect(r).toMatchObject({ ok: false, reason: 'type_unavailable' })
    expect(r.ok === false && r.message).toContain('999')
  })
})

describe('listUnionIssueTypes', () => {
  it('dedupes types across projects by id', async () => {
    idx.listProjectIssueTypes.mockImplementation(async (_c: unknown, _w: unknown, key: unknown) =>
      key === 'PROJ'
        ? [{ id: '10', name: 'Story' }, { id: '20', name: 'Bug' }]
        : [{ id: '20', name: 'Bug' }, { id: '30', name: 'Task' }],
    )
    const types = await listUnionIssueTypes('c-1', 'ws', ['PROJ', 'PLAT'])
    expect((types ?? []).map((t) => t.id).sort()).toEqual(['10', '20', '30'])
  })

  it('returns null when the connection is missing', async () => {
    idx.resolveConnection.mockResolvedValue(null)
    expect(await listUnionIssueTypes('c-x', 'ws', ['PROJ'])).toBeNull()
  })
})

describe('listIssues', () => {
  it('delegates to the provider adapter with the given options', async () => {
    const adapter = { listIssues: vi.fn().mockResolvedValue({ issues: [], nextCursor: undefined }) }
    infra.getInboundProvider.mockReturnValue(adapter)
    const page = await listIssues('c-1', 'ws', { projectKeys: ['PROJ'], limit: 50 })
    expect(adapter.listIssues).toHaveBeenCalledWith(CONN, { projectKeys: ['PROJ'], limit: 50 })
    expect(page).toEqual({ issues: [], nextCursor: undefined })
  })

  it('returns null when the connection is missing', async () => {
    idx.resolveConnection.mockResolvedValue(null)
    expect(await listIssues('c-x', 'ws', { projectKeys: ['PROJ'], limit: 50 })).toBeNull()
  })
})

describe('searchBusyMessage', () => {
  it("names the tracker when its own rule calls the failure a rate limit, and says nothing otherwise", async () => {
    const err = new Error('slow down')
    infra.getInboundProvider.mockReturnValue({ classifyError: (e: unknown) => ({ kind: e === err ? 'rate_limited' : 'other', permanent: false, reason: '' }) })
    infra.getProviderDescriptor.mockReturnValue({ displayName: 'Jira' })
    expect(await searchBusyMessage('c-1', 'ws', err)).toBe('Jira limits how often OttoTester can search. Try again in a minute.')
    expect(await searchBusyMessage('c-1', 'ws', new Error('boom'))).toBeNull()
  })
})

describe('checkScopeFilterText', () => {
  beforeEach(() => {
    infra.getInboundProvider.mockImplementation((p) => (p === 'jira' ? jiraInboundProvider : undefined))
  })
  it('refuses a sort order', () => {
    expect(checkScopeFilterText('jira', 'labels = ui ORDER BY created')).toMatch(/can't set a sort order/)
  })
  it('refuses parentheses that do not pair up', () => {
    expect(checkScopeFilterText('jira', 'status = Done) OR (project = OTHER')).toBe("The filter's parentheses don't match.")
  })
  it('accepts a balanced filter and parentheses inside quotes', () => {
    expect(checkScopeFilterText('jira', '(status = Done OR status = Closed) AND labels = ui')).toBeNull()
    expect(checkScopeFilterText('jira', 'summary ~ "a (b"')).toBeNull()
  })
  it("leaves a tracker without a check to the tracker's own judgment", () => {
    infra.getInboundProvider.mockReturnValue({})
    expect(checkScopeFilterText('other', 'anything ) at all')).toBeNull()
  })
  it('looks the tracker up from a stored connection', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue({ _id: 'c-1', provider: 'jira' })
    expect(await checkScopeFilterForConnection('c-1', 'ws', 'x ) OR ( y')).toBe("The filter's parentheses don't match.")
    repo.findOneByIdInWorkspace.mockResolvedValue(null)
    expect(await checkScopeFilterForConnection('c-x', 'ws', 'x ) OR ( y')).toBeNull()
  })
})

describe('validateScopeFilter', () => {
  it("runs the tracker's text check before asking the tracker", async () => {
    const validate = vi.fn()
    infra.getInboundProvider.mockReturnValue({ ...jiraInboundProvider, validateScopeFilter: validate })
    const r = await validateScopeFilter('c-1', 'ws', { projectKeys: ['PROJ'], issueTypeIds: ['1'], scopeFilter: 'a = 1 ORDER BY b' })
    expect(r).toMatchObject({ ok: false, reason: 'invalid' })
    expect(validate).not.toHaveBeenCalled()
  })
  it('hands the filter to the tracker unchanged when it passes', async () => {
    const validate = vi.fn().mockResolvedValue({ ok: true, count: 3 })
    infra.getInboundProvider.mockReturnValue({ ...jiraInboundProvider, validateScopeFilter: validate })
    const r = await validateScopeFilter('c-1', 'ws', { projectKeys: ['PROJ'], issueTypeIds: ['1'], scopeFilter: 'labels = web' })
    expect(r).toEqual({ ok: true, count: 3 })
    expect(validate.mock.calls[0][1]).toMatchObject({ rawFilter: 'labels = web' })
  })
})

describe('classifyIssue — the one sorting rule', () => {
  const LABELS = { classificationScheme: 'label' as const, requirementLabelIds: ['R'], defectLabelIds: ['D'] }
  const TYPES = { classificationScheme: 'issueType' as const, requirementIssueTypeIds: ['story'], defectIssueTypeIds: ['bug'] }

  it.each([
    [['R'], 'requirement'],
    [['D'], 'defect'],
    [[], 'none'],
    [['other'], 'none'],
    [['R', 'D'], 'conflict'],
    [['R', 'other'], 'requirement'],
  ])('a label tracker sorts labels %j as %s', (labelIds, expected) => {
    expect(classifyIssue({ typeId: '', labelIds }, LABELS)).toBe(expected)
  })

  it('a type tracker sorts by type and never reads labels', () => {
    expect(classifyIssue({ typeId: 'story', labelIds: ['D'] }, TYPES)).toBe('requirement')
    expect(classifyIssue({ typeId: 'bug', labelIds: [] }, TYPES)).toBe('defect')
    expect(classifyIssue({ typeId: 'task', labelIds: ['R'] }, TYPES)).toBe('none')
  })

  it('matches labels by id, so a renamed label still sorts', () => {
    const issue = { type: { id: '', name: '' }, labels: [{ id: 'R', name: 'renamed-requirement' }] }
    expect(classifyExternalIssue(issue as never, LABELS)).toBe('requirement')
  })
})

describe('validateBinding — sorting by label', () => {
  const LABEL_TRACKER = { provider: 'gh', classificationScheme: 'label' }
  beforeEach(() => {
    idx.resolveConnection.mockResolvedValue({ connectionId: 'c-1', provider: 'gh', credentials: {} })
    infra.getProviderDescriptor.mockReturnValue(LABEL_TRACKER)
    idx.listProjects.mockResolvedValue([{ id: '1', key: 'acme/web', name: 'web' }])
    idx.listProjectIssueTypes.mockResolvedValue([{ id: 'R', name: 'feature' }, { id: 'D', name: 'bug' }])
  })
  const input = (req: string[], def: string[]) => ({
    projectKeys: ['acme/web'], classificationScheme: 'label' as const,
    requirementIssueTypeIds: [], defectIssueTypeIds: [], requirementLabelIds: req, defectLabelIds: def,
  })

  it("accepts a label mapping and returns the labels' current names", async () => {
    expect(await validateBinding('c-1', 'ws', input(['R'], ['D']))).toEqual({
      ok: true, missingLabelIds: [], labelNames: { R: 'feature', D: 'bug' },
    })
  })

  it('refuses a binding that names no labels on either side', async () => {
    expect(await validateBinding('c-1', 'ws', input([], []))).toMatchObject({
      ok: false, reason: 'no_labels', message: 'Pick at least one label for requirements or defects.',
    })
  })

  it('refuses the same label on both sides, in plain words', async () => {
    const r = await validateBinding('c-1', 'ws', input(['R'], ['R']))
    expect(r).toMatchObject({ ok: false, reason: 'overlap' })
    expect((r as { message: string }).message).toMatch(/can.t mean both a requirement and a defect/)
  })

  it('reports a mapped label no selected project has, without refusing the save', async () => {
    expect(await validateBinding('c-1', 'ws', input(['R', 'gone'], ['D']))).toMatchObject({ ok: true, missingLabelIds: ['gone'] })
  })

  it('names a project whose key is a bare id, and leaves a readable key alone', async () => {
    idx.listProjects.mockResolvedValue([
      { id: '101', key: '101', name: 'acme-co/storefront' },
      { id: '1', key: 'acme/web', name: 'web' },
    ])
    const r = await validateBinding('c-1', 'ws', { ...input(['R'], []), projectKeys: ['101', 'acme/web'] })
    expect(r).toMatchObject({ ok: true, projectNames: { '101': 'acme-co/storefront' } })
    expect((r as { projectNames: Record<string, string> }).projectNames).not.toHaveProperty('acme/web')
  })

  it("refuses a sorting that isn't the tracker's", async () => {
    infra.getProviderDescriptor.mockReturnValue({ provider: 'jira', classificationScheme: 'issueType' })
    expect(await validateBinding('c-1', 'ws', input(['R'], []))).toMatchObject({ ok: false, reason: 'wrong_scheme' })
  })
})

describe('projectsNotVisible — what a filter-builder lookup may read', () => {
  beforeEach(() => _resetVisibleProjectsCache())

  it('names the selected projects the connection cannot see', async () => {
    idx.listProjects.mockResolvedValue([{ id: '101', key: '101', name: 'a/x' }, { id: '102', key: '102', name: 'b/y' }])
    expect(await projectsNotVisible('c-1', 'ws', ['101', '999'])).toEqual(['999'])
    expect(await projectsNotVisible('c-1', 'ws', ['101', '102'])).toEqual([])
    // The view is kept for a minute, so typing does not list projects again.
    expect(idx.listProjects).toHaveBeenCalledTimes(1)
  })

  it('reports a missing connection', async () => {
    idx.listProjects.mockResolvedValue(null)
    expect(await projectsNotVisible('c-x', 'ws', ['101'])).toBeNull()
    idx.resolveConnection.mockResolvedValue(null)
    expect(await projectsNotVisible('c-x', 'ws', [])).toBeNull()
  })
})

describe('checkFailedTestRepository', () => {
  beforeEach(() => _resetVisibleProjectsCache())

  it("accepts a repository the workspace's GitHub connection lists", async () => {
    idx.resolveWorkspaceConnection.mockResolvedValue({ connectionId: 'gh-1', provider: 'github', credentials: {} })
    idx.listProjects.mockResolvedValue([{ key: '123', id: '123', name: 'acme/web' }])
    expect(await checkFailedTestRepository('ws-1', '123')).toBeNull()
    expect(idx.resolveWorkspaceConnection).toHaveBeenCalledWith('ws-1', 'github')
  })

  it("refuses one it doesn't list", async () => {
    idx.resolveWorkspaceConnection.mockResolvedValue({ connectionId: 'gh-1', provider: 'github', credentials: {} })
    idx.listProjects.mockResolvedValue([{ key: '123', id: '123', name: 'acme/web' }])
    expect(await checkFailedTestRepository('ws-1', '999')).toBe("The GitHub Issues connection can't see that repository.")
  })

  it('refuses any pick when the workspace has no GitHub connection', async () => {
    idx.resolveWorkspaceConnection.mockResolvedValue(null)
    expect(await checkFailedTestRepository('ws-1', '123')).toMatch(/Connect GitHub Issues/)
  })
})

describe('emptyPageReason — what one empty page can show', () => {
  /** A first page, nothing searched, no filter, nothing read, no next page. */
  const FIRST = {
    scheme: 'issueType' as const, sortedCount: 2, laterPage: false, searched: false,
    filtered: false, readCount: 0, hasNextPage: false,
  }

  it('says nothing is sorted on any page, whatever else is true', () => {
    expect(emptyPageReason({ ...FIRST, sortedCount: 0 })).toBe('nothing_sorted')
    expect(emptyPageReason({ ...FIRST, sortedCount: 0, laterPage: true, searched: true, hasNextPage: true })).toBe('nothing_sorted')
  })

  it('names the filter only for a first page with no next page', () => {
    expect(emptyPageReason({ ...FIRST, filtered: true })).toBe('filter_matches_none')
    expect(emptyPageReason({ ...FIRST, filtered: true, hasNextPage: true })).toBeNull()
    expect(emptyPageReason({ ...FIRST, filtered: true, laterPage: true })).toBeNull()
  })

  it('says there are no issues when no filter is saved', () => {
    expect(emptyPageReason(FIRST)).toBe('no_issues')
  })

  it('blames the search text, not the filter, when there is one', () => {
    expect(emptyPageReason({ ...FIRST, searched: true, filtered: true })).toBe('search_matches_none')
    expect(emptyPageReason({ ...FIRST, searched: true, hasNextPage: true })).toBeNull()
  })

  it("says a label tracker's page had issues but none sorted, next page or not", () => {
    const label = { ...FIRST, scheme: 'label' as const, readCount: 50 }
    expect(emptyPageReason(label)).toBe('no_sorted_labels')
    expect(emptyPageReason({ ...label, hasNextPage: true, laterPage: true })).toBe('no_sorted_labels')
  })

  it("gives a type tracker's dropped page no reason it can't back up", () => {
    expect(emptyPageReason({ ...FIRST, readCount: 3 })).toBeNull()
  })

  it('with a quick filter set, gives only the nothing-sorted reason', () => {
    const quick = { ...FIRST, quickFiltered: true }
    expect(emptyPageReason({ ...quick, sortedCount: 0 })).toBe('nothing_sorted')
    // Issues dropped for sitting on the other side are not issues with no sorted label.
    expect(emptyPageReason({ ...quick, scheme: 'label', readCount: 50 })).toBeNull()
    expect(emptyPageReason({ ...quick, searched: true })).toBeNull()
    expect(emptyPageReason({ ...quick, filtered: true })).toBeNull()
    expect(emptyPageReason(quick)).toBeNull()
  })
})

describe('mappedClassifierIds', () => {
  it("returns both sides, or one side's types or labels", () => {
    const byType = { classificationScheme: 'issueType' as const, requirementIssueTypeIds: ['1'], defectIssueTypeIds: ['2', '3'] }
    expect(mappedClassifierIds(byType)).toEqual(['1', '2', '3'])
    expect(mappedClassifierIds(byType, 'requirement')).toEqual(['1'])
    expect(mappedClassifierIds(byType, 'defect')).toEqual(['2', '3'])
    const byLabel = { classificationScheme: 'label' as const, requirementLabelIds: ['10'], defectLabelIds: [] }
    expect(mappedClassifierIds(byLabel, 'requirement')).toEqual(['10'])
    expect(mappedClassifierIds(byLabel, 'defect')).toEqual([])
  })
})

describe('describeEmptyPage', () => {
  it("names the setting to change when nothing is sorted, by the tracker's scheme", () => {
    expect(describeEmptyPage('nothing_sorted', { scheme: 'issueType', hasNextPage: false }).message)
      .toBe("No issue types are set as requirements or defects yet. Pick them in the app's issue tracker settings.")
    expect(describeEmptyPage('nothing_sorted', { scheme: 'label', hasNextPage: false }).message)
      .toMatch(/^No labels are set/)
  })

  it('gives the count without the filter, only when there is one', () => {
    expect(describeEmptyPage('filter_matches_none', { scheme: 'issueType', hasNextPage: false, countWithoutFilter: 12 })).toEqual({
      code: 'filter_matches_none',
      message: "The saved filter in the app's issue tracker settings matches no issues. Without it, 12 issues match.",
      countWithoutFilter: 12,
    })
    expect(describeEmptyPage('filter_matches_none', { scheme: 'issueType', hasNextPage: false, countWithoutFilter: 1 }).message)
      .toMatch(/Without it, 1 issue matches\.$/)
    const unknown = describeEmptyPage('filter_matches_none', { scheme: 'issueType', hasNextPage: false })
    expect(unknown).not.toHaveProperty('countWithoutFilter')
    expect(unknown.message).not.toMatch(/Without it/)
  })

  it('says more pages remain on a page of unsorted labels', () => {
    expect(describeEmptyPage('no_sorted_labels', { scheme: 'label', hasNextPage: true }).message).toMatch(/There are more pages to read\.$/)
    expect(describeEmptyPage('no_sorted_labels', { scheme: 'label', hasNextPage: false }).message).not.toMatch(/more pages/)
  })
})
