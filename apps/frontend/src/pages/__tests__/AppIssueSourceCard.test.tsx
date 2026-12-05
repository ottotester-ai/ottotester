/**
 * `AppIssueSourceCard`. Covers the empty state, the setup
 * flow (load projects → select → Story/Bug defaults resolved by name → save
 * the binding by ID), and the bound state (summary + read-only browser).
 */
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient } from '@tanstack/react-query'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const api = {
  getIssueSourceProjects: vi.fn(),
  getIssueSourceIssueTypes: vi.fn(),
  getIssueSourceFields: vi.fn(),
  updateIntegrations: vi.fn(),
  browseIssueSourceIssues: vi.fn(),
  importIssueSourceIssues: vi.fn(),
  getIssueSourceImportStatus: vi.fn(),
}
// `applicationsAPI` is spread, not replaced. Replacing it dropped every
// method this file does not name — including `previewIssueSourceFilter`,
// which `ScopeFilterBuilder` calls from a debounced timer. That timer can
// outlive the test that started it, and calling a method the mock never
// had threw an unhandled error attributed to whichever file ran next.
// Vitest warns that unhandled errors can cause false positives, and this
// one did surface in unrelated pull requests.
const trackers = { listProviders: vi.fn() }
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    applicationsAPI: { ...(actual.applicationsAPI as object), ...api },
    issueTrackersAPI: { ...(actual.issueTrackersAPI as object), ...trackers },
  }
})

const { AppIssueSourceCard, BoundSummary, IssueSourceBrowser } = await import('@/pages/AppIssueSourceCard')
const { invalidateTrackerDescriptors } = await import('@/hooks/useTrackerDescriptors')

const JIRA = {
  provider: 'jira', displayName: 'Jira', logoKey: 'jira', projectNoun: 'project', issueTypeNoun: 'issue type',
  filterLanguage: 'jql', capabilities: { inboundIssues: true }, classificationScheme: 'issueType',
  credentialSchema: [{ key: 'baseUrl', label: 'Base URL' }, { key: 'email', label: 'Email' }, { key: 'token', label: 'API token', secret: true }],
  pagination: 'cursor',
}
// A second tracker the card has never heard of: its own words, no logo
// entry, no filter language the builder knows, and no secret.
const OTHER = {
  provider: 'other', displayName: 'Other Tracker', logoKey: 'other', projectNoun: 'repository', issueTypeNoun: 'label',
  capabilities: { inboundIssues: true }, classificationScheme: 'issueType', credentialSchema: [], pagination: 'cursor',
}

const CONN = {
  id: 'c-1',
  provider: 'jira',
  providerConfig: { baseUrl: 'https://acme.atlassian.net' },
  hasSecret: true,
}

beforeEach(() => {
  vi.clearAllMocks()
  invalidateTrackerDescriptors()
  trackers.listProviders.mockResolvedValue([JIRA, OTHER])
  api.getIssueSourceProjects.mockResolvedValue([
    { id: '1', key: 'PROJ', name: 'Acme' },
    { id: '2', key: 'PLAT', name: 'Platform' },
  ])
  api.getIssueSourceFields.mockResolvedValue([
    { id: 'summary', name: 'Summary' },
    { id: 'description', name: 'Description' },
    { id: 'customfield_1', name: 'Acceptance Criteria' },
  ])
  api.getIssueSourceIssueTypes.mockResolvedValue([
    { id: '10', name: 'Story' },
    { id: '20', name: 'Bug' },
    { id: '30', name: 'Task' },
  ])
  api.browseIssueSourceIssues.mockResolvedValue({ issues: [], nextCursor: undefined })
  api.importIssueSourceIssues.mockResolvedValue({ results: [] })
  api.getIssueSourceImportStatus.mockResolvedValue([])
})

const SETTINGS_URL = '/workspaces/ws-test/settings?tab=workspace.integrations'

function renderCard(binding: unknown = null, connections: unknown[] = [CONN], client?: QueryClient) {
  return render(
    <MemoryRouter>
      <AppIssueSourceCard
        appId="app-1"
        initialBinding={binding as never}
        connections={connections as never}
        settingsUrl={SETTINGS_URL}
      />
    </MemoryRouter>,
    { wrapper: queryClientWrapper(client) },
  )
}

describe('AppIssueSourceCard — empty state', () => {
  it('prompts to connect a tracker when the workspace has none', async () => {
    renderCard(null, [])
    expect(screen.getByText(/No issue tracker is connected/i)).toBeInTheDocument()
    // Names the trackers that could be connected, from their descriptions.
    expect(await screen.findByText(/Connect Jira or Other Tracker on the workspace/)).toBeInTheDocument()
    // The "Open Workspace Settings" link uses the workspace-scoped URL passed
    // in, not the old relative path that dropped the workspace.
    expect(screen.getByRole('link', { name: /Open Workspace Settings/i }))
      .toHaveAttribute('href', SETTINGS_URL)
  })
})

describe('AppIssueSourceCard — setup', () => {
  it('loads projects, applies Story/Bug defaults by name, and saves the binding by ID', async () => {
    api.updateIntegrations.mockResolvedValue({
      bindings: {
        github: null,
        slack: null,
        issueSource: {
          connectionId: 'c-1',
          projectKeys: ['PROJ'],
          classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10', '30'],
          defectIssueTypeIds: ['20'],
        },
      },
    })
    renderCard(null)

    // Projects load → select PROJ.
    fireEvent.click(await screen.findByRole('button', { name: /PROJ/ }))
    // Types load → defaults applied (Story/Task → requirement, Bug → defect).
    await screen.findByText('Story')

    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(api.updateIntegrations).toHaveBeenCalled())

    const patch = api.updateIntegrations.mock.calls[0][1].issueSource
    expect(patch.projectKeys).toEqual(['PROJ'])
    expect([...patch.requirementIssueTypeIds].sort()).toEqual(['10', '30']) // Story + Task
    expect(patch.defectIssueTypeIds).toEqual(['20']) // Bug
    expect(patch.requirementContentFields).toEqual(['summary', 'description']) // defaults
    expect(patch.classificationScheme).toBe('issueType')
  })

  it('marks the dashboard coverage and its trend out of date after saving the mapping', async () => {
    // The type mapping decides which issues count, and the server recounts
    // every trend point with it, so a cached line must not survive a save.
    api.updateIntegrations.mockResolvedValue({ bindings: { github: null, slack: null, issueSource: null } })
    const client = new QueryClient()
    client.setQueryData(['coverage', 'app-1', 'v-1'], { total: 1 })
    client.setQueryData(['issue-coverage-trend', 'v-1', 'defect', '30d'], { points: [] })
    renderCard(null, [CONN], client)

    fireEvent.click(await screen.findByRole('button', { name: /PROJ/ }))
    await screen.findByText('Story')
    expect(client.getQueryState(['issue-coverage-trend', 'v-1', 'defect', '30d'])?.isInvalidated).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    await waitFor(() => {
      expect(client.getQueryState(['coverage', 'app-1', 'v-1'])?.isInvalidated).toBe(true)
      expect(client.getQueryState(['issue-coverage-trend', 'v-1', 'defect', '30d'])?.isInvalidated).toBe(true)
    })
  })

  it('disables Save until at least one project is selected', async () => {
    renderCard(null)
    await screen.findByRole('button', { name: /PROJ/ }) // wait for load
    expect(screen.getByRole('button', { name: /^Save$/ })).toBeDisabled()
  })
})

