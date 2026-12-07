/**
 * Import issues on the Proposed tab's Sources panel. The button is always
 * in the row beside Add link and Upload document. Until the app is linked
 * to an issue tracker it is grayed out, and its tip names the step still
 * missing. Pressing it then holds the tip open, so the tip's link can be
 * clicked. Once linked, it opens the issue list right under the buttons,
 * and the list starts closed every time Sources opens.
 *
 * Once linked, the open list has the app's issue settings above it, and
 * Change opens the Apps page's issue tracker card in a drawer.
 *
 * Renders the real Tests page, the real Sources panel, the real documents
 * section, and the real issue list, settings summary and card. Only the
 * server calls are stand-ins. `CandidatesSection` is a stand-in whose
 * Sources button mounts and unmounts the panel, the way the real one does.
 */
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { waitForLayerFocus } from '@/__tests__/popupLayer'
import { chooseOption, optionLabels, selectedValue } from '@/__tests__/chooseOption'

const integrations = vi.hoisted(() => ({ get: vi.fn() }))
const trackers = vi.hoisted(() => ({ listProviders: vi.fn() }))
// What the issue list and the card in the drawer ask the server.
const issueApi = vi.hoisted(() => ({
  browseIssueSourceIssues: vi.fn(),
  getIssueSourceImportStatus: vi.fn(),
  getIssueSourceProjects: vi.fn(),
  getIssueSourceFields: vi.fn(),
  getIssueSourceIssueTypes: vi.fn(),
  updateIntegrations: vi.fn(),
}))

// The page reads two permissions for the Copy Tests dialog's import.
vi.mock('@/hooks/useCanI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useCanI')>()),
  useCanIWorkspace: () => true,
}))
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('react-router-dom')),
  useNavigate: () => vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testPlansAPI: { getTestCases: vi.fn(async () => []) },
    testScriptsAPI: { list: vi.fn(async () => []) },
    testSuitesAPI: { getByAppAndVariant: vi.fn(async () => []) },
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    applicationsAPI: {
      ...(actual.applicationsAPI as Record<string, unknown>),
      getApp: vi.fn(async () => null),
      scriptedStatus: vi.fn(async () => ({ variantId: 'v-1', summary: { proposed: 0, planned: 0 }, uncountedTestIds: [] })),
      getIntegrations: integrations.get,
      listReferenceDocs: vi.fn(async () => []),
      ...issueApi,
    },
    issueTrackersAPI: { ...(actual.issueTrackersAPI as object), ...trackers },
  }
})

const context = vi.hoisted(() => ({
  workspaceId: 'ws-1',
  selectedAppId: 'app-1',
  selectedVariantId: 'v-1',
  selectedApp: { id: 'app-1', name: 'USPTO Patent Search', referenceDocs: [] },
  selectedVariant: { id: 'v-1', name: 'Staging' },
  allVariants: [{ id: 'v-1', name: 'Staging' }],
  setSelectedAppId: () => {},
  setSelectedVariantId: () => {},
  refreshApp: async () => null,
}))
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => context,
  useAppContextOptional: () => context,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/CandidatesSection', async () => {
  const { useState } = await import('react')
  return {
    // Like the real one: the panel is mounted only while Sources is open.
    CandidatesSection: ({ sourcesPanel }: { sourcesPanel?: import('react').ReactNode }) => {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen((v) => !v)}>Sources</button>
          {open && <div data-testid="sources">{sourcesPanel}</div>}
        </div>
      )
    },
  }
})
vi.mock('@/components/DocumentPartsReview', () => ({
  DocumentReviewQueue: () => null,
  DocumentPartsReview: () => null,
  documentPartsReviewKey: () => ['parts'],
}))
vi.mock('../components/TestDetail', () => ({ TestDetail: () => <div /> }))
vi.mock('../components/SuiteDetail', () => ({ SuiteDetail: () => <div /> }))