describe('AppIssueSourceCard — bound', () => {
  it('shows the summary + read-only browser with the classified issues', async () => {
    const binding = {
      connectionId: 'c-1',
      projectKeys: ['PROJ'],
      classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'],
      defectIssueTypeIds: ['20'],
      issueTypeNames: { '10': 'Story', '20': 'Bug' },
    }
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        { externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' }, status: 'To Do', summary: 'Sign in', revisionToken: 'rev-1', updatedAt: '2026-07-22' },
      ],
      nextCursor: undefined,
    })
    renderCard(binding)

    // Browser renders the classified issue.
    expect(await screen.findByText('PROJ-1')).toBeInTheDocument()
    expect(screen.getByText('Sign in')).toBeInTheDocument()
    // Summary shows the mapped requirement type by name (also appears in
    // the browser's Type column, hence getAllByText).
    expect(screen.getByText(/Requirements:/)).toBeInTheDocument()
    expect(screen.getAllByText(/Story/).length).toBeGreaterThan(0)
  })

  it("the Apps page's list links each Key and has the two quick filters too", async () => {
    const binding = {
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
    }
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        { externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' }, status: 'To Do', summary: 'Sign in', revisionToken: 'rev-1', updatedAt: '2026-07-22', url: 'https://acme.atlassian.net/browse/PROJ-1' },
      ],
      nextCursor: undefined,
    })
    renderCard(binding)
    expect(await screen.findByRole('link', { name: /PROJ-1/ })).toHaveAttribute('href', 'https://acme.atlassian.net/browse/PROJ-1')
    expect(screen.getByRole('combobox', { name: 'Sorted as' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument()
  })

  it('imports selected issues with the full identity and shows Queued', async () => {
    const binding = {
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
    }
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        { externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' }, status: 'To Do', summary: 'Sign in', revisionToken: 'rev-1', updatedAt: '2026-07-22' },
      ],
      nextCursor: undefined,
    })
    api.importIssueSourceIssues.mockResolvedValue({ results: [{ externalId: '100', result: 'enqueued' }] })
    renderCard(binding)

    // Select the issue, then import.
    fireEvent.click(await screen.findByRole('checkbox', { name: /Select PROJ-1/i }))
    fireEvent.click(screen.getByRole('button', { name: /Import selected/i }))

    await waitFor(() =>
      expect(api.importIssueSourceIssues).toHaveBeenCalledWith('app-1', [
        expect.objectContaining({ externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1', issueType: '10', revisionToken: 'rev-1' }),
      ]),
    )
    // Immediate Queued badge from the enqueue result.
    expect(await screen.findByText('Queued')).toBeInTheDocument()
  })

  it('marks coverage out of date once an imported issue is sent, without waiting for the rest', async () => {
    const binding = {
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
    }
    const issue = (externalId: string, displayKey: string) => ({
      externalId, displayKey, projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' },
      status: 'To Do', summary: displayKey, revisionToken: 'rev-1', updatedAt: '2026-07-22',
    })
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [issue('100', 'PROJ-1'), issue('101', 'PROJ-2')], nextCursor: undefined })
    api.importIssueSourceIssues.mockResolvedValue({
      results: [{ externalId: '100', result: 'enqueued' }, { externalId: '101', result: 'enqueued' }],
    })
    const status = (externalId: string, s: string) => ({ externalId, status: s, attempts: 0, updatedAt: '' })
    let pollCount = 0
    api.getIssueSourceImportStatus.mockImplementation(async () => {
      // The read when the list loads is not a poll: nothing imported yet.
      if (api.importIssueSourceIssues.mock.calls.length === 0) return []
      pollCount++
      // First poll: both still waiting. After that: one sent, one waiting.
      return pollCount === 1
        ? [status('100', 'pending'), status('101', 'pending')]
        : [status('100', 'sent'), status('101', 'pending')]
    })
    const client = new QueryClient()
    client.setQueryData(['coverage', 'app-1', 'v-1'], { total: 1 })
    renderCard(binding, [CONN], client)

    fireEvent.click(await screen.findByRole('checkbox', { name: /Select PROJ-1/i }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Select PROJ-2/i }))
    fireEvent.click(screen.getByRole('button', { name: /Import selected/i }))

    await waitFor(() => expect(pollCount).toBe(1))
    expect(client.getQueryState(['coverage', 'app-1', 'v-1'])?.isInvalidated).toBe(false)
    await waitFor(
      () => expect(client.getQueryState(['coverage', 'app-1', 'v-1'])?.isInvalidated).toBe(true),
      { timeout: 4000 },
    )
  })

  it('shows a plain-language attachment-skip note when the import couldn\'t use a file', async () => {
    const binding = {
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
    }
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        { externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' }, status: 'To Do', summary: 'Sign in', revisionToken: 'rev-1', updatedAt: '2026-07-22' },
      ],
      nextCursor: undefined,
    })
    api.importIssueSourceIssues.mockResolvedValue({ results: [{ externalId: '100', result: 'enqueued' }] })
    // The status poll returns Imported with a skipped screenshot.
    api.getIssueSourceImportStatus.mockResolvedValue([
      { externalId: '100', status: 'sent', attempts: 1, updatedAt: '', attachmentSkips: [{ filename: 'shot.png', reason: 'no-image-capability' }] },
    ])
    renderCard(binding)

    fireEvent.click(await screen.findByRole('checkbox', { name: /Select PROJ-1/i }))
    fireEvent.click(screen.getByRole('button', { name: /Import selected/i }))

    // The poll resolves to Imported + a grouped, plain-language skip note.
    expect(await screen.findByText('● Imported')).toHaveClass('rounded-full', 'bg-green-100')
    expect(await screen.findByText(/1 skipped — the selected model can.t read images/i)).toBeInTheDocument()
  })

  it('never leaks an internal reason code — an unknown reason shows a generic message', async () => {
    const binding = {
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
    }
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        { externalId: '100', displayKey: 'PROJ-1', projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' }, status: 'To Do', summary: 'Sign in', revisionToken: 'rev-1', updatedAt: '2026-07-22' },
      ],
      nextCursor: undefined,
    })
    api.importIssueSourceIssues.mockResolvedValue({ results: [{ externalId: '100', result: 'enqueued' }] })
    api.getIssueSourceImportStatus.mockResolvedValue([
      { externalId: '100', status: 'sent', attempts: 1, updatedAt: '', attachmentSkips: [{ filename: 'x', reason: 'some-future-reason' }] },
    ])
    renderCard(binding)

    fireEvent.click(await screen.findByRole('checkbox', { name: /Select PROJ-1/i }))
    fireEvent.click(screen.getByRole('button', { name: /Import selected/i }))

    expect(await screen.findByText(/1 skipped — couldn.t be used/i)).toBeInTheDocument()
    expect(screen.queryByText(/some-future-reason/)).toBeNull()
  })
})

describe('AppIssueSourceCard — why automatic sync stopped', () => {
  const BOUND = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
    requirementIssueTypeIds: ['10'], issueTypeNames: { '10': 'Story' },
    syncEnabled: true, lastSyncedAt: '2026-07-20T00:00:00.000Z',
  }
  const failed = (messageKey: string) => ({ ...BOUND, lastSyncError: { at: new Date().toISOString(), messageKey } })

  it('shows nothing extra when the last sync succeeded', async () => {
    renderCard({ ...BOUND, lastSyncError: null })
    expect(await screen.findByText(/Automatic sync:/)).toBeInTheDocument()
    expect(screen.queryByText(/Last sync failed/)).toBeNull()
  })

  it.each([
    ['sign_in_rejected', /Jira rejected the sign-in\./, 'Update the API token in Workspace Settings'],
    ['connection_removed', /The connection to Jira was removed\..*or pick another connection in the issue settings\./, 'Connect Jira again in Workspace Settings'],
  ])('%s says what happened and links to the fix', async (key, what, link) => {
    renderCard(failed(key))
    expect(await screen.findByText(what)).toBeInTheDocument()
    expect(screen.getByText(/Last sync failed/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: link })).toHaveAttribute('href', SETTINGS_URL)
  })

  it.each([
    ['unreachable', /OttoTester couldn.t reach Jira\. It will try again at the next scheduled sync\./],
    ['bad_filter', /The scope filter can.t be used because its parentheses don.t match\. Edit the filter\./],
    ['too_many_at_once', /more than 1,000 changed in the same second\. Narrow the scope filter to read them\./],
    ['other', /Something went wrong syncing with Jira\. It will try again at the next scheduled sync\./],
    ['a-key-from-a-newer-server', /Something went wrong syncing with Jira\./],
  ])('%s shows its fixed message', async (key, text) => {
    renderCard(failed(key))
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('keeps "last synced" showing the last sync that worked', async () => {
    renderCard(failed('unreachable'))
    expect(await screen.findByText(/on · last synced \d+ d ago/)).toBeInTheDocument()
  })
})

describe('AppIssueSourceCard — another tracker', () => {
  const OTHER_CONN = { id: 'c-9', provider: 'other', providerConfig: {}, hasSecret: false }

  it("uses the tracker's own words on the saved card", async () => {
    renderCard({ connectionId: 'c-9', projectKeys: ['acme/web'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'] }, [OTHER_CONN])
    expect(await screen.findByText('Repositories')).toBeInTheDocument()
    expect(screen.getByText('Other Tracker')).toBeInTheDocument()
    expect(await screen.findByRole('option', { name: 'All repositories' })).toBeInTheDocument()
  })

  it('offers a plain text box when the builder has no translator for its filter language', async () => {
    renderCard(null, [OTHER_CONN])
    fireEvent.click(await screen.findByRole('button', { name: /PROJ/ }))
    expect(await screen.findByLabelText('Which issues should be in play?')).toBeInTheDocument()
    expect(screen.queryByText(/Advanced — edit as/)).toBeNull()
    expect(screen.getByText('Which labels are requirements vs defects?')).toBeInTheDocument()
  })
})

describe('AppIssueSourceCard — the tracker list failed to load', () => {
  const LIST_ERROR = 'Unable to fetch the issue tracker list. Try again in a moment.'
  const SAVED = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'],
  }

  function renderFailed(binding: unknown, connectionsError?: string) {
    return render(
      <MemoryRouter>
        <AppIssueSourceCard
          appId="app-1"
          initialBinding={binding as never}
          connections={[]}
          connectionsError={connectionsError}
          settingsUrl={SETTINGS_URL}
        />
      </MemoryRouter>,
      { wrapper: queryClientWrapper() },
    )
  }

  it('says the list failed instead of saying nothing is connected', async () => {
    renderFailed(null, LIST_ERROR)
    expect(await screen.findByText(LIST_ERROR)).toBeInTheDocument()
    expect(screen.queryByText(/No issue tracker is connected/)).toBeNull()
    expect(screen.queryByRole('link', { name: /Open Workspace Settings/i })).toBeNull()
  })

  it('keeps a saved link with Edit and Remove, the message above it', async () => {
    renderFailed(SAVED, LIST_ERROR)
    const message = await screen.findByText(LIST_ERROR)
    // The saved summary itself, not just its buttons: its Requirements line.
    const summaryLine = screen.getByText('Requirements:')
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()
    // Above the summary, not below it.
    expect(message.compareDocumentPosition(summaryLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText(/No issue tracker is connected/)).toBeNull()
  })

  it('shows the message in the Edit view too, with Cancel back to the summary', async () => {
    renderFailed(SAVED, LIST_ERROR)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(screen.getByText(LIST_ERROR)).toBeInTheDocument()
    expect(screen.queryByText(/No issue tracker is connected/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('button', { name: 'Remove' })).toBeInTheDocument()
  })

  it('still asks to connect a tracker when the list loaded empty', async () => {
    renderFailed(null)
    expect(await screen.findByText(/No issue tracker is connected/)).toBeInTheDocument()
    expect(screen.queryByText(LIST_ERROR)).toBeNull()
  })
})

describe('AppIssueSourceCard — review fixes', () => {
  it('still shows a saved binding and its failure line after the last connection is deleted', async () => {
    trackers.listProviders.mockResolvedValue([JIRA])
    renderCard({
      connectionId: 'c-gone', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'],
      syncEnabled: true, lastSyncError: { at: new Date().toISOString(), messageKey: 'connection_removed' },
    }, [])
    expect(await screen.findByText(/The connection to Jira was removed\./)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()
    expect(screen.queryByText(/No issue tracker is connected/)).toBeNull()
  })

  it("switching trackers while editing switches to the new tracker's filter box and words", async () => {
    const OTHER_CONN = { id: 'c-9', provider: 'other', providerConfig: {}, hasSecret: false }
    renderCard({
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'],
      scopeFilter: 'labels in ("web")',
    }, [CONN, OTHER_CONN])
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(await screen.findByText('Advanced — edit as JQL')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Issue-tracker connection'))
    const option = (await screen.findAllByRole('option')).find((o) => (o.textContent ?? '').startsWith('Other Tracker'))!
    fireEvent.mouseDown(option.querySelector("button")!)
    expect(await screen.findByText('Repositories')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /PROJ/ }))
    expect(await screen.findByLabelText('Which issues should be in play?')).toBeInTheDocument()
    expect(screen.queryByText(/Advanced — edit as/)).toBeNull()
  })
})

describe('AppIssueSourceCard — switching connections', () => {
  it("drops the old tracker's content fields and starts from title and body", async () => {
    const OTHER_CONN = { id: 'c-9', provider: 'other', providerConfig: {}, hasSecret: false }
    renderCard({
      connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'],
      requirementContentFields: ['customfield_10020'], defectContentFields: ['customfield_10020'],
    }, [CONN, OTHER_CONN])
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect((await screen.findAllByText(/customfield_10020/)).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByLabelText('Issue-tracker connection'))
    const option = (await screen.findAllByRole('option')).find((o) => (o.textContent ?? '').startsWith('Other Tracker'))!
    fireEvent.mouseDown(option.querySelector('button')!)
    await waitFor(() => expect(screen.queryByText(/customfield_10020/)).toBeNull())
  })
})

describe('AppIssueSourceCard — sorting by label', () => {
  const OTHER_CONN = { id: 'c-9', provider: 'other', providerConfig: {}, hasSecret: false }
  const LABEL_BINDING = {
    connectionId: 'c-9', projectKeys: ['acme/web', 'acme/api'], classificationScheme: 'label',
    requirementLabelIds: ['L1'], defectLabelIds: ['L2', 'L3'],
    labelNames: { L1: 'enhancement', L2: 'bug', L3: 'regression' }, missingLabelIds: ['L3'],
  }

  it('lists the mapped labels by name and warns about one no repository has', async () => {
    renderCard(LABEL_BINDING, [OTHER_CONN])
    expect(await screen.findByText(/The label “regression” isn’t in either repository any more\./)).toBeInTheDocument()
    expect(screen.getByText(/Issues that had it aren’t being sorted as defects\. Choose another label in the issue settings\./)).toBeInTheDocument()
    expect(screen.getByText(/enhancement/)).toBeInTheDocument()
    expect(screen.getByText(/bug, regression/)).toBeInTheDocument()
  })

  it('shows a skipped issue as Skipped, with its reason', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [{ externalId: '430', displayKey: 'acme/web#430', projectId: 'p', projectKey: 'acme/web', type: { id: '', name: '' }, labels: [{ id: 'L1', name: 'enhancement' }, { id: 'L2', name: 'bug' }], status: 'open', summary: 'Gift wrap', revisionToken: 'r', updatedAt: '' }],
      nextCursor: undefined,
    })
    api.importIssueSourceIssues.mockResolvedValue({ results: [{ externalId: '430', result: 'enqueued' }] })
    api.getIssueSourceImportStatus.mockResolvedValue([
      { externalId: '430', status: 'sent', importResult: 'skipped', skipReason: 'has both a requirement label and a defect label', attempts: 1, updatedAt: '' },
    ])
    renderCard({ ...LABEL_BINDING, missingLabelIds: [] }, [OTHER_CONN])
    fireEvent.click(await screen.findByLabelText('Select acme/web#430'))
    fireEvent.click(screen.getByRole('button', { name: /Import selected/ }))
    expect(await screen.findByText('Skipped')).toBeInTheDocument()
    expect(screen.getByText('Has both a requirement label and a defect label')).toBeInTheDocument()
    expect(api.importIssueSourceIssues.mock.calls[0][1][0]).toMatchObject({ issueLabelIds: ['L1', 'L2'] })
  })
})

describe('AppIssueSourceCard — GitHub failure messages', () => {
  const GH = {
    provider: 'gh', displayName: 'GitHub', logoKey: 'github', projectNoun: 'repository', issueTypeNoun: 'label',
    capabilities: { inboundIssues: true }, classificationScheme: 'label', credentialSchema: [], pagination: 'cursor',
  }
  const GH_CONN = { id: 'c-gh', provider: 'gh', providerConfig: {}, hasSecret: false }
  const failed = (messageKey: string, subject?: string) => ({
    connectionId: 'c-gh', projectKeys: ['1'], classificationScheme: 'label', requirementLabelIds: ['R'],
    syncEnabled: true, lastSyncError: { at: new Date().toISOString(), messageKey, ...(subject ? { subject } : {}) },
  })
  beforeEach(() => trackers.listProviders.mockResolvedValue([GH]))

  it('names the account an uninstalled App was on, and links to the fix', async () => {
    renderCard(failed('app_not_installed', 'acme-co'), [GH_CONN])
    expect(await screen.findByText(/The GitHub App isn’t installed on acme-co any more\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Install it again in Workspace Settings' })).toHaveAttribute('href', SETTINGS_URL)
  })

  it('shows a rate limit as a pause, with the time sync starts again', async () => {
    const retryAt = new Date(Date.now() + 30 * 60_000)
    renderCard({ ...failed('rate_limited'), lastSyncError: { at: new Date().toISOString(), messageKey: 'rate_limited', retryAt: retryAt.toISOString() } }, [GH_CONN])
    const when = retryAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    expect(await screen.findByText(/Last sync paused/)).toBeInTheDocument()
    expect(screen.getByText(/GitHub asked OttoTester to slow down\. Sync starts again after/).textContent).toContain(`after ${when}.`)
    expect(screen.queryByText(/Last sync failed/)).toBeNull()
  })

    it('names the repository the App can no longer see', async () => {
    renderCard(failed('project_not_visible', 'acme-co/checkout'), [GH_CONN])
    expect(await screen.findByText(/OttoTester can no longer see acme-co\/checkout\. Check the GitHub App’s repository access, or remove it from this app\./)).toBeInTheDocument()
  })

  describe('on a connection that signs in with a personal token', () => {
    const BOTH = {
      ...GH, connectionName: 'GitHub Issues', credentialSource: 'workspace-github-app',
      credentialSchema: [{ key: 'token', label: 'Personal token', secret: true }],
    }
    const TOKEN_CONN = { ...GH_CONN, hasSecret: true, signIn: 'token' }
    beforeEach(() => trackers.listProviders.mockResolvedValue([BOTH]))

    it('a refused sign-in says the token stopped working, and where to replace it', async () => {
      renderCard(failed('sign_in_rejected'), [TOKEN_CONN])
      expect(await screen.findByText(/The personal token for GitHub Issues stopped working\./)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Replace the token in Workspace Settings' })).toHaveAttribute('href', SETTINGS_URL)
    })

    it("a hidden repository points at the token's access, not the App's", async () => {
      renderCard(failed('project_not_visible', 'acme-co/checkout'), [TOKEN_CONN])
      expect(await screen.findByText(/Check the personal token’s repository access/)).toBeInTheDocument()
      expect(screen.queryByText(/GitHub App’s/)).toBeNull()
    })

    it('an App connection on the same tracker keeps the App wording and names no field', async () => {
      renderCard(failed('sign_in_rejected'), [{ ...GH_CONN, signIn: 'app' }])
      expect(await screen.findByText(/GitHub rejected the sign-in\./)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Check the connection in Workspace Settings' })).toBeInTheDocument()
      expect(screen.queryByText(/personal token/i)).toBeNull()
    })
  })
})

describe('AppIssueSourceCard — GitHub Issues', () => {
  const GH = {
    provider: 'github', displayName: 'GitHub', connectionName: 'GitHub Issues', logoKey: 'github',
    projectNoun: 'repository', issueTypeNoun: 'label', filterLanguage: 'github-search',
    credentialSource: 'workspace-github-app', strictFieldPrefix: 'section:',
    capabilities: { inboundIssues: true }, classificationScheme: 'label', credentialSchema: [], pagination: 'cursor',
  }
  const GH_CONN = { id: 'c-gh', provider: 'github', providerConfig: { account: 'acme-co' }, hasSecret: false }
  const BASE = [{ id: 'summary', name: 'Title' }, { id: 'description', name: 'Body' }]
  const AC = { id: 'section:acceptance criteria', name: 'Acceptance criteria' }
  const STEPS = { id: 'section:steps to reproduce', name: 'Steps to reproduce' }

  beforeEach(() => {
    trackers.listProviders.mockResolvedValue([GH])
    api.getIssueSourceProjects.mockResolvedValue([
      { id: '101', key: '101', name: 'acme-co/storefront' },
      { id: '102', key: '102', name: 'acme-co/checkout' },
    ])
    api.getIssueSourceIssueTypes.mockResolvedValue([
      { id: 'L1', name: 'enhancement', color: 'a2eeef' },
      { id: 'L2', name: 'bug', color: 'd73a4a' },
      { id: 'L3', name: 'user-story', color: '0e8a16' },
    ])
    // Headings come from each selected repository's issues.
    api.getIssueSourceFields.mockImplementation(async (_app: string, _conn: string, keys: string[] = []) => [
      ...BASE,
      ...(keys.includes('101') ? [AC] : []),
      ...(keys.includes('102') ? [STEPS] : []),
    ])
  })

  it('B · picks repositories by name, suggests enhancement and bug, and lists only mapped labels', async () => {
    api.updateIntegrations.mockResolvedValue({ bindings: { github: null, slack: null, issueSource: null } })
    renderCard(null, [GH_CONN])
    expect(await screen.findByText('GitHub Issues')).toBeInTheDocument()
    expect(screen.getByText('acme-co')).toBeInTheDocument()
    expect(screen.getByText('Repositories')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'acme-co/storefront' }))

    expect(await screen.findByText('Which labels are requirements vs defects?')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Remove enhancement' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove bug' })).toBeInTheDocument()
    // Only mapped labels have a row, and a row has no Ignore.
    expect(screen.queryByRole('button', { name: 'Remove user-story' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ignore' })).toBeNull()
    expect(screen.getByText('Add a label… (search acme-co/storefront)')).toBeInTheDocument()
    expect(screen.getByText(/“enhancement” and “bug” are suggested when the repositories have them\./)).toBeInTheDocument()

    // Search the labels and add one; take bug back out.
    fireEvent.click(screen.getByLabelText('Add a label'))
    fireEvent.change(await screen.findByPlaceholderText('Search labels…'), { target: { value: 'user' } })
    const option = (await screen.findAllByRole('option')).find((o) => (o.textContent ?? '').includes('user-story'))!
    fireEvent.mouseDown(option.querySelector('button')!)
    expect(await screen.findByRole('button', { name: 'Remove user-story' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove bug' }))

    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(api.updateIntegrations).toHaveBeenCalled())
    const patch = api.updateIntegrations.mock.calls[0][1].issueSource
    expect(patch).toMatchObject({
      classificationScheme: 'label', projectKeys: ['101'], defectLabelIds: [],
      labelNames: { L1: 'enhancement', L3: 'user-story' },
    })
    expect([...patch.requirementLabelIds].sort()).toEqual(['L1', 'L3'])
    expect(patch).not.toHaveProperty('requirementIssueTypeIds')
  })

  it('B · offers the headings of the selected repositories, and keeps a saved one no issue has', async () => {
    renderCard({
      connectionId: 'c-gh', projectKeys: ['101', '102'], classificationScheme: 'label',
      requirementLabelIds: ['L1'], defectLabelIds: ['L9'], labelNames: { L1: 'enhancement', L9: 'regression' },
      requirementContentFields: ['section:acceptance criteria'],
      defectContentFields: ['section:steps to reproduce', 'section:expected behavior'],
      projectNames: { '101': 'acme-co/storefront', '102': 'acme-co/checkout' },
    }, [GH_CONN])
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await waitFor(() => expect(api.getIssueSourceFields).toHaveBeenCalledWith('app-1', 'c-gh', ['101', '102']))
    expect(await screen.findByText('Expected behavior')).toBeInTheDocument()
    expect(screen.getAllByText('· not seen in recent issues')).toHaveLength(1)
    expect(screen.getByText('Steps to reproduce')).toBeInTheDocument()
    expect(screen.getByText(/Fields are the/)).toHaveTextContent(
      'Fields are the ## headings found in each repository’s recent issues, plus Title and Body.',
    )
    // A saved label no repository has stays, with a note; nothing is suggested.
    expect(await screen.findByText('Not found in either selected repository. It was renamed or deleted on GitHub.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove bug' })).toBeNull()

    // Dropping a repository asks again, and its heading is no longer seen.
    fireEvent.click(screen.getByRole('button', { name: 'acme-co/checkout' }))
    await waitFor(() => expect(api.getIssueSourceFields).toHaveBeenLastCalledWith('app-1', 'c-gh', ['101']))
    await waitFor(() => expect(screen.getAllByText('· not seen in recent issues')).toHaveLength(2))
  })

  it('C · the saved card and its issue list', async () => {
    const binding = {
      connectionId: 'c-gh', projectKeys: ['101', '102'], classificationScheme: 'label',
      requirementLabelIds: ['L1'], defectLabelIds: ['L2'], labelNames: { L1: 'enhancement', L2: 'bug' },
      projectNames: { '101': 'acme-co/storefront', '102': 'acme-co/checkout' },
    }
    const issue = (externalId: string, displayKey: string, summary: string, extra: Record<string, unknown>) => ({
      externalId, displayKey, projectId: '101', projectKey: '101', type: { id: '', name: '' }, labels: [],
      status: 'Open', summary, revisionToken: 'r', updatedAt: '', readHandle: `101/${externalId}`, ...extra,
    })
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        issue('412', 'acme-co/storefront#412', 'Save the cart', { sortedAs: 'requirement', labels: [{ id: 'L1', name: 'enhancement' }] }),
        issue('88', 'acme-co/checkout#88', 'Promo code clears', { sortedAs: 'defect', labels: [{ id: 'L2', name: 'bug' }] }),
        issue('430', 'acme-co/storefront#430', 'Gift wrap', { sortedAs: 'conflict', labels: [{ id: 'L1', name: 'enhancement' }, { id: 'L2', name: 'bug' }] }),
        issue('377', 'acme-co/storefront#377', 'Wishlist sharing', { sortedAs: 'requirement', labels: [{ id: 'L1', name: 'enhancement' }], status: 'Closed · not planned', notPlanned: true }),
      ],
      nextCursor: undefined,
    })
    // Imports done earlier show when the list loads.
    api.getIssueSourceImportStatus.mockResolvedValue([
      { externalId: '88', status: 'sent', importResult: 'imported', emptySectionFieldIds: ['section:steps to reproduce'], attempts: 1, updatedAt: '' },
    ])
    api.importIssueSourceIssues.mockResolvedValue({ results: [{ externalId: '412', result: 'enqueued' }] })
    renderCard(binding, [GH_CONN])

    expect(await screen.findByText('GitHub Issues')).toBeInTheDocument()
    // Repository names, never their numbers.
    expect(screen.getAllByText('acme-co/storefront').length).toBeGreaterThan(0)
    expect(screen.queryByText('101')).toBeNull()
    expect(await screen.findByRole('columnheader', { name: 'Sorted as' })).toBeInTheDocument()
    expect(screen.getByText('Both labels')).toBeInTheDocument()
    expect(screen.getByText('Closed · not planned')).toBeInTheDocument()
    expect(screen.getByText('Left out of coverage')).toBeInTheDocument()
    expect(await screen.findByText('No “Steps to reproduce” section, so no tests suggested')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'All repositories' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'acme-co/checkout' })).toBeInTheDocument()

    // The import sends the handle that survives a rename.
    fireEvent.click(screen.getByLabelText('Select acme-co/storefront#412'))
    fireEvent.click(screen.getByRole('button', { name: /Import selected/ }))
    await waitFor(() => expect(api.importIssueSourceIssues.mock.calls[0][1][0]).toMatchObject({ readHandle: '101/412' }))
  })
})