const TestsPage = (await import('../index')).default
const { invalidateTrackerDescriptors } = await import('@/hooks/useTrackerDescriptors')

const descriptor = (provider: string, displayName: string, projectNoun: string, issueTypeNoun: string, classificationScheme: string) => ({
  provider, displayName, logoKey: provider, projectNoun, issueTypeNoun, classificationScheme,
  capabilities: { inboundIssues: true }, credentialSchema: [], pagination: 'cursor',
})
const JIRA = descriptor('jira', 'Jira', 'project', 'issue type', 'issueType')
const GITHUB = descriptor('github', 'GitHub', 'repository', 'label', 'label')

const CONNECTION = { id: 'c-1', provider: 'jira', providerConfig: { baseUrl: 'https://acme.atlassian.net' }, hasSecret: true }
/** A saved link to the Jira connection, with Story as requirements and Bug
 * as defects. */
const linkTo = (projectKeys: string[], extra: Record<string, unknown> = {}) => ({
  connectionId: 'c-1',
  projectKeys,
  projectNames: { SRCH: 'Search', PLAT: 'Platform' },
  classificationScheme: 'issueType',
  requirementIssueTypeIds: ['10'],
  defectIssueTypeIds: ['20'],
  issueTypeNames: { '10': 'Story', '20': 'Bug' },
  requirementContentFields: ['summary', 'description'],
  defectContentFields: ['summary', 'description'],
  syncEnabled: false,
  ...extra,
})
function response(connections: unknown[], projectKeys?: string[], extra?: Record<string, unknown>) {
  return {
    bindings: { github: null, slack: null, issueSource: projectKeys ? linkTo(projectKeys, extra) : null },
    issueTracker: { connections },
  }
}
const issue = (n: number, projectKey: string) => ({
  externalId: String(100 + n), displayKey: `${projectKey}-${n}`, projectId: `p-${projectKey}`, projectKey,
  type: { id: '10', name: 'Story' }, status: 'To Do', summary: `Issue ${n}`, revisionToken: 'rev-1', updatedAt: '2026-11-01',
})

const SETTINGS_HREF = '/workspaces/ws-1/settings?tab=workspace.integrations'
const INTEGRATIONS_HREF = '/workspaces/ws-1/applications?app=app-1&tab=integrations'
const NO_CONNECTION_LINE = 'To import issues, first connect Jira or GitHub in Workspace Settings → Integrations.'
const NOT_LINKED_LINE = 'To import issues, link this app to your issue tracker in its Integrations section on the Apps page.'
const FAILED_LINE = "We couldn't load this app's integrations. Refresh the page to try again."
const REMOVED_LINE = "This app's issue tracker connection was removed. Pick another source."
/** An app linked to a connection the server says was removed. */
function removedResponse(connections: unknown[]) {
  const r = response(connections, ['SRCH'])
  return { ...r, bindings: { ...r.bindings, issueSourceConnectionRemoved: true } }
}

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

async function openSources() {
  render(
    <MemoryRouter initialEntries={['/?stage=proposed']}>
      <TestsPage />
    </MemoryRouter>,
    { wrapper: queryClientWrapper() },
  )
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Sources' }))
  await settle()
}
const importButton = () => screen.getByRole('button', { name: 'Import issues' })
const toggleSources = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sources' }))
  await settle()
}
const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

const tip = () => screen.queryByRole('tooltip')
/** The popover a press on the grayed button opens, for a tip with a link. */
const popover = () => screen.queryByRole('dialog', { name: 'More about this' })
/** Point at Import issues and return what its tip says. */
const hoverImport = async () => {
  await userEvent.hover(importButton())
  return tip()
}
const greyed = (el: HTMLElement) => expect(el).toHaveAttribute('aria-disabled', 'true')
/** The open issue list, found by its heading. */
const issueList = () => screen.queryByRole('heading', { name: 'Issues in this app' })