describe('AppIssueSourceCard — opened from the Proposed tab', () => {
  const BOUND = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
    requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
  }
  function renderForDrawer(props: Record<string, unknown> = {}, binding: unknown = BOUND, connections: unknown[] = [CONN]) {
    return render(
      <MemoryRouter>
        <AppIssueSourceCard
          appId="app-1"
          initialBinding={binding as never}
          connections={connections as never}
          settingsUrl={SETTINGS_URL}
          startEditing
          showIssueList={false}
          {...props}
        />
      </MemoryRouter>,
      { wrapper: queryClientWrapper() },
    )
  }

  it('opens on the form for a linked app, with the saved projects picked', async () => {
    renderForDrawer()
    expect(await screen.findByRole('button', { name: /PROJ/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('reports Cancel instead of going back to the summary', async () => {
    const onCancel = vi.fn()
    renderForDrawer({ onCancel })
    await screen.findByRole('button', { name: /PROJ/ })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('leaves out its own issue list after a save', async () => {
    api.updateIntegrations.mockResolvedValue({ bindings: { github: null, slack: null, issueSource: BOUND } })
    const onBindingChange = vi.fn()
    renderForDrawer({ onBindingChange })
    await screen.findByText('Story')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(onBindingChange).toHaveBeenCalledWith(BOUND))
    expect(screen.queryByText('Issues in this app')).toBeNull()
    expect(api.browseIssueSourceIssues).not.toHaveBeenCalled()
  })

  it('starts the form over on a connection that still exists when the saved one was deleted', async () => {
    const other = { ...CONN, id: 'c-2' }
    renderForDrawer({}, { ...BOUND, scopeFilter: 'labels = old' }, [other])
    await screen.findByRole('button', { name: /PROJ/ })
    expect(api.getIssueSourceProjects).toHaveBeenCalledWith('app-1', 'c-2')
    // Nothing from the deleted connection carries over, so its projects
    // can't be saved against this one.
    expect(screen.getByRole('button', { name: /PROJ/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(api.getIssueSourceIssueTypes).not.toHaveBeenCalled()
  })

  it('starts the form over when Edit is pressed on a binding whose connection was deleted', async () => {
    const other = { ...CONN, id: 'c-2' }
    renderCard({ ...BOUND, connectionId: 'c-gone' }, [other])
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await screen.findByRole('button', { name: /PROJ/ })
    expect(api.getIssueSourceProjects).toHaveBeenCalledWith('app-1', 'c-2')
    expect(screen.getByRole('button', { name: /PROJ/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  })

  it('still shows its own list, and Cancel goes back to the summary, without the new options', async () => {
    renderCard(BOUND)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByText('Issues in this app')).toBeInTheDocument()
  })
})

describe('BoundSummary', () => {
  it('leaves out Edit and Remove when given no handlers', async () => {
    render(
      <MemoryRouter>
        <BoundSummary
          binding={{ connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'], issueTypeNames: { '10': 'Story' } } as never}
          connection={CONN as never}
          descriptor={JIRA as never}
          settingsUrl={SETTINGS_URL}
        />
      </MemoryRouter>,
    )
    expect(screen.getByText(/Requirements:/).parentElement?.textContent).toContain('Story')
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })
})

describe('IssueSourceBrowser — with no issues to show', () => {
  function renderBrowser(emptyMessage?: string) {
    return render(
      <MemoryRouter>
        <IssueSourceBrowser appId="app-1" projectKeys={['PROJ']} emptyMessage={emptyMessage} />
      </MemoryRouter>,
      { wrapper: queryClientWrapper() },
    )
  }

  it("shows today's message when the caller gives none", async () => {
    renderBrowser()
    expect(await screen.findByText(
      'No classified issues yet. Map at least one requirement or defect type above to see issues here.',
    )).toBeInTheDocument()
  })

  it("shows the caller's message instead, when given", async () => {
    renderBrowser('Nothing here yet.')
    expect(await screen.findByText('Nothing here yet.')).toBeInTheDocument()
    expect(screen.queryByText(/No classified issues yet/)).toBeNull()
  })
})

const row = (externalId: string, displayKey: string, summary = displayKey) => ({
  externalId, displayKey, projectId: 'p-1', projectKey: 'PROJ', type: { id: '10', name: 'Story' },
  status: 'Closed', summary, revisionToken: 'rev', updatedAt: '2026-11-01',
})
const importStatus = (externalId: string, status: string) => ({ externalId, status, attempts: 0, updatedAt: '' })

function renderBrowser(props: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter>
      <IssueSourceBrowser appId="app-1" projectKeys={['PROJ']} {...props} />
    </MemoryRouter>,
    { wrapper: queryClientWrapper() },
  )
}

describe('IssueSourceBrowser — searching', () => {
  const box = () => screen.getByRole('textbox', { name: 'Search issues by number or title' })
  const searchesFor = (text: string) =>
    api.browseIssueSourceIssues.mock.calls.filter((c) => (c[1] as { text?: string }).text === text).length

  it('searches once, half a second after typing stops, with what was typed', async () => {
    renderBrowser()
    await waitFor(() => expect(api.browseIssueSourceIssues).toHaveBeenCalledTimes(1))
    for (const t of ['p', 'pr', 'pro']) fireEvent.change(box(), { target: { value: t } })
    await waitFor(() => expect(searchesFor('pro')).toBe(1))
    expect(searchesFor('p') + searchesFor('pr')).toBe(0)
    expect(api.browseIssueSourceIssues.mock.calls.at(-1)![1]).toMatchObject({ text: 'pro', limit: 25 })
  })

  it('says a searched-for number is not in play, in the words the caller gives', async () => {
    renderBrowser()
    fireEvent.change(box(), { target: { value: '#7' } })
    expect(await screen.findByText('No issue #7 is in play for this app. The filter above or its labels leave it out.')).toBeInTheDocument()
  })

  it("uses the Proposed tab's own reason, where no filter sits above the list", async () => {
    renderBrowser({ whyLeftOut: "This app's issue filter or its labels leave it out." })
    fireEvent.change(box(), { target: { value: '7' } })
    expect(await screen.findByText("No issue #7 is in play for this app. This app's issue filter or its labels leave it out.")).toBeInTheDocument()
  })

  it('treats text shaped like a key as words unless its project is one the app reads', async () => {
    renderBrowser()
    fireEvent.change(box(), { target: { value: 'UTF-8' } })
    expect(await screen.findByText('No issues in play have “UTF-8” in the title.')).toBeInTheDocument()
    fireEvent.change(box(), { target: { value: 'proj-12' } })
    expect(await screen.findByText('No issue PROJ-12 is in play for this app. The filter above or its labels leave it out.')).toBeInTheDocument()
  })

  it('marks only the words the server searched, which stops at 20', async () => {
    // Twenty filler words, then one word that is in the title. The server
    // keeps the first 20, so the 21st was never searched and must not be
    // marked as if it were.
    const words = Array.from({ length: 20 }, (_, i) => `w${i}`)
    api.browseIssueSourceIssues.mockImplementation(async () => ({
      issues: [row('80', 'PROJ-80', 'w0 checkout coupon')],
      nextCursor: undefined,
    }))
    renderBrowser()
    fireEvent.change(box(), { target: { value: [...words, 'checkout'].join(' ') } })
    expect(await screen.findByText('w0', { selector: 'mark' })).toBeInTheDocument()
    expect(screen.queryByText('checkout', { selector: 'mark' })).toBeNull()
  })

  it('says when no title has the words', async () => {
    renderBrowser()
    fireEvent.change(box(), { target: { value: 'checkout coupon' } })
    expect(await screen.findByText('No issues in play have “checkout coupon” in the title.')).toBeInTheDocument()
  })

  it('keeps picks across searches, names the ones not shown, and imports them all', async () => {
    api.browseIssueSourceIssues.mockImplementation(async (_app: string, opts: { text?: string }) => ({
      issues: opts.text === 'proposed'
        ? [row('76', 'PROJ-76', 'Proposed tab counts archived tests')]
        : [row('79', 'PROJ-79', 'Run Tests lists other suites')],
      nextCursor: undefined,
    }))
    api.importIssueSourceIssues.mockResolvedValue({ results: [] })
    renderBrowser()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PROJ-79' }))
    fireEvent.change(box(), { target: { value: 'proposed' } })
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PROJ-76' }))

    expect(screen.getByTestId('issue-picks')).toHaveTextContent('2 selected. 1 isn’t in this search: PROJ-79.')
    expect(screen.getByText('That’s every match.')).toBeInTheDocument()
    // The words searched for are marked in the title.
    expect(screen.getByText('Proposed', { selector: 'mark' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Import selected (2)' }))
    await waitFor(() => expect(api.importIssueSourceIssues).toHaveBeenCalled())
    const sent = api.importIssueSourceIssues.mock.calls[0][1] as Array<{ externalId: string }>
    expect(sent.map((r) => r.externalId).sort()).toEqual(['76', '79'])
  })

  it('Clear drops every pick', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('79', 'PROJ-79')], nextCursor: undefined })
    renderBrowser()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PROJ-79' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByTestId('issue-picks')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import selected' })).toBeDisabled()
  })

  it('shows a busy tracker as a notice and keeps the picks', async () => {
    const { IssueSearchBusyError } = await import('@/lib/api')
    api.browseIssueSourceIssues.mockImplementation(async (_app: string, opts: { text?: string }) => {
      if (opts.text) throw new IssueSearchBusyError('GitHub limits how often OttoTester can search. Try again in a minute.')
      return { issues: [row('79', 'PROJ-79')], nextCursor: undefined }
    })
    renderBrowser()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PROJ-79' }))
    fireEvent.change(box(), { target: { value: 'runs page' } })
    expect(await screen.findByRole('status')).toHaveTextContent('GitHub limits how often OttoTester can search. Try again in a minute.')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import selected (1)' })).toBeEnabled()
  })

  it('goes back to the full list when the box is cleared', async () => {
    renderBrowser()
    fireEvent.change(box(), { target: { value: 'login' } })
    await waitFor(() => expect(searchesFor('login')).toBe(1))
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    await waitFor(() => expect((api.browseIssueSourceIssues.mock.calls.at(-1)![1] as { text?: string }).text).toBeUndefined())
  })
})

describe('IssueSourceBrowser — import statuses keep updating', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  it('shows a row as Imported when its issue finishes 20 minutes into the batch, then stops checking', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('100', 'PROJ-1')], nextCursor: undefined })
    api.importIssueSourceIssues.mockResolvedValue({ results: [{ externalId: '100', result: 'enqueued' }] })
    const startedAt = Date.now()
    api.getIssueSourceImportStatus.mockImplementation(async (_app: string, ids: string[]) =>
      api.importIssueSourceIssues.mock.calls.length === 0
        ? []
        : ids.map((id) => importStatus(id, Date.now() - startedAt >= 20 * 60_000 ? 'sent' : 'pending')))
    renderBrowser()
    await tick(0)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select PROJ-1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (1)' }))
    await tick(19 * 60_000)
    expect(screen.getByText('Queued')).toBeInTheDocument()
    await tick(60_000 + 15_000)
    expect(screen.getByText('● Imported')).toBeInTheDocument()
    const checks = api.getIssueSourceImportStatus.mock.calls.length
    await tick(5 * 60_000)
    expect(api.getIssueSourceImportStatus.mock.calls.length).toBe(checks)
  })

  it('keeps checking rows that were already Queued when the list opened', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('100', 'PROJ-1')], nextCursor: undefined })
    const openedAt = Date.now()
    api.getIssueSourceImportStatus.mockImplementation(async (_app: string, ids: string[]) =>
      ids.map((id) => importStatus(id, Date.now() - openedAt >= 3 * 60_000 ? 'sent' : 'pending')))
    renderBrowser()
    await tick(0)
    expect(screen.getByText('Queued')).toBeInTheDocument()
    await tick(3 * 60_000 + 15_000)
    expect(screen.getByText('● Imported')).toBeInTheDocument()
  })

  it('stops checking when the list closes', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('100', 'PROJ-1')], nextCursor: undefined })
    api.getIssueSourceImportStatus.mockImplementation(async (_app: string, ids: string[]) => ids.map((id) => importStatus(id, 'pending')))
    const { unmount } = renderBrowser()
    await tick(5_000)
    unmount()
    const checks = api.getIssueSourceImportStatus.mock.calls.length
    await tick(5 * 60_000)
    // At most the one check already waiting when the list closed.
    expect(api.getIssueSourceImportStatus.mock.calls.length).toBeLessThanOrEqual(checks + 1)
  })

  it('carries on after a check fails', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('100', 'PROJ-1')], nextCursor: undefined })
    let n = 0
    api.getIssueSourceImportStatus.mockImplementation(async (_app: string, ids: string[]) => {
      n++
      if (n === 2) throw new Error('offline')
      return ids.map((id) => importStatus(id, n >= 4 ? 'sent' : 'pending'))
    })
    renderBrowser()
    await tick(10_000)
    expect(screen.getByText('● Imported')).toBeInTheDocument()
  })
})

describe("IssueSourceBrowser — each Key opens the issue's page", () => {
  it('links a Key to the address the tracker gave, in a new tab, and leaves one without an address plain', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({
      issues: [
        { ...row('1', 'acme/web#3081'), url: 'https://github.com/acme/web/issues/3081' },
        { ...row('2', 'HR-2'), url: 'https://acme.atlassian.net/browse/HR-2' },
        row('3', 'PROJ-3'),
        { ...row('4', 'PROJ-4'), url: 'javascript:alert(1)' },
      ],
      nextCursor: undefined,
    })
    renderBrowser()
    const gh = await screen.findByRole('link', { name: /acme\/web#3081/ })
    expect(gh).toHaveAttribute('href', 'https://github.com/acme/web/issues/3081')
    expect(gh).toHaveAttribute('target', '_blank')
    expect(gh).toHaveAttribute('rel', 'noopener noreferrer')
    expect(gh).toHaveAttribute('title', 'Opens github.com/acme/web/issues/3081 in a new tab')
    expect(screen.getByRole('link', { name: /HR-2/ })).toHaveAttribute('href', 'https://acme.atlassian.net/browse/HR-2')
    // No address, or one that isn't a web address: plain text, not in link color.
    for (const key of ['PROJ-3', 'PROJ-4']) {
      expect(screen.queryByRole('link', { name: new RegExp(key) })).toBeNull()
      const cell = screen.getByRole('checkbox', { name: `Select ${key}` }).closest('tr')!.querySelectorAll('td')[1]!
      expect(cell).toHaveClass('text-foreground')
      expect(cell).not.toHaveClass('text-primary')
    }
  })
})

describe('IssueSourceBrowser — the Sorted as and Status filters', () => {
  const sortedAs = () => screen.getByRole('combobox', { name: 'Sorted as' })
  const status = () => screen.getByRole('combobox', { name: 'Status' })
  const lastAsk = () => api.browseIssueSourceIssues.mock.calls.at(-1)![1] as Record<string, unknown>

  it('start at All and send nothing, as before', async () => {
    renderBrowser()
    await waitFor(() => expect(api.browseIssueSourceIssues).toHaveBeenCalledTimes(1))
    expect(sortedAs()).toHaveValue('')
    expect(status()).toHaveValue('')
    expect(lastAsk()).not.toHaveProperty('sortedAs')
    expect(lastAsk()).not.toHaveProperty('state')
  })

  it('ask the server again from the top with each filter, together with the search, and keep them on Load more', async () => {
    api.browseIssueSourceIssues.mockImplementation(async (_app: string, opts: { cursor?: string }) => ({
      issues: opts.cursor ? [row('2', 'PROJ-2')] : [row('1', 'PROJ-1')],
      nextCursor: opts.cursor ? undefined : 'p2',
    }))
    renderBrowser()
    await screen.findByRole('checkbox', { name: 'Select PROJ-1' })
    fireEvent.change(sortedAs(), { target: { value: 'requirement' } })
    await waitFor(() => expect(lastAsk()).toMatchObject({ sortedAs: 'requirement' }))
    expect(lastAsk().cursor).toBeUndefined()
    fireEvent.change(status(), { target: { value: 'open' } })
    await waitFor(() => expect(lastAsk()).toMatchObject({ sortedAs: 'requirement', state: 'open' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search issues by number or title' }), { target: { value: 'installer' } })
    await waitFor(() => expect(lastAsk()).toMatchObject({ sortedAs: 'requirement', state: 'open', text: 'installer' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(lastAsk()).toMatchObject({ sortedAs: 'requirement', state: 'open', text: 'installer', cursor: 'p2' }))
    expect(await screen.findByRole('checkbox', { name: 'Select PROJ-2' })).toBeInTheDocument()
    expect(screen.getByText('That’s every match.')).toBeInTheDocument()
  })

  it('keep picks across a filter change, and Import selected counts them', async () => {
    api.browseIssueSourceIssues.mockImplementation(async (_app: string, opts: { sortedAs?: string }) => ({
      issues: opts.sortedAs === 'defect' ? [row('2', 'PROJ-2')] : [row('1', 'PROJ-1')],
      nextCursor: undefined,
    }))
    renderBrowser()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PROJ-1' }))
    fireEvent.change(sortedAs(), { target: { value: 'defect' } })
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select PROJ-2' }))
    expect(screen.getByTestId('issue-picks')).toHaveTextContent('2 selected. 1 isn’t shown: PROJ-1.')
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (2)' }))
    await waitFor(() => expect(api.importIssueSourceIssues).toHaveBeenCalled())
    const sent = api.importIssueSourceIssues.mock.calls[0][1] as Array<{ externalId: string }>
    expect(sent.map((r) => r.externalId).sort()).toEqual(['1', '2'])
  })

  it('name the filters that left the list empty, and point at the filters and the settings above', async () => {
    renderBrowser({ emptyMessage: 'Nothing here yet.' })
    fireEvent.change(sortedAs(), { target: { value: 'defect' } })
    fireEvent.change(status(), { target: { value: 'open' } })
    expect(await screen.findByText(
      "No open defects are in play for this app. Change the filters, or the app's issue settings above.",
    )).toBeInTheDocument()
    expect(screen.queryByText('Nothing here yet.')).toBeNull()
    fireEvent.change(status(), { target: { value: '' } })
    expect(await screen.findByText(
      "No defects are in play for this app. Change the filters, or the app's issue settings above.",
    )).toBeInTheDocument()
    fireEvent.change(sortedAs(), { target: { value: '' } })
    fireEvent.change(status(), { target: { value: 'closed' } })
    expect(await screen.findByText(
      "No closed issues are in play for this app. Change the filters, or the app's issue settings above.",
    )).toBeInTheDocument()
    // Back on All: the caller's own message again.
    fireEvent.change(status(), { target: { value: '' } })
    expect(await screen.findByText('Nothing here yet.')).toBeInTheDocument()
  })

  it('name the search and the filters when both together match nothing', async () => {
    renderBrowser()
    fireEvent.change(sortedAs(), { target: { value: 'requirement' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Search issues by number or title' }), { target: { value: 'coupon' } })
    expect(await screen.findByText(
      "No requirements in play match “coupon”. Change the search, the filters, or the app's issue settings above.",
    )).toBeInTheDocument()
  })
})

describe('IssueSourceBrowser — pages and late replies', () => {
  const box = () => screen.getByRole('textbox', { name: 'Search issues by number or title' })

  it('reads on past an empty page instead of saying nothing matched', async () => {
    api.browseIssueSourceIssues.mockImplementation(async (_app: string, opts: { text?: string; cursor?: string }) => {
      if (!opts.text) return { issues: [], nextCursor: undefined }
      // The first page's issues were all sorted out; the match is on the next.
      return opts.cursor === 'p2'
        ? { issues: [row('76', 'PROJ-76', 'Proposed tab counts archived tests')], nextCursor: undefined }
        : { issues: [], nextCursor: 'p2' }
    })
    renderBrowser()
    fireEvent.change(box(), { target: { value: 'proposed' } })
    expect(await screen.findByRole('checkbox', { name: 'Select PROJ-76' })).toBeInTheDocument()
    expect(screen.queryByText(/No issues in play have/)).toBeNull()
  })

  it('never says nothing matched while there are more pages to read', async () => {
    api.browseIssueSourceIssues.mockImplementation(async (_app: string, opts: { text?: string }) =>
      opts.text ? { issues: [], nextCursor: 'more' } : { issues: [], nextCursor: undefined })
    renderBrowser()
    fireEvent.change(box(), { target: { value: 'proposed' } })
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeInTheDocument()
    expect(screen.queryByText(/No issues in play have/)).toBeNull()
  })

  it('drops a reply to an older search that arrives after the newer one, even a failed one', async () => {
    let failOld: (e: Error) => void = () => {}
    api.browseIssueSourceIssues.mockImplementation((_app: string, opts: { text?: string }) => {
      if (opts.text === 'old') return new Promise((_resolve, reject) => { failOld = reject })
      if (opts.text === 'new') return Promise.resolve({ issues: [row('2', 'PROJ-2', 'new match')], nextCursor: undefined })
      return Promise.resolve({ issues: [], nextCursor: undefined })
    })
    renderBrowser()
    fireEvent.change(box(), { target: { value: 'old' } })
    await waitFor(() => expect(api.browseIssueSourceIssues.mock.calls.some((c) => (c[1] as { text?: string }).text === 'old')).toBe(true))
    fireEvent.change(box(), { target: { value: 'new' } })
    expect(await screen.findByRole('checkbox', { name: 'Select PROJ-2' })).toBeInTheDocument()
    await act(async () => { failOld(new Error('the issue tracker request failed')) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Select PROJ-2' })).toBeInTheDocument()
  })
})

describe('IssueSourceBrowser — a batch ends in every final status', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  it('shows Imported, Skipped and Failed as each finishes, then stops checking', async () => {
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('1', 'PROJ-1'), row('2', 'PROJ-2'), row('3', 'PROJ-3')], nextCursor: undefined })
    api.importIssueSourceIssues.mockResolvedValue({
      results: ['1', '2', '3'].map((externalId) => ({ externalId, result: 'enqueued' })),
    })
    const startedAt = Date.now()
    const after = (min: number) => Date.now() - startedAt >= min * 60_000
    api.getIssueSourceImportStatus.mockImplementation(async (_app: string, ids: string[]) => {
      if (api.importIssueSourceIssues.mock.calls.length === 0) return []
      return ids.map((id) => {
        if (id === '1') return importStatus(id, after(2) ? 'sent' : 'inFlight')
        if (id === '2') return after(4) ? { ...importStatus(id, 'sent'), importResult: 'skipped' } : importStatus(id, 'pending')
        return importStatus(id, after(6) ? 'dead' : 'pending')
      })
    })
    renderBrowser()
    await tick(0)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all issues' }))
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (3)' }))
    await tick(6 * 60_000 + 15_000)
    expect(screen.getByText('● Imported')).toBeInTheDocument()
    expect(screen.getByText('Skipped')).toBeInTheDocument()
    expect(screen.getByText('● Failed')).toBeInTheDocument()
    const checks = api.getIssueSourceImportStatus.mock.calls.length
    await tick(5 * 60_000)
    expect(api.getIssueSourceImportStatus.mock.calls.length).toBe(checks)
  })

  it('does not start checking again when a reply lands after the list closed', async () => {
    let answer: (v: unknown) => void = () => {}
    api.browseIssueSourceIssues.mockResolvedValue({ issues: [row('1', 'PROJ-1')], nextCursor: undefined })
    api.getIssueSourceImportStatus.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const { unmount } = renderBrowser()
    await tick(0)
    unmount()
    await act(async () => { answer([importStatus('1', 'pending')]) })
    const checks = api.getIssueSourceImportStatus.mock.calls.length
    await tick(5 * 60_000)
    expect(api.getIssueSourceImportStatus.mock.calls.length).toBe(checks)
  })
})

describe('AppIssueSourceCard — named Issues, and the repository picked once', () => {
  const SAVED = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
    requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], issueTypeNames: { '10': 'Story', '20': 'Bug' },
  }
  function renderSuggested(props: Record<string, unknown>, binding: unknown = null, connections: unknown[] = [CONN]) {
    return render(
      <MemoryRouter>
        <AppIssueSourceCard
          appId="app-1"
          initialBinding={binding as never}
          connections={connections as never}
          settingsUrl={SETTINGS_URL}
          suggestedProjectName="Platform"
          {...props}
        />
      </MemoryRouter>,
      { wrapper: queryClientWrapper() },
    )
  }
  const platform = () => screen.getByRole('button', { name: /Platform/ })
  const acme = () => screen.getByRole('button', { name: /Acme/ })

  it('is titled Issues with its job line and a soft Not linked status, and shows the tracker as its Connection', async () => {
    renderCard()
    expect(screen.getByRole('heading', { name: 'Issues' })).toBeInTheDocument()
    expect(screen.getByText('Reads this app’s issues so OttoTester can suggest tests from them.')).toBeInTheDocument()
    const status = screen.getByText('Not linked')
    expect(status).toHaveClass('rounded-full')
    expect(status).not.toHaveClass('bg-primary')
    expect(await screen.findByText('https://acme.atlassian.net')).toBeInTheDocument()
  })

  it('says Not connected, in amber, when the workspace has no tracker', () => {
    renderCard(null, [])
    expect(screen.getByText('Not connected')).toHaveClass('bg-amber-100')
  })

  it('shows an unselected project with a plus and a dashed border, and a selected one with a check', async () => {
    renderCard()
    await screen.findByRole('button', { name: /Acme/ })
    expect(acme()).toHaveAttribute('aria-pressed', 'false')
    expect(acme()).toHaveClass('border-dashed')
    expect(acme().querySelector('.lucide-plus')).not.toBeNull()
    fireEvent.click(acme())
    expect(acme()).toHaveAttribute('aria-pressed', 'true')
    expect(acme()).not.toHaveClass('border-dashed')
    expect(acme()).toHaveClass('border-primary')
    expect(acme().querySelector('.lucide-check')).not.toBeNull()
  })

  it('starts a new link on the suggested project, and Save turns on once its types load', async () => {
    renderSuggested({})
    await waitFor(() => expect(platform()).toHaveAttribute('aria-pressed', 'true'))
    expect(acme()).toHaveAttribute('aria-pressed', 'false')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(api.getIssueSourceIssueTypes).toHaveBeenCalledWith('app-1', 'c-1', ['PLAT'])
    // Nothing is saved until Save is pressed.
    expect(api.updateIntegrations).not.toHaveBeenCalled()
  })

  it('selects nothing when the suggested project is not in the list', async () => {
    renderSuggested({ suggestedProjectName: 'acme/elsewhere' })
    await screen.findByRole('button', { name: /Platform/ })
    expect(platform()).toHaveAttribute('aria-pressed', 'false')
    expect(acme()).toHaveAttribute('aria-pressed', 'false')
  })

  it('does not put the suggestion back after the admin clears it', async () => {
    renderSuggested({})
    await waitFor(() => expect(platform()).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.click(platform())
    await act(async () => { await Promise.resolve() })
    expect(platform()).toHaveAttribute('aria-pressed', 'false')
  })

  it('adds nothing to a saved link', async () => {
    renderSuggested({ startEditing: true }, SAVED)
    await waitFor(() => expect(acme()).toHaveAttribute('aria-pressed', 'true'))
    expect(platform()).toHaveAttribute('aria-pressed', 'false')
  })

  it('adds nothing when a saved link’s connection was removed, and still starts over with nothing carried across', async () => {
    const other = { ...CONN, id: 'c-2' }
    renderSuggested({ startEditing: true }, { ...SAVED, connectionId: 'c-gone' }, [other])
    await screen.findByRole('button', { name: /Platform/ })
    expect(api.getIssueSourceProjects).toHaveBeenCalledWith('app-1', 'c-2')
    expect(platform()).toHaveAttribute('aria-pressed', 'false')
    expect(acme()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  })
})