beforeEach(() => {
  integrations.get.mockReset()
  invalidateTrackerDescriptors()
  trackers.listProviders.mockReset().mockResolvedValue([JIRA, GITHUB])
  issueApi.browseIssueSourceIssues.mockReset().mockResolvedValue({ issues: [], nextCursor: undefined })
  issueApi.getIssueSourceImportStatus.mockReset().mockResolvedValue([])
  issueApi.getIssueSourceProjects.mockReset().mockResolvedValue([
    { id: '1', key: 'SRCH', name: 'Search' },
    { id: '2', key: 'PLAT', name: 'Platform' },
  ])
  issueApi.getIssueSourceFields.mockReset().mockResolvedValue([
    { id: 'summary', name: 'Summary' },
    { id: 'description', name: 'Description' },
  ])
  issueApi.getIssueSourceIssueTypes.mockReset().mockResolvedValue([
    { id: '10', name: 'Story' },
    { id: '20', name: 'Bug' },
  ])
  issueApi.updateIntegrations.mockReset()
})

describe('Sources panel — Import issues before a tracker is linked', () => {
  it('shows Add link, Upload document and Import issues in that order, grayed out with no tip while loading', async () => {
    integrations.get.mockReturnValue(new Promise(() => {}))
    await openSources()
    const names = screen.getAllByRole('button').map((b) => b.textContent)
    const order = ['Add link', 'Upload document', 'Import issues'].map((n) => names.indexOf(n))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    greyed(importButton())
    expect(await hoverImport()).toBeNull()
    // Pressing it while loading does nothing either.
    fireEvent.click(importButton())
    expect(tip()).toBeNull()
    expect(issueList()).toBeNull()
  })

  it('names the trackers in its tip, with a link to Workspace Settings, when the workspace has none connected', async () => {
    integrations.get.mockResolvedValue(response([]))
    await openSources()
    greyed(importButton())
    // Nothing under the buttons: the reason is in the tip.
    expect(screen.queryByText(/To import issues/)).toBeNull()
    expect((await hoverImport())?.textContent).toBe(`${NO_CONNECTION_LINE} Open Workspace Settings`)
    expect(screen.getByRole('link', { name: 'Open Workspace Settings' })).toHaveAttribute('href', SETTINGS_HREF)
  })

  it("links to the app's Integrations section when a tracker is connected but the app isn't linked", async () => {
    integrations.get.mockResolvedValue(response([CONNECTION]))
    await openSources()
    greyed(importButton())
    expect(screen.queryByText(/To import issues/)).toBeNull()
    expect((await hoverImport())?.textContent).toBe(`${NOT_LINKED_LINE} Open Integrations`)
    expect(screen.getByRole('link', { name: 'Open Integrations' })).toHaveAttribute('href', INTEGRATIONS_HREF)
  })

  it('treats a saved link with no projects as not linked', async () => {
    integrations.get.mockResolvedValue(response([CONNECTION], []))
    await openSources()
    greyed(importButton())
    expect((await hoverImport())?.textContent).toContain(NOT_LINKED_LINE)
  })

  it('says loading failed, and nothing about setting up, when the integrations cannot be read', async () => {
    integrations.get.mockRejectedValue(new Error('Failed to load integrations'))
    await openSources()
    greyed(importButton())
    expect((await hoverImport())?.textContent).toBe(FAILED_LINE)
    // No link in it, so it behaves as a plain tip: no clicks, and it closes
    // the moment the pointer leaves.
    expect(tip()).toHaveClass('pointer-events-none')
    await userEvent.unhover(importButton())
    expect(tip()).toBeNull()
  })

  it('reads a response missing its parts as a failed load', async () => {
    integrations.get.mockResolvedValue({})
    await openSources()
    expect((await hoverImport())?.textContent).toBe(FAILED_LINE)
  })

  it('reads an empty tracker list with no links part as a failed load, not as nothing connected', async () => {
    integrations.get.mockResolvedValue({ issueTracker: { connections: [] } })
    await openSources()
    expect((await hoverImport())?.textContent).toBe(FAILED_LINE)
  })

  it('says loading failed when the server could not list the trackers, even for a linked app', async () => {
    integrations.get.mockResolvedValue({
      ...response([], ['SRCH']),
      issueTracker: { connections: [], error: 'Unable to fetch the issue tracker list. Try again in a moment.' },
    })
    await openSources()
    greyed(importButton())
    expect((await hoverImport())?.textContent).toBe(FAILED_LINE)
  })

  it('says the connection was removed, with a link to Integrations, when the workspace has no connections left', async () => {
    integrations.get.mockResolvedValue(removedResponse([]))
    await openSources()
    greyed(importButton())
    expect((await hoverImport())?.textContent).toBe(`${REMOVED_LINE} Open Integrations`)
    // Nothing to import from: a press opens no issue list, only the tip's
    // text in a popover, where its link works.
    fireEvent.click(importButton())
    expect(issueList()).toBeNull()
    expect(within(popover()!).getByRole('link', { name: 'Open Integrations' })).toHaveAttribute('href', INTEGRATIONS_HREF)
  })

  it('says the connection was removed even when other connections survive', async () => {
    integrations.get.mockResolvedValue(removedResponse([CONNECTION]))
    await openSources()
    greyed(importButton())
    expect((await hoverImport())?.textContent).toBe(`${REMOVED_LINE} Open Integrations`)
    fireEvent.click(importButton())
    expect(issueList()).toBeNull()
  })

  it('says loading failed, not removed, when the tracker list could not be read', async () => {
    integrations.get.mockResolvedValue({
      ...removedResponse([]),
      issueTracker: { connections: [], error: 'Unable to fetch the issue tracker list. Try again in a moment.' },
    })
    await openSources()
    expect((await hoverImport())?.textContent).toBe(FAILED_LINE)
  })

  // A tip can't take clicks, so a press opens the tip's text in a popover,
  // where its link can be clicked or reached with Tab.
  it('opens the tip from the keyboard, and Enter opens it in a popover where Tab reaches the link', async () => {
    integrations.get.mockResolvedValue(response([]))
    await openSources()
    act(() => importButton().focus())
    // The tracker names load when the tip first opens.
    await settle()
    expect(tip()?.textContent).toContain(NO_CONNECTION_LINE)
    expect(importButton()).toHaveAccessibleDescription(tip()!.textContent!)
    await userEvent.keyboard('{Enter}')
    expect(popover()?.textContent).toContain(NO_CONNECTION_LINE)
    // The popover takes focus as it opens.
    await waitFor(() => expect(popover()!.contains(document.activeElement)).toBe(true))
    await userEvent.tab()
    expect(within(popover()!).getByRole('link', { name: 'Open Workspace Settings' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(popover()).toBeNull()
  })

  it('opens the tip in a popover when the grayed button is pressed, until a click elsewhere', async () => {
    integrations.get.mockResolvedValue(response([]))
    await openSources()
    await userEvent.click(importButton())
    expect(popover()?.textContent).toContain(NO_CONNECTION_LINE)
    // It opens nothing else.
    expect(issueList()).toBeNull()
    // A click on the popover's own text keeps it.
    await userEvent.click(within(popover()!).getByText(NO_CONNECTION_LINE, { exact: false }))
    expect(popover()).not.toBeNull()
    await userEvent.click(document.body)
    expect(popover()).toBeNull()
  })

  it('closes the popover on Esc, and a press opens it again', async () => {
    integrations.get.mockResolvedValue(response([CONNECTION]))
    await openSources()
    await userEvent.click(importButton())
    expect(popover()).not.toBeNull()
    await userEvent.keyboard('{Escape}')
    expect(popover()).toBeNull()
    await userEvent.click(importButton())
    expect(popover()).not.toBeNull()
  })

  it('links to Integrations from the popover', async () => {
    integrations.get.mockResolvedValue(response([CONNECTION]))
    await openSources()
    await userEvent.click(importButton())
    expect(within(popover()!).getByRole('link', { name: 'Open Integrations' })).toHaveAttribute('href', INTEGRATIONS_HREF)
  })
})

describe('Sources panel — Import issues with a tracker linked', () => {
  beforeEach(() => {
    integrations.get.mockResolvedValue(response([CONNECTION], ['SRCH']))
  })

  it('says what it does in its tip, and a press does not hold the tip', async () => {
    await openSources()
    expect(importButton()).not.toHaveAttribute('aria-disabled')
    expect((await hoverImport())?.textContent).toBe(
      'Pick issues from the tracker this app is linked to. Each one you import becomes a proposed test.',
    )
    fireEvent.click(importButton())
    await userEvent.unhover(importButton())
    expect(tip()).toBeNull()
  })

  it('opens the issue list under the buttons, and closes it again', async () => {
    await openSources()
    expect(importButton()).toHaveAttribute('aria-expanded', 'false')
    // Closed at first, and nowhere above the buttons either.
    expect(issueList()).toBeNull()
    expect(screen.queryByText(/To import issues/)).toBeNull()

    fireEvent.click(importButton())
    const list = issueList()!
    expect(list).toBeInTheDocument()
    // It lists the linked project.
    const picker = screen.getByLabelText('Filter by project')
    expect(optionLabels(picker)).toEqual(['All projects', 'Search'])
    expect(importButton()).toHaveAttribute('aria-expanded', 'true')
    expect(follows(importButton(), list)).toBe(true)
    // With no documents, the drop box waits for Upload document, and
    // then sits under the issue list.
    expect(screen.queryByText(/Drop files here/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Upload document' }))
    expect(follows(list, screen.getByText(/Drop files here/i))).toBe(true)

    fireEvent.click(importButton())
    expect(issueList()).toBeNull()
  })

  it('hides the empty drop box again when Sources is closed and opened again', async () => {
    await openSources()
    fireEvent.click(screen.getByRole('button', { name: 'Upload document' }))
    expect(screen.getByText(/Drop files here/i)).toBeInTheDocument()

    await toggleSources()
    await toggleSources()
    expect(screen.getByRole('button', { name: 'Upload document' })).toBeInTheDocument()
    expect(screen.queryByText(/Drop files here/i)).toBeNull()
  })

  it('starts closed each time Sources opens, even if it was open when Sources closed', async () => {
    await openSources()
    fireEvent.click(importButton())
    expect(issueList()).toBeInTheDocument()

    await toggleSources()
    expect(screen.queryByTestId('sources')).toBeNull()
    await toggleSources()
    expect(issueList()).toBeNull()
    expect(importButton()).toHaveAttribute('aria-expanded', 'false')
  })

  it('puts both quick filters back to All when the list is closed and opened again', async () => {
    await openSources()
    fireEvent.click(importButton())
    const sortedAs = () => screen.getByLabelText('Sorted as')
    const status = () => screen.getByLabelText('Status')
    await chooseOption(sortedAs(), 'defect')
    await chooseOption(status(), 'open')
    await waitFor(() => expect(issueApi.browseIssueSourceIssues.mock.calls.at(-1)![1]).toMatchObject({ sortedAs: 'defect', state: 'open' }))

    // Closed with its button, then opened again.
    fireEvent.click(importButton())
    fireEvent.click(importButton())
    expect(selectedValue(sortedAs())).toBe('')
    expect(selectedValue(status())).toBe('')
    await waitFor(() => expect(issueApi.browseIssueSourceIssues.mock.calls.at(-1)![1]).not.toHaveProperty('sortedAs'))

    // Closed with Sources, then opened again.
    await chooseOption(sortedAs(), 'requirement')
    await toggleSources()
    await toggleSources()
    fireEvent.click(importButton())
    expect(selectedValue(sortedAs())).toBe('')
    expect(selectedValue(status())).toBe('')
  })

  it('links each Key to its issue on the tracker', async () => {
    issueApi.browseIssueSourceIssues.mockResolvedValue({
      issues: [{ ...issue(2, 'SRCH'), url: 'https://acme.atlassian.net/browse/SRCH-2' }],
      nextCursor: undefined,
    })
    await openSources()
    fireEvent.click(importButton())
    const key = await screen.findByRole('link', { name: /SRCH-2/ })
    expect(key).toHaveAttribute('href', 'https://acme.atlassian.net/browse/SRCH-2')
    expect(key).toHaveAttribute('target', '_blank')
  })

  it('tells someone with no issues to show to choose them in the settings above, not on the Apps page', async () => {
    await openSources()
    fireEvent.click(importButton())
    expect(
      await screen.findByText(
        "No issues to import yet. To choose which issues count as requirements or defects, select Change in this app's issue settings above.",
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open Integrations' })).toBeNull()
  })
})

describe("Sources panel — the app's issue settings above the list", () => {
  const settingsBox = () => screen.getByRole('region', { name: "This app's issue settings" })
  const drawer = () => screen.queryByRole('dialog', { name: 'Issue settings for this app' })
  const syncSwitch = () => within(drawer()!).getByRole('switch', { name: 'Keep in sync automatically' })
  /** Open the drawer, and wait for its form to finish loading. */
  async function openDrawer() {
    fireEvent.click(within(settingsBox()).getByRole('button', { name: 'Change' }))
    await waitFor(() => expect(within(drawer()!).getByRole('button', { name: 'Save changes' })).toBeEnabled())
    // The drawer moves focus into itself on opening; keys pressed before
    // that land on the page instead.
    await waitForLayerFocus(drawer)
  }
  /** Open the list with two issues, pick the first, and narrow the list to
   * one project. */
  async function openListAndPick() {
    issueApi.browseIssueSourceIssues.mockResolvedValue({ issues: [issue(1, 'SRCH'), issue(2, 'PLAT')], nextCursor: undefined })
    await openSources()
    fireEvent.click(importButton())
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select SRCH-1' }))
    await chooseOption(screen.getByLabelText('Filter by project'), 'SRCH')
    await settle()
    // The closed list hands focus back to its button a frame later. A
    // drawer opened before then has that late hand-back pull focus out.
    await act(async () => {
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
    })
    expect(screen.getByText('1 selected.')).toBeInTheDocument()
  }

  beforeEach(() => {
    integrations.get.mockResolvedValue(response([CONNECTION], ['SRCH', 'PLAT'], { scopeFilter: 'labels != duplicate' }))
  })

  it("shows the settings above the list in the Apps page card's words, with Change and no Edit or Remove", async () => {
    await openSources()
    fireEvent.click(importButton())
    const box = settingsBox()
    expect(follows(box, issueList()!)).toBe(true)
    const text = box.textContent ?? ''
    expect(text).toContain('Connection')
    expect(text).toContain('Jira')
    expect(text).toContain('https://acme.atlassian.net')
    expect(within(box).getByText('Search')).toBeInTheDocument()
    expect(within(box).getByText('Platform')).toBeInTheDocument()
    expect(text).toContain('Requirements: Story')
    expect(text).toContain('Defects: Bug')
    expect(text).toContain('Filter: labels != duplicate')
    expect(text).toContain('Automatic sync: off')
    expect(within(box).getByRole('button', { name: 'Change' })).toBeInTheDocument()
    expect(within(box).queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(within(box).queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it("opens the issue tracker card's form in a drawer on Change, without the card's own list", async () => {
    await openSources()
    fireEvent.click(importButton())
    expect(drawer()).toBeNull()
    await openDrawer()
    const panel = drawer()!
    expect(within(panel).getByRole('heading', { name: 'Issue settings' })).toBeInTheDocument()
    expect(panel.textContent).toContain('Which issues USPTO Patent Search reads')
    expect(within(panel).getByRole('heading', { name: 'Issues' })).toBeInTheDocument()
    // The form, opened on the saved settings.
    expect(within(panel).getByRole('button', { name: /SRCH/ })).toHaveAttribute('aria-pressed', 'true')
    expect(within(panel).getByRole('button', { name: /PLAT/ })).toHaveAttribute('aria-pressed', 'true')
    expect(within(panel).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    // Not the summary, and not the card's own issue list.
    expect(within(panel).queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(within(panel).queryByRole('heading', { name: 'Issues in this app' })).toBeNull()
    // The one list is the card's, on the page behind the drawer, which the
    // open drawer hides from screen readers.
    expect(screen.getAllByRole('heading', { name: 'Issues in this app', hidden: true })).toHaveLength(1)
  })

  it('saves, closes, shows the new settings, and starts the list fresh with no picks and all projects', async () => {
    await openListAndPick()
    const loadsBefore = issueApi.browseIssueSourceIssues.mock.calls.length
    issueApi.updateIntegrations.mockResolvedValue({
      bindings: { github: null, slack: null, issueSource: linkTo(['SRCH', 'PLAT'], { scopeFilter: 'labels != duplicate', syncEnabled: true }) },
    })

    await openDrawer()
    fireEvent.click(syncSwitch())
    fireEvent.click(within(drawer()!).getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(drawer()).toBeNull())
    expect(issueApi.updateIntegrations).toHaveBeenCalledWith('app-1', {
      issueSource: expect.objectContaining({ connectionId: 'c-1', projectKeys: ['SRCH', 'PLAT'], syncEnabled: true }),
    })
    expect(settingsBox().textContent).toContain('Automatic sync: on · not run yet')
    // The list loaded again, from the top, for every project.
    await waitFor(() => expect(issueApi.browseIssueSourceIssues.mock.calls.length).toBeGreaterThan(loadsBefore))
    expect(issueApi.browseIssueSourceIssues).toHaveBeenLastCalledWith('app-1', expect.objectContaining({ projectKey: undefined, cursor: undefined }))
    expect(selectedValue(screen.getByLabelText('Filter by project'))).toBe('')
    expect(await screen.findByRole('checkbox', { name: 'Select SRCH-1' })).not.toBeChecked()
    expect(screen.queryByText('1 selected.')).toBeNull()
  })

  it('closes on Cancel with nothing saved, and opens on the saved settings next time', async () => {
    await openListAndPick()
    await openDrawer()
    fireEvent.click(syncSwitch())
    expect(syncSwitch()).toBeChecked()
    fireEvent.click(within(drawer()!).getByRole('button', { name: 'Cancel' }))

    expect(drawer()).toBeNull()
    expect(issueApi.updateIntegrations).not.toHaveBeenCalled()
    expect(settingsBox().textContent).toContain('Automatic sync: off')
    // The list is as it was.
    expect(screen.getByText('1 selected.')).toBeInTheDocument()
    expect(selectedValue(screen.getByLabelText('Filter by project'))).toBe('SRCH')
    // The closed drawer hands focus back a frame later. Opening it again
    // before then lets that late hand-back pull focus out of the new one.
    await act(async () => {
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
    })

    await openDrawer()
    expect(syncSwitch()).not.toBeChecked()
  })

  it('closes on Esc with nothing saved', async () => {
    await openSources()
    fireEvent.click(importButton())
    await openDrawer()
    await userEvent.keyboard('{Escape}')
    expect(drawer()).toBeNull()
    expect(issueApi.updateIntegrations).not.toHaveBeenCalled()
  })
})
