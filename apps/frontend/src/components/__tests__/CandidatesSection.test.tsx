/**
 * CandidatesSection — render coverage for the hints-UI-mirrored
 * two-panel layout.
 *
 *   - Loading / empty / populated branches.
 *   - "Suggest again" gated on the presence of reference docs.
 *   - List row rendering + select-on-click → right-panel detail.
 *   - Filter narrowing displayed via "Showing X of Y" line.
 *   - "Add manually" opens the edit dialog.
 *
 * The mutation paths (create, edit, archive, re-propose) are
 * covered transparently via the API client mock — the dialog +
 * action buttons live in the same component tree as the list and
 * the right-panel detail.
 */
import { cleanup, render as rtlRender, screen, within, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
// The section now calls useConfirm() (re-propose confirms), so it
// must render under a ConfirmProvider — same as it does in the real app.
import { ConfirmProvider } from '@/hooks/useConfirm'
// CandidatesSection now calls useToast() (re-propose success +
// failure paths), so it must render under a ToastProvider too.
import { ToastProvider } from '@/hooks/useToast'
import { chooseOptionAsUser, optionPairs, optionValues, selectButtons, selectedLabel, selectShowing } from '@/__tests__/chooseOption'

/** Wrap every render in a MemoryRouter — the section uses
 * `useNavigate` + `useParams` + `useSearchParams` for the Slice 4
 * cross-link to the Tests page. A `LocationCapture` helper
 * exposes the current URL via a module-scoped `capturedLocation`
 * ref so navigation assertions can read it without piping the
 * router context through to each test. Reset in `beforeEach`. */
let capturedLocation: { pathname: string; search: string } = { pathname: '/', search: '' }
function LocationCapture() {
  const loc = useLocation()
  capturedLocation = { pathname: loc.pathname, search: loc.search }
  return null
}

function render(ui: ReactElement) {
  // RTL's `wrapper` option applies to BOTH the initial render and
  // any `rerender` calls returned by it — so tests that mutate
  // props mid-test (refreshKey bumps, variant switches) still
  // re-mount under the same Router context.
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <ConfirmProvider>
        <ToastProvider>
        <MemoryRouter initialEntries={['/workspaces/ws-1/applications/app-1']}>
          <Routes>
            {/* `:workspaceId`, matching the real shell route in `App.tsx`.
                This used to say `:wsId`, which no production route ever
                declares — so every workspace-scoped link in this section
                resolved in tests and nowhere else. The wildcard catches
                both the initial mount and a post-navigate path so the
                section stays rendered through a same-test navigation. */}
            <Route path="/workspaces/:workspaceId/*" element={<><LocationCapture />{children}</>} />
            <Route path="*" element={<><LocationCapture />{children}</>} />
          </Routes>
        </MemoryRouter>
        </ToastProvider>
      </ConfirmProvider>
    ),
  })
}

/** A loaded status in which nothing has been built yet.
 *
 * Tests that tick a suggestion need this. An unknown status now blocks
 * the tick box, so rendering without one no longer means "nothing is
 * built" — it means "we could not check", which is exactly the state the
 * running app was stuck in before this. */
const NOTHING_BUILT_YET = {
  variantId: 'v-1',
  byCandidate: {} as Record<string, never>,
  linksByCandidate: {},
  summary: { total: 2, proposed: 2, planned: 0, scripted: 0, ready: 0 },
}

const apiState = vi.hoisted(() => ({
  listCandidates: vi.fn(),
  updateCandidate: vi.fn(),
  // Creating tests IS a run, so the section resolves the
  // variant's default generation template and triggers with it.
  listRunTemplates: vi.fn(),
  triggerRun: vi.fn(),
  deleteAllCandidates: vi.fn(),
  // Empty unless a test sets trackers, so most tests see none, as before.
  listProviders: vi.fn(async () => [] as unknown[]),
}))

/** The section builds absolute jumps with `useWorkspacePath`, which
 * reads the active workspace from app context rather than a route param.
 * Supplying it here is what lets the destination assertions check a real
 * workspace path instead of the helper's `__no-workspace__` sentinel. */
vi.mock('@/hooks/useAppContext', () => ({
  useAppContextOptional: () => ({ workspaceId: 'ws-1' }),
  useAppContext: () => ({ workspaceId: 'ws-1' }),
}))

// The reader's profile zone, fixed so the hover stamp doesn't depend on
// the test machine's own zone.
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'America/Los_Angeles' }))

vi.mock('@/lib/api', () => ({
  applicationsAPI: {
    listCandidates: apiState.listCandidates,
    createCandidate: vi.fn(),
    updateCandidate: apiState.updateCandidate,
    deleteCandidate: vi.fn(),
    reproposeForDoc: vi.fn(),
    reproposeAll: vi.fn(),
    deleteAllCandidates: apiState.deleteAllCandidates,
  },
  runTemplatesAPI: { listForVariant: apiState.listRunTemplates },
  triggerRun: apiState.triggerRun,
  // The real class is a plain Error subclass; a local one keeps the mock
  // self-contained, and the section only checks `instanceof`.
  CandidateInUseError: class CandidateInUseError extends Error {},
  // The cap comes from the server now, not a constant.
  runLimitsAPI: { get: async () => ({ maxTestCasesPerRun: 5 }) },
  issueTrackersAPI: { listProviders: apiState.listProviders },
}))

/** Create Tests now opens the run settings instead of a confirm.
 * Stubbed here so these tests stay about the section's own behavior:
 * which run is started, with which picks, and what the page is told.
 * The dialog's own behavior is covered in its test file. */
const openedSettings = vi.hoisted(() => ({
  props: null as null | {
    pickedFromCandidates?: { count: number }
    launch?: (settings?: Record<string, unknown>) => unknown
    onClose?: () => void
  },
}))

vi.mock('../TestAuthoringTemplateDialog', () => ({
  TestAuthoringTemplateDialog: (props: Record<string, unknown>) => {
    openedSettings.props = props as typeof openedSettings.props
    return <div data-testid="run-settings">run settings</div>
  },
}))

/** Press Run in the stubbed settings, the way the real footer would. */
async function startFromSettings(settings?: Record<string, unknown>) {
  await waitFor(() => expect(openedSettings.props).not.toBeNull())
  await openedSettings.props!.launch!(settings)
}

const { CandidatesSection } = await import('../CandidatesSection.js')

function makeCandidate(over: Partial<{ _id: string; name: string; description: string; tags: string[]; active: boolean; source: string; intent: string; priority: string; referenceDocId: string | null; wasOrphaned: boolean; missingFromSourceAt: string; linkedProvider: string; linkedConnectionId: string; linkedExternalId: string; linkedDisplayKey: string; sourcePartId: string; createdAt: string; updatedAt: string; writeProblem: { reason: string; steps: string[]; runId: string; at: string } }> = {}) {
  return {
    _id: over._id ?? 'c1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    referenceDocId: over.referenceDocId ?? 'd1',
    name: over.name ?? 'A named test',
    description: over.description ?? 'A described test',
    intent: over.intent,
    priority: over.priority,
    tags: (over.tags as never) ?? [],
    source: over.source ?? 'proposed',
    active: over.active ?? true,
    userEdited: false,
    wasOrphaned: over.wasOrphaned ?? false,
    missingFromSourceAt: over.missingFromSourceAt,
    linkedProvider: over.linkedProvider,
    linkedConnectionId: over.linkedConnectionId,
    linkedExternalId: over.linkedExternalId,
    linkedDisplayKey: over.linkedDisplayKey,
    sourcePartId: over.sourcePartId,
    writeProblem: over.writeProblem,
    contentHash: 'h',
    proposerVersion: 'propose-candidates@1',
    // Overridable — the timestamps drive the suggested-on stamp
    // and the Newest sort, so a test that needs two candidates of different
    // ages has to be able to say so. This factory assigns field by field
    // rather than spreading `over`, so anything not listed here is silently
    // dropped; that is what made the first version of those tests compare two
    // candidates created in the same millisecond.
    createdAt: over.createdAt ?? new Date().toISOString(),
    updatedAt: over.updatedAt ?? new Date().toISOString(),
  }
}

beforeEach(() => {
  apiState.listCandidates.mockReset().mockResolvedValue([])
  // Default: the variant has a usable default generation template, which is
  // the ordinary case. Tests that care about the no-template state override.
  apiState.listRunTemplates.mockReset().mockResolvedValue([
    { id: 'tpl-gen', kind: 'generation', isDefault: true },
  ])
  apiState.triggerRun.mockReset().mockResolvedValue({ runId: 'run-1' })
  apiState.updateCandidate.mockReset().mockResolvedValue(makeCandidate())
  capturedLocation = { pathname: '/', search: '' }
})

/** A status snapshot for the row badges and the summary line. */
function makeStatus(over: Partial<{
  variantId: string
  summary: { total: number; proposed: number; planned: number; scripted: number; ready: number }
  uncountedTestIds: string[]
}> = {}) {
  return {
    variantId: over.variantId ?? 'v-1',
    byCandidate: {} as Record<string, never>,
    linksByCandidate: {},
    summary: over.summary ?? { total: 37, proposed: 28, planned: 0, scripted: 0, ready: 9 },
    uncountedTestIds: over.uncountedTestIds ?? [],
  }
}

/** The opened test's "Couldn't be written" box, found by its closing advice. */
function problemBox(): HTMLElement {
  return screen.getByText('Change the steps to match what the app does, then select this test and create it again.').parentElement!
}

/** The proposed-test totals the bar reads, from the one coverage
 * response. Defaults to 9 of 37, the shape from the mockup. */
function makeTotals(over: Partial<{ total: number; scripted: number; scriptedPct: number }> = {}) {
  return {
    total: over.total ?? 37,
    scripted: over.scripted ?? 9,
    passing: 9,
    scriptedPct: over.scriptedPct ?? 24,
    passingPct: 24,
  }
}

describe('CandidatesSection — coverage bar reads the one coverage response', () => {
  it('shows scripted + ready over all active suggestions, from the coverage totals', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeStatus()}
        proposedTests={makeTotals()}
      />,
    )
    await screen.findByText('Alpha')
    const bar = await screen.findByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '24')
    expect(bar.getAttribute('aria-label')).toMatch(/^Scripted: 9 of 37 proposed tests have a test script in Production \(24%\)$/)
    // The toolbar label, not the status filter's option of the same name.
    expect(screen.getByText('Scripted', { selector: 'span' })).toBeInTheDocument()
    expect(screen.getByText('9 of 37')).toBeInTheDocument()
    expect(screen.getByText('24%')).toBeInTheDocument()
  })

  it('hides the bar until the coverage for this variant is in', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-2"
        scriptedStatus={makeStatus({ variantId: 'v-1' })}
      />,
    )
    await screen.findByText('Alpha')
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('hides the bar when the active corpus is empty even if archived rows are listed', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'archived1', name: 'ArchivedOnly', active: false }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeStatus({
          summary: { total: 0, proposed: 0, planned: 0, scripted: 0, ready: 0 },
        })}
        proposedTests={makeTotals({ total: 0, scripted: 0, scriptedPct: 0 })}
      />,
    )
    await screen.findByText(/No tests match these filters/i)
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('moves with the variant: new totals and a new snapshot redraw the bar and the line together', async () => {
    apiState.listCandidates.mockResolvedValue([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    const variants = [{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]
    const { rerender } = render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={variants} selectedVariantId="v-1" scriptedStatus={makeStatus({ variantId: 'v-1' })}
        proposedTests={makeTotals()} />,
    )
    await screen.findByText('9 of 37')
    rerender(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={variants} selectedVariantId="v-2"
        scriptedStatus={makeStatus({
          variantId: 'v-2',
          summary: { total: 37, proposed: 10, planned: 7, scripted: 5, ready: 15 },
        })}
        proposedTests={makeTotals({ scripted: 20, scriptedPct: 54 })} />,
    )
    expect(await screen.findByText('20 of 37')).toBeInTheDocument()
    expect(screen.getByText(/in Staging · 15 ready · 5 scripted · 7 planned · 10 proposed/)).toBeInTheDocument()
  })
})

describe('CandidatesSection — tests that count toward no suggestion', () => {
  it('says how many and offers Show them', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    const onShowUncounted = vi.fn()
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus({ uncountedTestIds: Array.from({ length: 24 }, (_, i) => `t-${i}`) })}
        onShowUncounted={onShowUncounted} />,
    )
    expect(await screen.findByText(/24 tests in Production don't count toward an active proposed test/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Show them' }))
    expect(onShowUncounted).toHaveBeenCalledTimes(1)
  })

  it('still says so, with Show them, when there are no active suggestions left', async () => {
    // The list panel (and its summary line) is not drawn without rows, so
    // the sentence has to stand on its own.
    apiState.listCandidates.mockResolvedValueOnce([])
    const onShowUncounted = vi.fn()
    render(
      <CandidatesSection appId="app-1" variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus({
          summary: { total: 0, proposed: 0, planned: 0, scripted: 0, ready: 0 },
          uncountedTestIds: ['t-1', 't-2', 't-3'],
        })}
        onShowUncounted={onShowUncounted} />,
    )
    expect(await screen.findByText(/3 tests in Production don't count toward an active proposed test/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Show them' }))
    expect(onShowUncounted).toHaveBeenCalledTimes(1)
  })

  it('is hidden when every test counts', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus({ uncountedTestIds: [] })} onShowUncounted={vi.fn()} />,
    )
    await screen.findByText('Alpha')
    expect(screen.queryByText(/don't count toward an active proposed test/)).toBeNull()
  })
})

describe('CandidatesSection — Restore and opening a suggestion from a test', () => {
  it('restores an archived suggestion and tells the page so the counts refresh', async () => {
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c-arch', name: 'Archived idea', active: false }),
    ])
    const onCandidatesMutated = vi.fn()
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus()} onCandidatesMutated={onCandidatesMutated}
        focusCandidateId="c-arch" onFocusCandidateHandled={vi.fn()} />,
    )
    // The archived suggestion is opened, widening the Active filter.
    const restore = await screen.findByRole('button', { name: /Restore/ })
    await userEvent.click(restore)
    await waitFor(() => expect(apiState.updateCandidate).toHaveBeenCalledWith('app-1', 'c-arch', { active: true }))
    await waitFor(() => expect(onCandidatesMutated).toHaveBeenCalled())
  })

  it('waits for the wider list before giving up on an archived suggestion', async () => {
    // The real server: the Active list leaves the archived suggestion out,
    // and the wider list arrives later. The request must survive the render
    // in between, where the old list is still on screen.
    let releaseWider!: (rows: unknown[]) => void
    apiState.listCandidates.mockImplementation(async (_app: string, opts: { includeInactive?: boolean }) =>
      opts.includeInactive
        ? new Promise(r => { releaseWider = r })
        : [makeCandidate({ _id: 'c1', name: 'Alpha' })],
    )
    const handled = vi.fn()
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus()} focusCandidateId="c-arch" onFocusCandidateHandled={handled} />,
    )
    await waitFor(() => expect(apiState.listCandidates).toHaveBeenCalledWith('app-1', { includeInactive: true }))
    expect(handled).not.toHaveBeenCalled()

    releaseWider([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c-arch', name: 'Archived idea', active: false }),
    ])
    expect(await screen.findByRole('button', { name: /Restore/ })).toBeInTheDocument()
    expect(handled).toHaveBeenCalledTimes(1)
  })

  it('opens the suggestion a test chip asked for, then reports it handled', async () => {
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Bravo', description: 'Bravo details here' }),
    ])
    const handled = vi.fn()
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus()} focusCandidateId="c2" onFocusCandidateHandled={handled} />,
    )
    await waitFor(() => expect(handled).toHaveBeenCalled())
    expect(await screen.findByRole('heading', { name: 'Bravo' })).toBeInTheDocument()
    // Active suggestions have no Restore button.
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull()
  })
})

describe('CandidatesSection — a link that opens a proposed test at a step', () => {
  it("points out that step on the test it opened, and only that one", async () => {
    const steps = [
      { perform: 'Search for "the"', expect: [{ kind: 'freeform', description: 'Three results show' }] },
      { perform: 'Go to page 2', expect: [{ kind: 'freeform', description: 'The sort holds' }] },
    ]
    apiState.listCandidates.mockResolvedValue([{ ...makeCandidate({ _id: 'c2', name: 'Bravo' }), steps }])
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1"
        scriptedStatus={makeStatus()} focusCandidateId="c2" onFocusCandidateHandled={vi.fn()} highlightStep={2} />,
    )
    const marked = await waitFor(() => {
      const el = document.querySelector('[aria-current="step"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    expect(marked.textContent).toContain('Go to page 2')
    expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(1)
  })
})

describe('CandidatesSection — empty state', () => {
  it('tells the operator to add a document here, not on another page', async () => {
    render(<CandidatesSection appId="app-1" />)
    expect(await screen.findByText(/Nothing proposed yet/i)).toBeInTheDocument()
    // The panel that adds documents now sits directly above,
    // so the hint points there instead of naming a tab on the Apps page it
    // could not link to.
    expect(screen.getByText(/Add a document above/i)).toBeInTheDocument()
    // And the agent's internal name is gone from an operator-facing string.
    expect(screen.queryByText(/candidate proposer/i)).toBeNull()
    expect(screen.queryByText(/Reference docs.{0,3} tab/i)).toBeNull()
  })

  it('hides "Suggest again" when the app has no reference docs', async () => {
    render(<CandidatesSection appId="app-1" />)
    await screen.findByText(/Nothing proposed yet/i)
    expect(screen.queryByRole('button', { name: /Suggest again/i })).toBeNull()
  })

  it('shows "Suggest again" when the app has reference docs (even if no candidates yet)', async () => {
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      />,
    )
    await screen.findByText(/Nothing proposed yet/i)
    expect(screen.getByRole('button', { name: /Suggest again/i })).toBeInTheDocument()
  })

  it('does not name the thing it lists — the tab above already did', async () => {
    // This section renders inside Tests -> Proposed. It used to open
    // with its own "Candidate tests" heading, which named the same
    // rows a second time in a second vocabulary: the tab said
    // Proposed, the heading said candidate, and the type said
    // CandidateTest. The code keeps its name; the screen picks one
    // word, and the tab owns it.
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'A' }),
      makeCandidate({ _id: 'c2', name: 'B' }),
    ])
    const { container } = render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('A')
    expect(container.textContent).not.toMatch(/candidate/i)
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
  })

  it('says a document was deleted rather than calling a row orphaned', async () => {
    // `orphaned` is on CLAUDE.md's banned list and shipped on two
    // badges here. It only renders for a row whose source document is
    // gone, which is why the sweep above cannot reach it — that state
    // has to be asked for.
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Survivor', wasOrphaned: true, referenceDocId: 'gone' }),
    ])
    const { container } = render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Survivor')
    expect(container.textContent).not.toMatch(/orphan/i)
    expect(screen.getAllByText(/document deleted/i).length).toBeGreaterThan(0)
  })
})

describe('CandidatesSection — inline priority / test-type editing', () => {
  it('changing the priority dropdown in the detail panel saves via updateCandidate', async () => {
    const user = userEvent.setup()
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'Login with MFA', intent: 'happy-path', priority: 'P1' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'auth-spec.docx' }]} />)
    await user.click(await screen.findByText('Login with MFA'))
    await chooseOptionAsUser(user, await screen.findByLabelText('Priority'), 'P0')
    await waitFor(() =>
      expect(apiState.updateCandidate).toHaveBeenCalledWith('app-1', 'c1', { priority: 'P0' }),
    )
  })

  it('choosing "not specified" for the test type clears it to null', async () => {
    const user = userEvent.setup()
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'Login with MFA', intent: 'happy-path', priority: 'P1' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'auth-spec.docx' }]} />)
    await user.click(await screen.findByText('Login with MFA'))
    // The empty-value option is the "— set type —" (not specified) entry.
    await chooseOptionAsUser(user, await screen.findByLabelText('Test type'), '')
    await waitFor(() =>
      expect(apiState.updateCandidate).toHaveBeenCalledWith('app-1', 'c1', { intent: null }),
    )
  })

  it('shows a legend explaining the P0–P3 priority bands', async () => {
    const user = userEvent.setup()
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'Login with MFA', intent: 'happy-path', priority: 'P1' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'auth-spec.docx' }]} />)
    await user.click(await screen.findByText('Login with MFA'))
    await user.hover(screen.getByRole('button', { name: /what the priority levels mean/i }))
    expect(await screen.findByText(/P0.*critical/)).toBeInTheDocument()
  })
})

describe('CandidatesSection — two-panel layout', () => {
  it('renders each candidate as a list row in the left panel', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Login with MFA', intent: 'happy-path' }),
      makeCandidate({ _id: 'c2', name: 'Logout flow' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'auth-spec.docx' }]} />)
    expect(await screen.findByText('Login with MFA')).toBeInTheDocument()
    expect(screen.getByText('Logout flow')).toBeInTheDocument()
    // Intent badge appears on the row with `intent` set (in the left-panel list
    // as well as the right-panel header).
    expect(screen.getAllByText('happy-path').length).toBeGreaterThan(0)
  })

  it('shows the "Showing X of Y" filter status line above the list (hints-UI pattern)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
      makeCandidate({ _id: 'c3', name: 'Gamma' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Alpha')
    expect(screen.getByText(/Showing 3 of 3/)).toBeInTheDocument()
  })

  it('narrows the visible list when a tag filter is applied + reflects the count', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha', tags: ['authentication'] }),
      makeCandidate({ _id: 'c2', name: 'Beta', tags: ['search'] }),
      makeCandidate({ _id: 'c3', name: 'Gamma', tags: ['create'] }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Alpha')
    // The tag filter is the drop-down with a tag among its options.
    const tagSelect = selectButtons().find(s => optionValues(s).includes('authentication'))!
    await chooseOptionAsUser(userEvent, tagSelect, 'search')
    expect(screen.getByText(/Showing 1 of 3/)).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).toBeNull()
    expect(screen.getByText('Beta')).toBeInTheDocument()
  })

  it('right panel shows the pick-a-test placeholder until a row is clicked', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Login with MFA' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Login with MFA')
    expect(screen.getByText(/Select a test to see its details/i)).toBeInTheDocument()
  })

  it('selecting a row populates the right-panel detail with the candidate body', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({
        _id: 'c1',
        name: 'Login with MFA',
        description: 'Verifies the MFA prompt appears after a correct password',
        intent: 'happy-path',
        tags: ['authentication'],
      }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'auth-spec.docx' }]} />)
    await screen.findByText('Login with MFA')
    // Click the list row — the right panel detail appears.
    await userEvent.click(screen.getByText('Login with MFA'))
    // Description appears in BOTH the list row preview AND the
    // detail panel. Asserting on the count = 2 proves the right
    // panel populated (without the click it would only be 1).
    expect(
      screen.getAllByText(/Verifies the MFA prompt appears after a correct password/),
    ).toHaveLength(2)
    // Provenance shows the reference-doc filename on the list row (the
    // provenance chip) AND in the detail panel's Source section,
    // so the filename appears more than once on screen.
    expect(screen.getAllByText(/auth-spec\.docx/).length).toBeGreaterThanOrEqual(2)
  })
})

describe('CandidatesSection — the requirement a proposed test covers', () => {
  const docs = [{
    id: 'd1', filename: 'spec.docx',
    parts: [{ id: 'p1', title: 'Boolean search', quote: 'Users can combine terms with AND and OR.' }],
  }]

  it('shows the requirement on the row, and its quote in the detail with a link to all its tests', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha', sourcePartId: 'p1' }),
      makeCandidate({ _id: 'c2', name: 'Bravo', sourcePartId: 'p1' }),
      makeCandidate({ _id: 'c3', name: 'Charlie' }),
    ])
    const onFilterByPart = vi.fn()
    render(<CandidatesSection appId="app-1" referenceDocs={docs} onFilterByPart={onFilterByPart} />)
    await screen.findByText('Alpha')
    expect(screen.getAllByTitle('Covers the requirement "Boolean search"')).toHaveLength(2)

    await userEvent.click(screen.getByText('Alpha'))
    expect(screen.getByText('Requirement: Boolean search')).toBeInTheDocument()
    expect(screen.getByText(/Users can combine terms with AND and OR\./)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'All 2 tests for it' }))
    expect(onFilterByPart).toHaveBeenCalledWith('d1', 'p1')
  })

  it('marks a proposed test that could not be written, shows why, and creates it again from the toolbar', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({
        _id: 'c1', name: 'Open a result',
        writeProblem: {
          reason: "OttoTester couldn't see one step working in the app, so it didn't save a test with guessed checks.",
          steps: ['Preview only shows a thumbnail; the Open text link opens the document.'],
          runId: 'run-1', at: new Date().toISOString(),
        },
      }),
      makeCandidate({ _id: 'c2', name: 'Fine one' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={docs} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={makeStatus()} />)
    await screen.findByText('Open a result')
    expect(screen.getAllByText("Couldn't be written")).toHaveLength(1)

    await userEvent.click(screen.getByText('Open a result'))
    expect(screen.getByText(/couldn't see one step working/)).toBeInTheDocument()
    expect(screen.getByText('Preview only shows a thumbnail; the Open text link opens the document.')).toBeInTheDocument()
    // The box offers Edit steps only; creating is the toolbar's job.
    expect(within(problemBox()).getByRole('button', { name: 'Edit steps' })).toBeInTheDocument()
    expect(within(problemBox()).queryByRole('button', { name: /Create/ })).toBeNull()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Open a result' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Create test' }))
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()
    expect(openedSettings.props?.pickedFromCandidates).toEqual({ count: 1 })
    await startFromSettings()
    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalledWith('tpl-gen', { pickedCandidateIds: ['c1'] }))
  })

  it("says why a test that could not be written can't be created yet", async () => {
    const problem = { reason: 'r', steps: [], runId: 'run-1', at: new Date().toISOString() }
    const built = { ...makeStatus(), byCandidate: { c1: 'planned' } as unknown as Record<string, never> }
    for (const [props, reason] of [
      [{ scriptedStatus: built }, 'This already has a test.'],
      [{ scriptedStatus: undefined }, "We couldn't check whether this already has a test."],
      [{ scriptedStatus: makeStatus(), writingCandidateIds: new Set(['c1']) }, 'We are writing this test now.'],
    ] as const) {
      apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Open a result', writeProblem: problem })])
      const view = render(<CandidatesSection appId="app-1" referenceDocs={docs} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" {...props} />)
      await userEvent.click(await screen.findByText('Open a result'))
      expect(within(problemBox()).getByRole('button', { name: 'Edit steps' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Create test' })).toBeNull()
      expect(screen.getByText(`Can't be created: ${reason}`)).toBeInTheDocument()
      view.unmount()
    }
  })

  it('shows no Requirement box for a test with no requirement', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c3', name: 'Charlie' })])
    render(<CandidatesSection appId="app-1" referenceDocs={docs} />)
    await userEvent.click(await screen.findByText('Charlie'))
    expect(screen.queryByText(/^Requirement:/)).toBeNull()
  })
})

describe('CandidatesSection — one Create, in the toolbar', () => {
  const variantProps = { variants: [{ id: 'v-1', name: 'Prod' }], selectedVariantId: 'v-1' }
  const hint = 'Select the tests you want to create, or use New Test on the Active tab to let OttoTester explore on its own.'
  const noSettings = 'No saved run settings for this variant yet, so there is nothing to run with.'

  it('shows Create grayed out with nothing selected, then Clear and Create, with no count, once something is', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    expect(screen.getByText(hint)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
    // "Create tests", never "Create 0 tests".
    expect(screen.getByRole('button', { name: 'Create tests' })).toBeDisabled()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha' }))
    // No "1 selected": the button already says how many it creates.
    expect(screen.queryByText('1 selected')).toBeNull()
    expect(screen.queryByText(hint)).toBeNull()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled()
    expect(await screen.findByRole('button', { name: 'Create test' })).toBeEnabled()

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByText(hint)).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select Alpha' })).not.toBeChecked()
  })

  it('shows no Create when there are no proposed tests', async () => {
    apiState.listCandidates.mockResolvedValueOnce([])
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await waitFor(() => expect(apiState.listCandidates).toHaveBeenCalled())
    expect(screen.queryByText(hint)).toBeNull()
    expect(screen.queryByRole('button', { name: /Create tests?$/ })).toBeNull()
  })

  it('says there are no saved run settings: in place of the hint, then beside the count', async () => {
    apiState.listRunTemplates.mockResolvedValue([])
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    expect(await screen.findByText(noSettings)).toBeInTheDocument()
    expect(screen.queryByText(hint)).toBeNull()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha' }))
    expect(screen.getByText(noSettings)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Create test' })).toBeDisabled()
  })

  it('opens a test without selecting it; the opened test has no Create of its own', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Bravo' }),
    ])
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await userEvent.click(await screen.findByText('Bravo'))
    expect(screen.getByRole('checkbox', { name: 'Select Bravo' })).not.toBeChecked()
    expect(screen.getByText(hint)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /delete permanently/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create test' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Create tests' })).toBeDisabled()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Bravo' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Create test' }))
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()
    expect(openedSettings.props?.pickedFromCandidates).toEqual({ count: 1 })
    await startFromSettings()
    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalledWith('tpl-gen', { pickedCandidateIds: ['c2'] }))
  })

  it("gives the first reason that applies, with the checkbox's reasons before missing settings", async () => {
    for (const [setup, reason] of [
      [{ active: false }, "It's archived. Restore it first."],
      [{ writing: true, noSettings: true }, 'We are writing this test now.'],
      [{ noSettings: true }, noSettings],
    ] as const) {
      apiState.listRunTemplates.mockResolvedValue(
        'noSettings' in setup ? [] : [{ id: 'tpl-gen', kind: 'generation', isDefault: true }],
      )
      apiState.listCandidates.mockResolvedValue([
        makeCandidate({ _id: 'c1', name: 'Alpha', active: 'active' in setup ? setup.active : true }),
      ])
      // Opened by focus, which widens the Active filter for an archived one.
      const view = render(
        <CandidatesSection
          appId="app-1"
          {...variantProps}
          scriptedStatus={makeStatus()}
          writingCandidateIds={'writing' in setup ? new Set(['c1']) : undefined}
          focusCandidateId="c1"
          onFocusCandidateHandled={vi.fn()}
        />,
      )
      expect(await screen.findByText(`Can't be created: ${reason}`)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Create test' })).toBeNull()
      view.unmount()
    }
  })

  it("keeps a blocked test's reason on screen while another action runs", async () => {
    const { applicationsAPI } = await import('@/lib/api')
    let finish!: () => void
    vi.mocked(applicationsAPI.deleteCandidate).mockReturnValueOnce(new Promise<void>(r => { finish = r }) as never)
    const built = { ...makeStatus(), byCandidate: { c1: 'planned' } as unknown as Record<string, never> }
    apiState.listCandidates.mockResolvedValue([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={built} />)
    await userEvent.click(await screen.findByText('Alpha'))
    expect(screen.getByText("Can't be created: This already has a test.")).toBeInTheDocument()

    await userEvent.click(screen.getByTitle('Archive'))
    await waitFor(() => expect(screen.getByTitle('Archive')).toBeDisabled())
    expect(screen.getByText("Can't be created: This already has a test.")).toBeInTheDocument()

    finish()
    await waitFor(() => expect(applicationsAPI.deleteCandidate).toHaveBeenCalled())
  })
})

describe('CandidatesSection — dynamic source filter + provenance', () => {
  it('renders a provenance chip on each row (reference-doc filename)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha', referenceDocId: 'd1' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'checkout-spec.pdf' }]}
      />,
    )
    await screen.findByText('Alpha')
    // The row provenance chip surfaces the source identifier (filename).
    expect(screen.getByText('checkout-spec.pdf')).toBeInTheDocument()
  })

  it('labels a hand-added candidate as "Added manually" on its provenance chip', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Manual one', source: 'user-created', referenceDocId: null }),
    ])
    render(<CandidatesSection appId="app-1" />)
    await screen.findByText('Manual one')
    expect(screen.getAllByText('Added manually').length).toBeGreaterThanOrEqual(1)
  })

  it('shows no raw "user" tag on a hand-added row; its provenance chip already says so', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Manual one', source: 'user-created', referenceDocId: null }),
    ])
    render(<CandidatesSection appId="app-1" />)
    await screen.findByText('Manual one')
    expect(screen.queryByText('user')).toBeNull()
  })

  it("names a suggestion's source in the detail header with the list's words, not the raw value", async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'FromDoc', source: 'proposed', referenceDocId: 'd1' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'checkout-spec.pdf' }]} />)
    await userEvent.click(await screen.findByText('FromDoc'))
    expect(await screen.findByText('Reference docs')).toBeInTheDocument()
    expect(screen.queryByText('proposed')).toBeNull()
  })

  it("names a suggestion from an issue by its tracker's display name in the detail header", async () => {
    // The trackers list is cached for the whole page, so this test sets its
    // own and clears it after, leaving the other tests with none.
    const { invalidateTrackerDescriptors } = await import('@/hooks/useTrackerDescriptors')
    invalidateTrackerDescriptors()
    apiState.listProviders.mockResolvedValueOnce([{ provider: 'jira', displayName: 'Jira Cloud' }])
    try {
      apiState.listCandidates.mockResolvedValueOnce([
        makeCandidate({ _id: 'c1', name: 'FromIssue', source: 'proposed', referenceDocId: null, linkedProvider: 'jira', linkedConnectionId: 'conn-1', linkedExternalId: '10041', linkedDisplayKey: 'SHOP-7' }),
      ])
      render(<CandidatesSection appId="app-1" />)
      await userEvent.click(await screen.findByText('FromIssue'))
      // The tracker's display name, which differs from its key, reaches the
      // detail header's tag through the trackers handed to the panel.
      await waitFor(() => expect(screen.getAllByText('Jira Cloud').length).toBeGreaterThanOrEqual(1))
      expect(screen.queryByText('proposed')).toBeNull()
    } finally {
      invalidateTrackerDescriptors()
    }
  })

  it('names a hand-added test "Added manually" in the detail, never "user-created" or "User-created"', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Manual one', source: 'user-created', referenceDocId: null }),
    ])
    render(<CandidatesSection appId="app-1" />)
    await userEvent.click(await screen.findByText('Manual one'))
    // The row's provenance chip, the detail header's tag and the detail's
    // provenance line all say it.
    await waitFor(() => expect(screen.getAllByText('Added manually').length).toBeGreaterThanOrEqual(3))
    expect(screen.queryByText(/user-created/i)).toBeNull()
  })

  it('shows source-filter chips only once more than one source is present, derived from the rows', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'FromDoc', source: 'proposed', referenceDocId: 'd1' }),
      makeCandidate({ _id: 'c2', name: 'ByHand', source: 'user-created', referenceDocId: null }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      />,
    )
    await screen.findByText('FromDoc')
    // Two sources present → the filter group + one chip per source.
    const group = screen.getByRole('radiogroup', { name: /Filter by source/i })
    expect(within(group).getByRole('radio', { name: /All sources/i })).toBeInTheDocument()
    expect(within(group).getByRole('radio', { name: /Reference docs/i })).toBeInTheDocument()
    expect(within(group).getByRole('radio', { name: /Added manually/i })).toBeInTheDocument()
  })

  it('hides the source filter when only one source is present (single option is noise)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'OnlyDoc', source: 'proposed', referenceDocId: 'd1' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      />,
    )
    await screen.findByText('OnlyDoc')
    expect(screen.queryByRole('radiogroup', { name: /Filter by source/i })).toBeNull()
  })

  it('narrows the list to the picked source chip', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'FromDoc', source: 'proposed', referenceDocId: 'd1' }),
      makeCandidate({ _id: 'c2', name: 'ByHand', source: 'user-created', referenceDocId: null }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      />,
    )
    await screen.findByText('FromDoc')
    const group = screen.getByRole('radiogroup', { name: /Filter by source/i })
    await userEvent.click(within(group).getByRole('radio', { name: /Added manually/i }))
    expect(screen.getByText('ByHand')).toBeInTheDocument()
    expect(screen.queryByText('FromDoc')).toBeNull()
    expect(screen.getByText(/Showing 1 of 2/)).toBeInTheDocument()
  })
})

describe('CandidatesSection — Add manually', () => {
  it('opens the edit dialog when "Add manually" is clicked', async () => {
    render(<CandidatesSection appId="app-1" />)
    await screen.findByText(/Nothing proposed yet/i)
    await userEvent.click(screen.getByRole('button', { name: /Add a Test manually/i }))
    expect(await screen.findByRole('heading', { name: /Add a test/i })).toBeInTheDocument()
  })
})

describe('CandidatesSection — refreshKey-driven re-fetch', () => {
  it('re-fetches the candidates list when refreshKey changes', async () => {
    // The parent (`Applications.tsx`) bumps `refreshKey` when one of
    // the app's reference docs transitions non-terminal → terminal —
    // signaling that fresh proposer output just landed. The section
    // must respond by re-calling `listCandidates` so the user sees
    // the new rows without a manual tab switch.
    apiState.listCandidates
      .mockResolvedValueOnce([makeCandidate({ _id: 'before', name: 'Before extraction' })])
      .mockResolvedValueOnce([
        makeCandidate({ _id: 'before', name: 'Before extraction' }),
        makeCandidate({ _id: 'after', name: 'After extraction' }),
      ])
    const { rerender } = render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.pdf' }]}
        refreshKey={0}
      />,
    )
    await screen.findByText('Before extraction')
    expect(apiState.listCandidates).toHaveBeenCalledTimes(1)

    // Parent bumps the key — a doc just transitioned to done.
    rerender(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.pdf' }]}
        refreshKey={1}
      />,
    )
    await screen.findByText('After extraction')
    expect(apiState.listCandidates).toHaveBeenCalledTimes(2)
  })

  it('does not re-fetch when refreshKey stays the same across re-renders', async () => {
    // Sanity: a parent re-render that happens to pass the same key
    // value should not trigger a redundant fetch. (The `useEffect`
    // dep machinery is doing the heavy lifting here; this test
    // pins the contract so a future refactor that drops the dep
    // and falls back to fetch-on-every-render is caught.)
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Stable' }),
    ])
    const { rerender } = render(
      <CandidatesSection appId="app-1" refreshKey={0} />,
    )
    await screen.findByText(/Nothing proposed yet|Stable/)
    const callsAfterMount = apiState.listCandidates.mock.calls.length

    rerender(<CandidatesSection appId="app-1" refreshKey={0} />)
    // Give React a tick; no new fetch should fire.
    await new Promise((r) => setTimeout(r, 0))
    expect(apiState.listCandidates.mock.calls.length).toBe(callsAfterMount)
  })
})

describe('CandidatesSection — single-candidate Delete with confirmation', () => {
  /** Helper: render the section, wait for a row, click it to populate
   * the right-panel detail. Returns once the Delete button is
   * present in the DOM. */
  async function renderAndSelect(name = 'Login with MFA') {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c-target', name }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      />,
    )
    await userEvent.click(await screen.findByText(name))
  }

  it('renders a destructive Delete button in the right-panel detail', async () => {
    await renderAndSelect()
    expect(
      screen.getByRole('button', { name: /delete permanently/i }),
    ).toBeInTheDocument()
  })

  it('opens the confirmation dialog with the candidate name in the body', async () => {
    await renderAndSelect('Logout flow')
    await userEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
    // The project's Dialog component renders content into a portal
    // but doesn't expose `role="dialog"`. Scope via the unique
    // dialog heading instead: walk up to its panel and run
    // `within` from there.
    const heading = await screen.findByRole('heading', { name: /Delete this test\?/i })
    const dialog = heading.closest('div[class*="rounded-lg"]') as HTMLElement
    expect(dialog).not.toBeNull()
    expect(within(dialog).getByText(/Logout flow/)).toBeInTheDocument()
    expect(within(dialog).getByText(/cannot be undone/i)).toBeInTheDocument()
  })

  it('Cancel closes the dialog WITHOUT calling the API', async () => {
    await renderAndSelect()
    await userEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
    await screen.findByRole('heading', { name: /Delete this test\?/i })

    await userEvent.click(screen.getByRole('button', { name: /^Cancel$/i }))

    // Dialog gone; no delete fired.
    expect(screen.queryByRole('heading', { name: /Delete this test\?/i })).toBeNull()
    expect(vi.mocked(apiState.listCandidates).mock.calls.length).toBeGreaterThanOrEqual(1) // mount fetch
    // The API client's delete should NEVER have been touched.
    const { applicationsAPI } = await import('@/lib/api')
    expect(vi.mocked(applicationsAPI.deleteCandidate)).not.toHaveBeenCalled()
  })

  it('Delete calls the API with hard=true and re-fetches the list', async () => {
    const { applicationsAPI } = await import('@/lib/api')
    vi.mocked(applicationsAPI.deleteCandidate).mockResolvedValueOnce(undefined)

    // renderAndSelect queues the mount-fetch's response; the post-
    // delete fetch falls through to `beforeEach`'s default `[]`.
    // Order matters because mockResolvedValueOnce is a queue: if we
    // queued the post-delete `[]` first, the mount would consume it
    // and the row we click on would never render.
    await renderAndSelect('Login with MFA')
    await userEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
    const heading = await screen.findByRole('heading', { name: /Delete this test\?/i })
    const dialog = heading.closest('div[class*="rounded-lg"]') as HTMLElement

    await userEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }))

    // The hard-delete flag is the load-bearing piece — without it the
    // backend defaults to soft delete (active:false) and the row
    // lives on under the Archived filter. Pin it.
    await waitFor(() => {
      expect(vi.mocked(applicationsAPI.deleteCandidate)).toHaveBeenCalledWith(
        'app-1',
        'c-target',
        { hard: true },
      )
    })
    // List re-fetched (1 mount + 1 post-delete).
    await waitFor(() => {
      expect(vi.mocked(apiState.listCandidates).mock.calls.length).toBeGreaterThanOrEqual(2)
    })
    // Dialog closed — the heading is gone from the DOM.
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: /Delete this test\?/i })).toBeNull()
    })
    // List is empty post-delete (mockResolvedValue default `[]`
    // from beforeEach) — the section drops into the first-time
    // empty state copy, which is the strongest signal that the
    // delete + refresh round-trip completed end-to-end.
    expect(await screen.findByText(/Nothing proposed yet/i)).toBeInTheDocument()
  })

  it('surfaces an error inline when the API call fails (no list refresh)', async () => {
    const { applicationsAPI } = await import('@/lib/api')
    vi.mocked(applicationsAPI.deleteCandidate).mockRejectedValueOnce(
      new Error('Forbidden: write permission required'),
    )

    await renderAndSelect('Sensitive flow')
    await userEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
    const heading = await screen.findByRole('heading', { name: /Delete this test\?/i })
    const dialog = heading.closest('div[class*="rounded-lg"]') as HTMLElement

    await userEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }))

    // The error shows as a `role="alert"` line in the dialog, which stays
    // open so the delete can be tried again. Shown on the page behind it,
    // a screen reader would not read it out: an open dialog hides the page.
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(/Forbidden: write permission required/)
    // List should NOT have been re-fetched after the failure — the
    // pre-delete state is still authoritative.
    expect(vi.mocked(apiState.listCandidates).mock.calls.length).toBe(1) // mount fetch only
  })

  it('stays open while the delete runs, so a late failure still shows in it', async () => {
    const { applicationsAPI } = await import('@/lib/api')
    let fail: (e: Error) => void = () => {}
    vi.mocked(applicationsAPI.deleteCandidate).mockReturnValueOnce(
      new Promise((_, reject) => { fail = reject }) as never,
    )

    await renderAndSelect('Sensitive flow')
    await userEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
    const heading = await screen.findByRole('heading', { name: /Delete this test\?/i })
    const dialog = heading.closest('div[class*="rounded-lg"]') as HTMLElement
    await userEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }))

    // While it runs, neither Cancel nor Escape closes the dialog.
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('heading', { name: /Delete this test\?/i })).toBeInTheDocument()

    await act(async () => { fail(new Error('Forbidden: write permission required')) })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Forbidden: write permission required/)
  })

  it('when tests were built from the suggestion, explains and offers Archive instead', async () => {
    const api = await import('@/lib/api')
    vi.mocked(api.applicationsAPI.deleteCandidate)
      .mockRejectedValueOnce(new api.CandidateInUseError('in use'))
      .mockResolvedValueOnce(undefined)

    await renderAndSelect('Search by number')
    await userEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
    const heading = await screen.findByRole('heading', { name: /Delete this test\?/i })
    await userEvent.click(within(heading.closest('div[class*="rounded-lg"]') as HTMLElement)
      .getByRole('button', { name: /^Delete$/i }))

    const refused = await screen.findByRole('heading', { name: /This proposed test can.t be deleted/i })
    const dialog = refused.closest('div[class*="rounded-lg"]') as HTMLElement
    expect(within(dialog).getByText(/Archive it instead, so its tests stay linked to it/i)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()

    await userEvent.click(within(dialog).getByRole('button', { name: /^Archive$/i }))
    // The second call is the ordinary archive: no `hard` option.
    await waitFor(() => expect(api.applicationsAPI.deleteCandidate).toHaveBeenLastCalledWith('app-1', 'c-target'))
  })

  it('Archive (soft) remains a separate action — Delete does NOT replace it', async () => {
    // Defensive: the design rule keeps both Archive and
    // Delete as distinct actions. Future refactors that consolidate
    // them should trip this test.
    await renderAndSelect()
    expect(screen.getByRole('button', { name: /^Archive$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /delete permanently/i })).toBeInTheDocument()
  })
})

describe('CandidatesSection — Slice 3+4 scripted-status badges + filter + summary + detail card', () => {
  // Helper builds a scripted-status snapshot in the 4-tier shape:
  // proposed/planned/scripted/ready.
  // Defaults to a 4-candidate variant with one per tier so the
  // badge/filter/summary tests all have a realistic baseline.
  // `linksByCandidate` defaults to empty (no detail-card rendered);
  // tests that need the card pass it explicitly.
  type Tier = 'proposed' | 'planned' | 'scripted' | 'ready'
  type Link = { testCaseId: string; testCaseName: string; testScriptId?: string; healthStatus?: string }
  function makeScriptedStatus(over: Partial<{
    variantId: string
    byCandidate: Record<string, Tier>
    linksByCandidate: Record<string, Link[]>
    summary: { total: number; proposed: number; planned: number; scripted: number; ready: number }
  }> = {}) {
    return {
      variantId: over.variantId ?? 'v-1',
      byCandidate: over.byCandidate ?? {
        c1: 'ready' as Tier,
        c2: 'scripted' as Tier,
        c3: 'planned' as Tier,
        c4: 'proposed' as Tier,
      },
      linksByCandidate: over.linksByCandidate ?? {},
      summary: over.summary ?? { total: 4, ready: 1, scripted: 1, planned: 1, proposed: 1 },
    }
  }

  it('renders the per-row tier badge next to the candidate name (all four tiers)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
      makeCandidate({ _id: 'c3', name: 'Gamma' }),
      makeCandidate({ _id: 'c4', name: 'Delta' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus()}
      />,
    )
    await screen.findByText('Alpha')
    // Scope to the badge's aria-label so the Status filter's
    // `<option>` elements (which carry the same visible text) don't
    // get counted. The "Scripted status: <tier>" label is unique to
    // the row badge.
    expect(screen.getByLabelText('Scripted status: Ready')).toBeInTheDocument()
    expect(screen.getByLabelText('Scripted status: Scripted')).toBeInTheDocument()
    expect(screen.getByLabelText('Scripted status: Planned')).toBeInTheDocument()
    expect(screen.getByLabelText('Scripted status: Proposed')).toBeInTheDocument()
  })

  it('suppresses tier badges during the cold-fetch window (snapshot variantId mismatch)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-2"
        scriptedStatus={makeScriptedStatus({ variantId: 'v-1', byCandidate: { c1: 'ready' } })}
      />,
    )
    await screen.findByText('Alpha')
    // Badge would carry an aria-label of "Scripted status: ..."; the
    // dropdown options don't. Asserting on the label scopes us to
    // the badge.
    expect(screen.queryByLabelText(/^Scripted status:/i)).toBeNull()
  })

  it('suppresses tier badges when no scripted-status snapshot is provided at all', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      />,
    )
    await screen.findByText('Alpha')
    expect(screen.queryByLabelText(/^Scripted status:/i)).toBeNull()
  })

  it('summary line names the selected variant + per-tier counts when the snapshot is current', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
      makeCandidate({ _id: 'c3', name: 'Gamma' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          variantId: 'v-1',
          summary: { total: 3, ready: 5, scripted: 2, planned: 3, proposed: 7 },
        })}
      />,
    )
    await screen.findByText('Alpha')
    const summary = screen.getByText(/Showing 3 of 3/i)
    expect(summary.textContent).toMatch(/in Dev/)
    expect(summary.textContent).toMatch(/5 ready/)
    expect(summary.textContent).toMatch(/2 scripted/)
    expect(summary.textContent).toMatch(/3 planned/)
    expect(summary.textContent).toMatch(/7 proposed/)
  })

  it('summary line falls back to bare "Showing X of Y" during the cold-fetch window', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-2"
        scriptedStatus={makeScriptedStatus({ variantId: 'v-1' })}
      />,
    )
    await screen.findByText('Alpha')
    const summary = screen.getByText(/Showing 1 of 1/i)
    expect(summary.textContent).not.toMatch(/in (Dev|Staging)/)
    expect(summary.textContent).not.toMatch(/ready|planned|proposed/)
  })

  it('the Status filter narrows the visible list to rows of the selected tier', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
      makeCandidate({ _id: 'c3', name: 'Gamma' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready', c2: 'scripted', c3: 'proposed' },
        })}
      />,
    )
    await screen.findByText('Alpha')
    const statusFilter = screen.getByLabelText(/Scripted-status filter/i)
    expect(statusFilter).toBeInTheDocument()

    await chooseOptionAsUser(userEvent, statusFilter, 'ready')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.queryByText('Beta')).toBeNull()
    expect(screen.queryByText('Gamma')).toBeNull()
    expect(screen.getByText(/Showing 1 of 3/i)).toBeInTheDocument()

    await chooseOptionAsUser(userEvent, statusFilter, 'proposed')
    expect(screen.getByText('Gamma')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).toBeNull()
    expect(screen.queryByText('Beta')).toBeNull()
    expect(screen.getByText(/Showing 1 of 3/i)).toBeInTheDocument()
  })

  it('the Status filter suppresses every row during the cold-fetch window rather than show a lying mix', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-2"
        scriptedStatus={makeScriptedStatus({ variantId: 'v-1', byCandidate: { c1: 'ready' } })}
      />,
    )
    await screen.findByText('Alpha')
    const statusFilter = screen.getByLabelText(/Scripted-status filter/i)
    await chooseOptionAsUser(userEvent, statusFilter, 'ready')
    expect(screen.queryByText('Alpha')).toBeNull()
    expect(screen.queryByText('Beta')).toBeNull()
  })

  it('a candidate with no entry in byCandidate falls back to "Proposed" (backfill miss path)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'unattributed', name: 'Backfill missed me' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready' },
        })}
      />,
    )
    await screen.findByText('Alpha')
    expect(screen.getByText('Backfill missed me')).toBeInTheDocument()
    expect(screen.getByLabelText('Scripted status: Ready')).toBeInTheDocument()
    expect(screen.getByLabelText('Scripted status: Proposed')).toBeInTheDocument()
  })

  // ── Review carve-outs ─────────────────────────
  // The scripted-status endpoint joins ACTIVE candidates only.
  // Defaulting archived rows to a tier would mis-label them; the
  // carve-outs below pin the conservative "tier is genuinely
  // unknown for archived rows" semantics + the selection-preservation
  // rule during the tier-filter cold-fetch window.

  // Helper to grab the Active/Inactive/All status filter — the
  // tests below toggle it to surface archived rows, and the Select
  // component renders a native <select> as a 'combobox'. Position-
  // based lookup is fragile but matches the helpers other test
  // files in this suite use; the filter row order is stable.
  function getStatusFilter(): HTMLElement {
    // Filter row order: tag, source, status, tier. Status is the
    // one whose options include 'Active'.
    return selectButtons().find(c =>
      optionPairs(c).some(([value, label]) => value === 'active' && label === 'Active'),
    )!
  }

  it('archived candidates render NO badge (their tier is unknown — snapshot covers active only)', async () => {
    // The status-filter toggle re-fires the loader (includeInactive
    // dep change) — use a persistent mock that returns the full list
    // both before AND after the toggle. The component itself does
    // the active-filter pass client-side.
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'ActiveOne' }),
      makeCandidate({ _id: 'archived1', name: 'ArchivedOne', active: false }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready' },
        })}
      />,
    )
    await screen.findByText('ActiveOne')
    // Show archived rows so the row is visible at all.
    await chooseOptionAsUser(userEvent, getStatusFilter(), 'all')
    await screen.findByText('ArchivedOne')
    expect(screen.getByLabelText('Scripted status: Ready')).toBeInTheDocument()
    // Exactly one badge total — the archived row gets none. (Without
    // the carve-out the archived row would render as a default tier.)
    expect(screen.queryByLabelText('Scripted status: Proposed')).toBeNull()
  })

  it('tier filter excludes archived rows from every tier-specific match', async () => {
    // status='all' shows both active + archived. With tier=Ready,
    // the archived row's unknown tier MUST NOT be coerced into a
    // pseudo-tier that matches "Proposed" or anything else — tier
    // filter excludes it entirely. Active "Ready" still matches.
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'ActiveReady' }),
      makeCandidate({ _id: 'archived1', name: 'ArchivedRow', active: false }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready' },
        })}
      />,
    )
    await screen.findByText('ActiveReady')
    await chooseOptionAsUser(userEvent, getStatusFilter(), 'all')
    await screen.findByText('ArchivedRow')
    const tierFilter = screen.getByLabelText(/Scripted-status filter/i)
    await chooseOptionAsUser(userEvent, tierFilter, 'proposed')
    // ArchivedRow's tier is unknown → not "Proposed" → hidden.
    expect(screen.queryByText('ArchivedRow')).toBeNull()
  })

  it('summary suffix is suppressed when the visible scope mixes active + archived (status filter != active)', async () => {
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'ActiveOne' }),
      makeCandidate({ _id: 'archived1', name: 'ArchivedOne', active: false }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          summary: { total: 1, ready: 1, scripted: 0, planned: 0, proposed: 0 },
        })}
      />,
    )
    await screen.findByText('ActiveOne')
    await chooseOptionAsUser(userEvent, getStatusFilter(), 'all')
    await screen.findByText('ArchivedOne')
    // Showing 2 of 2 (both active + archived). The summary's per-
    // tier counts cover active only — so the suffix gets suppressed
    // to avoid mixing two scopes.
    const summary = screen.getByText(/Showing 2 of 2/i)
    expect(summary.textContent).not.toMatch(/in Dev/)
    expect(summary.textContent).not.toMatch(/ready|planned|proposed/)
  })

  it('switching variant while a tier filter is active does NOT drop the right-pane selection', async () => {
    // Setup: variant v-1 with c1=ready selected. User has c1 open
    // in the right pane + tier filter set to "Ready" (so ONLY c1
    // is visible). Now operator switches to v-2. During the cold-
    // fetch window: filtered list goes empty (snapshot is still
    // tied to v-1 → tier filter suppresses all). Without the carve-
    // out, the selection-clearing effect would null selectedId.
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'PinnedAlpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
    ])
    const { rerender } = render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          variantId: 'v-1',
          byCandidate: { c1: 'ready', c2: 'proposed' },
        })}
      />,
    )
    await screen.findByText('PinnedAlpha')
    const tierFilter = screen.getByLabelText(/Scripted-status filter/i)
    await chooseOptionAsUser(userEvent, tierFilter, 'ready')
    await userEvent.click(screen.getByText('PinnedAlpha'))
    expect(screen.getByRole('heading', { level: 4, name: /PinnedAlpha/i })).toBeInTheDocument()

    // Variant switch: selectedVariantId moves to v-2, snapshot is
    // still v-1 (cold-fetch window). List collapses; right-pane
    // selection MUST persist.
    rerender(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-2"
        scriptedStatus={makeScriptedStatus({
          variantId: 'v-1',
          byCandidate: { c1: 'ready', c2: 'proposed' },
        })}
      />,
    )
    expect(screen.getByText(/No tests match these filters/i)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 4, name: /PinnedAlpha/i })).toBeInTheDocument()
  })

  // ── Slice 4 — detail-pane "Scripted as" card ─────────────────
  // Covers the new card's render + suppression rules and the
  // cross-link click path (navigates to the Tests page with both
  // ?selected= and ?variantId= URL params).

  it('detail-pane "Scripted as" card renders the linked test names when scriptedLinks is non-empty', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'PickMe' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready' },
          linksByCandidate: {
            c1: [
              { testCaseId: 'tc-aaa', testCaseName: 'Login happy path', testScriptId: 'ts-1', healthStatus: 'passing' },
            ],
          },
        })}
      />,
    )
    await screen.findByText('PickMe')
    // Select PickMe to open the detail pane.
    await userEvent.click(screen.getByText('PickMe'))
    // Card header names the variant scope.
    expect(screen.getByText(/Scripted as \(in Dev\)/i)).toBeInTheDocument()
    // Linked test name is shown.
    expect(screen.getByText(/Login happy path/i)).toBeInTheDocument()
    // There is no links badge in either case.
    expect(screen.queryByText(/\d+ links/)).toBeNull()
  })

  it('"Open in Tests" navigates with ?selected=test-<id>&variantId=<vid> URL params', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'PickMe' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready' },
          linksByCandidate: {
            c1: [
              { testCaseId: 'tc-aaa', testCaseName: 'Login happy path', testScriptId: 'ts-1', healthStatus: 'passing' },
            ],
          },
        })}
      />,
    )
    await screen.findByText('PickMe')
    await userEvent.click(screen.getByText('PickMe'))
    const openBtn = screen.getByRole('button', { name: /Open in Tests/i })
    await userEvent.click(openBtn)
    // Router seeds `/workspaces/ws-1/...`, so the navigate call
    // resolves to `/workspaces/ws-1/tests?selected=test-tc-aaa&appId=app-1&variantId=v-1`.
    // Both appId AND variantId must travel together so the Tests
    // page can align the global app+variant context before fetching
    // (variant-only handoff mis-routes when
    // global selectedAppId differs from the candidate's app.id).
    expect(capturedLocation.pathname).toBe('/workspaces/ws-1/tests')
    expect(capturedLocation.search).toMatch(/selected=test-tc-aaa/)
    expect(capturedLocation.search).toMatch(/appId=app-1/)
    expect(capturedLocation.search).toMatch(/variantId=v-1/)
  })

  it('card lists every test made from one suggestion, with no warning about it', async () => {
    // One suggestion producing several tests is ordinary: a planner
    // re-run can write a variation, and the dedup judge
    // already removes the ones that are actually the same. This used
    // to raise an amber "N links" badge warning about duplicates and
    // over-billing, which was wrong on both counts. The card
    // lists them; it does not editorialize.
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Two tests' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'ready' },
          linksByCandidate: {
            c1: [
              { testCaseId: 'tc-aaa', testCaseName: 'Login alpha', testScriptId: 'ts-1', healthStatus: 'passing' },
              { testCaseId: 'tc-bbb', testCaseName: 'Login bravo', testScriptId: 'ts-2', healthStatus: 'failing' },
            ],
          },
        })}
      />,
    )
    await screen.findByText('Two tests')
    await userEvent.click(screen.getByText('Two tests'))
    expect(screen.getByText(/Login alpha/i)).toBeInTheDocument()
    expect(screen.getByText(/Login bravo/i)).toBeInTheDocument()
    // No badge, and nothing calling them duplicates.
    expect(screen.queryByText(/\d+ links/)).toBeNull()
    expect(screen.queryByText(/duplicat/i)).toBeNull()
  })

  it('card is hidden when the snapshot is stale for the selected variant (cold-fetch window)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'PickMe' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }, { id: 'v-2', name: 'Staging' }]}
        selectedVariantId="v-2"
        scriptedStatus={makeScriptedStatus({
          variantId: 'v-1', // stale relative to v-2
          byCandidate: { c1: 'ready' },
          linksByCandidate: { c1: [{ testCaseId: 'tc-aaa', testCaseName: 'Login happy path' }] },
        })}
      />,
    )
    await screen.findByText('PickMe')
    await userEvent.click(screen.getByText('PickMe'))
    // Snapshot is stale → linksByCandidate doesn't drive the card.
    expect(screen.queryByText(/Scripted as/i)).toBeNull()
  })

  it('card is hidden for archived candidates (tier unknown, no link should be surfaced)', async () => {
    // Include an active candidate too — without it, the panel
    // collapses to the empty-state and the filter row never
    // renders, so we can't toggle to surface the archived row.
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'JustToRender' }),
      makeCandidate({ _id: 'archived1', name: 'ArchivedPicked', active: false }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          // Even if the snapshot DOES name a link for the archived
          // candidate id (it shouldn't — the endpoint joins active
          // only — but defense in depth), the card stays hidden.
          linksByCandidate: { archived1: [{ testCaseId: 'tc-x', testCaseName: 'ghost' }] },
        })}
      />,
    )
    await screen.findByText('JustToRender')
    await chooseOptionAsUser(userEvent, getStatusFilter(), 'all')
    await screen.findByText('ArchivedPicked')
    await userEvent.click(screen.getByText('ArchivedPicked'))
    expect(screen.queryByText(/Scripted as/i)).toBeNull()
  })

  it('card is hidden for proposed-tier candidates (no link to surface)', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'ProposedOnly' }),
    ])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        scriptedStatus={makeScriptedStatus({
          byCandidate: { c1: 'proposed' },
          linksByCandidate: { /* c1 absent — no linked tests */ },
        })}
      />,
    )
    await screen.findByText('ProposedOnly')
    await userEvent.click(screen.getByText('ProposedOnly'))
    expect(screen.queryByText(/Scripted as/i)).toBeNull()
  })
})

/**
 * The per-document filter carried in from a reference-doc row.
 *
 * Distinct from the source-TYPE filter next to it, which selects
 * proposed / user-created / imported and cannot isolate one document.
 * The chip has to be visible and removable: the user arrives here from
 * another screen, so an unexplained short list is worse than no filter,
 * and "what else is proposed?" is the usual next question.
 */
describe('CandidatesSection — per-document filter', () => {
  const DOCS = [
    { id: 'd1', filename: 'checkout-requirements.pdf' },
    { id: 'd2', filename: 'payments-spec.docx' },
  ]

  function twoDocsWorth() {
    return [
      makeCandidate({ _id: 'c1', name: 'From checkout', referenceDocId: 'd1' }),
      makeCandidate({ _id: 'c2', name: 'Also from checkout', referenceDocId: 'd1' }),
      makeCandidate({ _id: 'c3', name: 'From payments', referenceDocId: 'd2' }),
    ]
  }

  it('shows only the suggestions from the named document', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoDocsWorth())
    render(<CandidatesSection appId="app-1" referenceDocs={DOCS} referenceDocId="d1" />)

    await waitFor(() => expect(screen.getByText('From checkout')).toBeInTheDocument())
    expect(screen.getByText('Also from checkout')).toBeInTheDocument()
    expect(screen.queryByText('From payments')).not.toBeInTheDocument()
  })

  it('names the document on a removable chip', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoDocsWorth())
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={DOCS}
        referenceDocId="d1"
        onClearReferenceDocFilter={() => {}}
      />,
    )

    await waitFor(() =>
      expect(screen.getByText(/From: checkout-requirements\.pdf/)).toBeInTheDocument(),
    )
    expect(
      screen.getByRole('button', { name: 'Show proposed tests from every document' }),
    ).toBeInTheDocument()
  })

  it('states the filter even when the parent offers no way to clear it', async () => {
    // The chip is the explanation for a short list, so it must render
    // regardless; only the dismiss control depends on the handler.
    apiState.listCandidates.mockResolvedValueOnce(twoDocsWorth())
    render(<CandidatesSection appId="app-1" referenceDocs={DOCS} referenceDocId="d1" />)

    await waitFor(() =>
      expect(screen.getByText(/From: checkout-requirements\.pdf/)).toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Show proposed tests from every document' }),
    ).not.toBeInTheDocument()
  })

  it('asks the parent to clear the filter when the chip is dismissed', async () => {
    const onClear = vi.fn()
    apiState.listCandidates.mockResolvedValueOnce(twoDocsWorth())
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={DOCS}
        referenceDocId="d1"
        onClearReferenceDocFilter={onClear}
      />,
    )
    await waitFor(() => expect(screen.getByText(/From: checkout/)).toBeInTheDocument())
    await userEvent.click(
      screen.getByRole('button', { name: 'Show proposed tests from every document' }),
    )
    // The Tests page owns the URL param, so the component reports the
    // intent rather than filtering it away locally.
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('falls back to the id when the document no longer exists', async () => {
    // Followed a link to a doc deleted since — better to show the id
    // than to render "From: undefined".
    apiState.listCandidates.mockResolvedValueOnce(twoDocsWorth())
    render(<CandidatesSection appId="app-1" referenceDocs={[]} referenceDocId="d1" />)
    await waitFor(() => expect(screen.getByText(/From: d1/)).toBeInTheDocument())
  })

  it('shows everything and no chip when no document is named', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoDocsWorth())
    render(<CandidatesSection appId="app-1" referenceDocs={DOCS} />)

    await waitFor(() => expect(screen.getByText('From checkout')).toBeInTheDocument())
    expect(screen.getByText('From payments')).toBeInTheDocument()
    expect(screen.queryByText(/^From: /)).not.toBeInTheDocument()
  })
})

/**
 * One requirement's proposed tests, arriving from a dashboard gap row: a part
 * of a document, or one imported issue. Same chip treatment as the
 * document filter.
 */
describe('CandidatesSection — one requirement from the dashboard', () => {
  const DOCS = [{ id: 'd1', filename: 'checkout-requirements.pdf', parts: [{ id: 'p1', title: 'Apply a discount code' }] }]
  const ISSUE = { linkedProvider: 'jira', linkedConnectionId: 'conn-1' }

  function mixed() {
    return [
      makeCandidate({ _id: 'c1', name: 'Code applies', referenceDocId: 'd1', sourcePartId: 'p1' }),
      makeCandidate({ _id: 'c2', name: 'Code expired', referenceDocId: 'd1', sourcePartId: 'p1' }),
      makeCandidate({ _id: 'c3', name: 'Other part', referenceDocId: 'd1', sourcePartId: 'p2' }),
      makeCandidate({ _id: 'c4', name: 'Save a search', ...ISSUE, linkedExternalId: '10041', linkedDisplayKey: 'SHOP-41' }),
      makeCandidate({ _id: 'c5', name: 'Other story', ...ISSUE, linkedExternalId: '10057', linkedDisplayKey: 'SHOP-57' }),
      makeCandidate({ _id: 'c6', name: 'Same id, old connection', linkedProvider: 'jira', linkedConnectionId: 'conn-0', linkedExternalId: '10041' }),
    ]
  }

  it('a part filter lists exactly that part\'s proposed tests and names the part on the chip', async () => {
    apiState.listCandidates.mockResolvedValueOnce(mixed())
    render(<CandidatesSection appId="app-1" referenceDocs={DOCS} referenceDocId="d1" partId="p1" />)

    await waitFor(() => expect(screen.getByText('Code applies')).toBeInTheDocument())
    expect(screen.getByText('Code expired')).toBeInTheDocument()
    for (const name of ['Other part', 'Save a search', 'Other story', 'Same id, old connection']) {
      expect(screen.queryByText(name)).not.toBeInTheDocument()
    }
    expect(screen.getByText(/From: checkout-requirements\.pdf › Apply a discount code/)).toBeInTheDocument()
  })

  it('an issue filter lists exactly that issue\'s proposed tests, from its own connection, and can be cleared', async () => {
    const onClear = vi.fn()
    apiState.listCandidates.mockResolvedValueOnce(mixed())
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={DOCS}
        issueFilter={{ connectionId: 'conn-1', externalId: '10041' }}
        onClearIssueFilter={onClear}
      />,
    )

    await waitFor(() => expect(screen.getByText('Save a search')).toBeInTheDocument())
    for (const name of ['Code applies', 'Code expired', 'Other part', 'Other story', 'Same id, old connection']) {
      expect(screen.queryByText(name)).not.toBeInTheDocument()
    }
    expect(screen.getByText(/From: SHOP-41/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Show proposed tests from every source' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })
})

describe('CandidatesSection — suggested-on stamp and list order', () => {
  const DAY = 24 * 60 * 60 * 1000

  /** The order dropdown in the filter row, found by an option only it has —
   * the same way this file locates the tag filter. */
  function sortSelect(): HTMLElement {
    return selectButtons().find(s => optionValues(s).includes('newest'))!
  }

  it('says when each candidate was suggested, with the exact moment on hover', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha', createdAt: new Date(Date.now() - 2 * DAY).toISOString() }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)

    const stamp = await screen.findByText(/Suggested 2d ago/)
    // The relative form collapses everything from one proposer run onto the
    // same label, so the precise answer has to be reachable somewhere. It
    // is in the reader's profile zone and names that zone.
    expect(stamp).toHaveAttribute('title', expect.stringMatching(/^Suggested \d{4}-\d{2}-\d{2} \d{2}:\d{2} P[SD]T$/))
  })

  it('defaults to the order the server sent and can re-sort by newest', async () => {
    // Server order is priority band first: P0 "Beta" leads even though
    // "Alpha" is newer. Picking Newest must override that banding.
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Beta', priority: 'P0', createdAt: new Date(Date.now() - 9 * DAY).toISOString() }),
      makeCandidate({ _id: 'c2', name: 'Alpha', priority: 'P3', createdAt: new Date(Date.now() - 1 * DAY).toISOString() }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Beta')

    const namesInOrder = () =>
      screen.getAllByText(/^(Alpha|Beta)$/).map(el => el.textContent)
    expect(namesInOrder()).toEqual(['Beta', 'Alpha'])

    await chooseOptionAsUser(userEvent, sortSelect(), 'newest')

    await waitFor(() => expect(namesInOrder()).toEqual(['Alpha', 'Beta']))
  })

  it('sorts by name without touching the fetched list', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Zulu', priority: 'P0' }),
      makeCandidate({ _id: 'c2', name: 'Alpha', priority: 'P3' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Zulu')

    await chooseOptionAsUser(userEvent, sortSelect(), 'name')

    await waitFor(() =>
      expect(screen.getAllByText(/^(Alpha|Zulu)$/).map(el => el.textContent)).toEqual(['Alpha', 'Zulu']),
    )
  })
})

describe('CandidatesSection — the selection only holds tests that can be created', () => {
  const variantProps = { variants: [{ id: 'v-1', name: 'Prod' }], selectedVariantId: 'v-1' }
  const box = (name: string) => screen.getByRole('checkbox', { name: new RegExp(`Select ${name}`, 'i') })
  const two = () => [makeCandidate({ _id: 'c1', name: 'Alpha' }), makeCandidate({ _id: 'c2', name: 'Bravo' })]
  const builtStatus = (ids: string[]) => ({
    ...makeStatus(),
    byCandidate: Object.fromEntries(ids.map(id => [id, 'planned'])) as unknown as Record<string, never>,
  })

  it('drops a selected test that is archived, so the count matches what is checked', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two()).mockResolvedValue([makeCandidate({ _id: 'c2', name: 'Bravo' })])
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    await userEvent.click(box('Alpha'))
    await userEvent.click(box('Bravo'))
    expect(screen.getByRole('button', { name: 'Create 2 tests' })).toBeEnabled()

    await userEvent.click(screen.getByText('Alpha'))
    await userEvent.click(screen.getByTitle('Archive'))
    expect(await screen.findByRole('button', { name: 'Create test' })).toBeEnabled()
    expect(box('Bravo')).toBeChecked()
  })

  it('drops a selected test the list no longer has, as when its document is read again', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two()).mockResolvedValueOnce([makeCandidate({ _id: 'c2', name: 'Bravo' })])
    const view = render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} refreshKey={0} />)
    await screen.findByText('Alpha')
    await userEvent.click(box('Alpha'))
    expect(screen.getByRole('button', { name: 'Create test' })).toBeEnabled()

    view.rerender(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} refreshKey={1} />)
    await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull())
    expect(await screen.findByText('Select the tests you want to create, or use New Test on the Active tab to let OttoTester explore on its own.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create tests' })).toBeDisabled()
  })

  it('drops a selected test a search hides, and shows it unchecked again after', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two())
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    await userEvent.click(box('Alpha'))
    await userEvent.click(box('Bravo'))

    const search = screen.getByPlaceholderText('Search tests…')
    await userEvent.type(search, 'Bravo')
    await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull())
    expect(screen.getByRole('button', { name: 'Create test' })).toBeEnabled()

    await userEvent.clear(search)
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(box('Alpha')).not.toBeChecked()
    expect(box('Bravo')).toBeChecked()
  })

  it('drops a selected test once the status says it already has a test', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two())
    const view = render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    await userEvent.click(box('Alpha'))
    await userEvent.click(box('Bravo'))

    view.rerender(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={builtStatus(['c1'])} />)
    expect(await screen.findByRole('button', { name: 'Create test' })).toBeEnabled()
    // Its checkbox is now blocked, and named for why.
    expect(screen.getByRole('checkbox', { name: /Alpha — This already has a test/ })).not.toBeChecked()
  })

  it('keeps the selection while the status is unknown, without letting it be created', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two())
    const view = render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    await userEvent.click(box('Alpha'))

    view.rerender(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={undefined} />)
    expect(await screen.findByText(/We couldn.t check which of these already have a test/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create tests' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled()

    view.rerender(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    expect(await screen.findByRole('button', { name: 'Create test' })).toBeEnabled()
    expect(box('Alpha')).toBeChecked()
  })

  it('sends exactly the checked test', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two())
    render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Bravo')
    await userEvent.click(box('Bravo'))
    await userEvent.click(screen.getByRole('button', { name: 'Create test' }))
    expect(openedSettings.props?.pickedFromCandidates).toEqual({ count: 1 })
    await startFromSettings()
    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalledWith('tpl-gen', { pickedCandidateIds: ['c2'] }))
  })

  it('closes the run settings window when one of its tests gets a test while it is open', async () => {
    apiState.listCandidates.mockResolvedValueOnce(two())
    const view = render(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={makeStatus()} />)
    await screen.findByText('Alpha')
    await userEvent.click(box('Alpha'))
    await userEvent.click(box('Bravo'))
    await userEvent.click(screen.getByRole('button', { name: 'Create 2 tests' }))
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()

    view.rerender(<CandidatesSection appId="app-1" {...variantProps} scriptedStatus={builtStatus(['c1'])} />)
    await waitFor(() => expect(screen.queryByTestId('run-settings')).toBeNull())

    await userEvent.click(screen.getByRole('button', { name: 'Create test' }))
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()
    expect(openedSettings.props?.pickedFromCandidates).toEqual({ count: 1 })
    await startFromSettings()
    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalledWith('tpl-gen', { pickedCandidateIds: ['c2'] }))
  })
})

describe('CandidatesSection — create tests from Proposed', () => {
  function twoCandidates() {
    return [
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
    ]
  }

  /** Ticking is per row and is deliberately NOT the row's own click target,
   * so selecting must not also open the detail pane. */
  function checkboxFor(name: string): HTMLElement {
    return screen.getByRole('checkbox', { name: new RegExp(`Select ${name}`, 'i') })
  }

  it('asks only for the settings a person starts runs with', async () => {
    // Pressing Create tests IS somebody starting a run and watching it, so
    // it must resolve from the manual pool. The unscoped list could hand
    // back settings a schedule or a CI rule owns, and a manual run would
    // then be using settings nobody meant it to — the collision the manual pool
    // exists to remove. This surface was missed when the pools shipped and
    // it looked completely normal on screen.
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    await waitFor(() => expect(apiState.listRunTemplates).toHaveBeenCalledWith('v-1', 'manual'))
  })

  it('offers no selection bar until something is ticked', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    expect(screen.queryByRole('button', { name: /Create \d+ tests?/i })).toBeNull()

    await userEvent.click(checkboxFor('Alpha'))
    expect(await screen.findByRole('button', { name: /Create test/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
  })

  it('starts one run seeded with exactly the ticked candidates', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    await userEvent.click(checkboxFor('Alpha'))
    await userEvent.click(checkboxFor('Beta'))
    await userEvent.click(screen.getByRole('button', { name: /Create 2 tests/i }))

    // The settings open, prefilled with how many were ticked,
    // and nothing has started yet.
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()
    expect(apiState.triggerRun).not.toHaveBeenCalled()
    expect(openedSettings.props?.pickedFromCandidates).toEqual({ count: 2 })

    await startFromSettings()

    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalledTimes(1))
    expect(apiState.triggerRun).toHaveBeenCalledWith('tpl-gen', { pickedCandidateIds: ['c1', 'c2'] })
  })

  it('does not start anything when the confirmation is canceled', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    await userEvent.click(checkboxFor('Alpha'))
    await userEvent.click(screen.getByRole('button', { name: /Create test/i }))
    await waitFor(() => expect(openedSettings.props).not.toBeNull())
    openedSettings.props?.onClose?.()

    expect(apiState.triggerRun).not.toHaveBeenCalled()
    // The selection survives a cancel — re-ticking would be a punishment for
    // changing your mind about the dialog.
    expect(checkboxFor('Alpha')).toBeChecked()
  })

  it('cannot tick a candidate that already has a test', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Prod' }]}
        selectedVariantId="v-1"
        // Inlined rather than reusing the other block's local factory: this
        // test only needs the one field that decides the row is done.
        scriptedStatus={{
          variantId: 'v-1',
          byCandidate: { c1: 'ready' },
          linksByCandidate: {},
          summary: { total: 1, proposed: 0, planned: 0, scripted: 0, ready: 1 },
        }}
      />,
    )
    await screen.findByText('Alpha')

    // A disabled row's checkbox is named for WHY it is disabled, not "Select
    // …", so a screen reader gets the reason rather than an unexplained dead
    // control. That rename is the assertion.
    expect(screen.queryByRole('checkbox', { name: /Select Alpha/i })).toBeNull()
    expect(screen.getByRole('checkbox', { name: /Alpha .* already has a test/i })).toBeDisabled()
  })

  it('refuses to start when the variant has no saved run settings', async () => {
    // Creating tests is a run, and a run needs settings. Better to disable
    // with a reason than to fail after the operator commits.
    apiState.listRunTemplates.mockResolvedValue([])
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    await userEvent.click(checkboxFor('Alpha'))
    expect(await screen.findByRole('button', { name: /Create test/i })).toBeDisabled()
    // The reason has to be VISIBLE. A `title` on the button would never fire:
    // Button sets `disabled:pointer-events-none`, so the tooltip is dead for a
    // mouse and unannounced for a screen reader.
    expect(screen.getByText(/No saved run settings for this variant/i)).toBeInTheDocument()
  })

  it('shows the run it started, and clears the selection', async () => {
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    await userEvent.click(checkboxFor('Alpha'))
    await userEvent.click(screen.getByRole('button', { name: /Create test/i }))
    await startFromSettings()

    expect(await screen.findByText(/Writing your tests/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
    // The link targets THE run just started, not the run list.
    expect(screen.getByRole('link', { name: /Open this run/i })).toBeInTheDocument()
  })

  it('"Open this run" opens the Results page attached to that run, not the report', async () => {
    // The run has only just started, and `/runs/<id>/report` serves the
    // Playwright HTML report, which does not exist until a run finishes.
    // Pressing this while the run was still going rendered a raw
    // `{"error":"Report not found"}`. Asserting the DESTINATION is the
    // point: the sibling test above checks the button exists, and stayed
    // green the whole time it went somewhere broken.
    apiState.listCandidates.mockResolvedValueOnce(twoCandidates())
    apiState.triggerRun.mockResolvedValueOnce({ runId: 'run-xyz' })
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" scriptedStatus={NOTHING_BUILT_YET} />)
    await screen.findByText('Alpha')

    await userEvent.click(checkboxFor('Alpha'))
    await userEvent.click(screen.getByRole('button', { name: /Create test/i }))
    await startFromSettings()
    await screen.findByText(/Writing your tests/i)

    // A real link, so it can also open in a new tab.
    const link = screen.getByRole('link', { name: /Open this run/i })
    expect(link).toHaveAttribute('href', '/workspaces/ws-1/results?run=run-xyz')
    await userEvent.click(link)

    expect(capturedLocation.pathname).toBe('/workspaces/ws-1/results')
    expect(capturedLocation.search).toMatch(/run=run-xyz/)
    expect(capturedLocation.pathname).not.toMatch(/report/)
  })
})

describe('CandidatesSection — sources disclosure', () => {
  it('starts the sources manager expanded when there are no documents', async () => {
    apiState.listCandidates.mockResolvedValueOnce([])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[]}
        sourcesPanel={<div>SOURCES-MANAGER</div>}
      />,
    )
    expect(await screen.findByText('SOURCES-MANAGER')).toBeInTheDocument()
    expect(screen.getByText('none yet')).toBeInTheDocument()
  })

  it('starts the manager collapsed when documents exist, and opens it on click', async () => {
    apiState.listCandidates.mockResolvedValueOnce([])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        sourcesPanel={<div>SOURCES-MANAGER</div>}
      />,
    )
    // The summary names the first document; the manager is not shown yet.
    expect(await screen.findByText('spec.docx')).toBeInTheDocument()
    expect(screen.queryByText('SOURCES-MANAGER')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: /Manage/ }))
    expect(await screen.findByText('SOURCES-MANAGER')).toBeInTheDocument()
  })

  it('keeps the coverage explanation tooltip on the compact stat', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Dev' }]}
        selectedVariantId="v-1"
        sourcesPanel={<div>SOURCES-MANAGER</div>}
        scriptedStatus={makeStatus()}
        proposedTests={makeTotals({ total: 1, scripted: 1, scriptedPct: 100 })}
      />,
    )
    await screen.findByText('Alpha')
    await screen.findByRole('progressbar')
    expect(screen.getByLabelText('About Scripted')).toBeInTheDocument()
  })

  it('stays closed until the documents arrive, then opens only for an app with no sources', async () => {
    apiState.listCandidates.mockResolvedValue([])
    const { rerender } = render(
      <CandidatesSection appId="app-1" referenceDocs={undefined} sourcesPanel={<div>SOURCES-MANAGER</div>} />,
    )
    // The proposed tests have loaded but the documents have not, so
    // nothing is known about the app's sources yet.
    await waitFor(() => expect(apiState.listCandidates).toHaveBeenCalled())
    expect(screen.queryByText('SOURCES-MANAGER')).toBeNull()
    rerender(<CandidatesSection appId="app-1" referenceDocs={[]} sourcesPanel={<div>SOURCES-MANAGER</div>} />)
    expect(await screen.findByText('SOURCES-MANAGER')).toBeInTheDocument()
  })

  it('stays closed when documents arrive after the first render', async () => {
    apiState.listCandidates.mockResolvedValue([])
    const { rerender } = render(
      <CandidatesSection appId="app-1" referenceDocs={undefined} sourcesPanel={<div>SOURCES-MANAGER</div>} />,
    )
    await waitFor(() => expect(apiState.listCandidates).toHaveBeenCalled())
    rerender(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        sourcesPanel={<div>SOURCES-MANAGER</div>}
      />,
    )
    expect(await screen.findByText('spec.docx')).toBeInTheDocument()
    expect(screen.queryByText('SOURCES-MANAGER')).toBeNull()
  })
})

describe('CandidatesSection — imported issues on the Sources line', () => {
  /** Proposed tests from imported issues: two from issue 1, one from
   * issue 2, and an archived one from issue 3. */
  const fromIssues = () => [
    makeCandidate({ _id: 'c1', name: 'One', referenceDocId: null, linkedConnectionId: 'conn-1', linkedExternalId: '1', linkedDisplayKey: 'shop#1' }),
    makeCandidate({ _id: 'c2', name: 'Two', referenceDocId: null, linkedConnectionId: 'conn-1', linkedExternalId: '1', linkedDisplayKey: 'shop#1' }),
    makeCandidate({ _id: 'c3', name: 'Three', referenceDocId: null, linkedConnectionId: 'conn-1', linkedExternalId: '2', linkedDisplayKey: 'shop#2' }),
    makeCandidate({ _id: 'c4', name: 'Four', referenceDocId: null, active: false, linkedConnectionId: 'conn-1', linkedExternalId: '3', linkedDisplayKey: 'shop#3' }),
  ]
  const sourcesButton = () => screen.getByRole('button', { name: /Sources:/ })

  it('counts each issue behind an active proposed test once, and starts closed', async () => {
    apiState.listCandidates.mockResolvedValueOnce(fromIssues())
    render(<CandidatesSection appId="app-1" referenceDocs={[]} sourcesPanel={<div>SOURCES-MANAGER</div>} />)
    await screen.findByText('One')
    expect(sourcesButton()).toHaveTextContent('Sources:2 issuesManage')
    expect(screen.queryByText('none yet')).toBeNull()
    expect(screen.queryByText('SOURCES-MANAGER')).toBeNull()
    expect(sourcesButton()).toHaveAttribute('aria-expanded', 'false')
  })

  it('says 1 issue for a single issue', async () => {
    apiState.listCandidates.mockResolvedValueOnce([fromIssues()[0]])
    render(<CandidatesSection appId="app-1" referenceDocs={[]} sourcesPanel={<div>SOURCES-MANAGER</div>} />)
    await screen.findByText('One')
    expect(sourcesButton()).toHaveTextContent('Sources:1 issueManage')
  })

  it('names the documents first, then the issues', async () => {
    apiState.listCandidates.mockResolvedValueOnce(fromIssues())
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }, { id: 'd2', filename: 'guide.pdf' }]}
        sourcesPanel={<div>SOURCES-MANAGER</div>}
      />,
    )
    await screen.findByText('One')
    expect(sourcesButton()).toHaveTextContent('Sources:spec.docx +1·2 issuesManage')
    // Only the file name may be shortened.
    expect(screen.getByText('spec.docx +1')).toHaveClass('truncate')
    expect(screen.getByText('2 issues')).not.toHaveClass('truncate')
  })

  it('stays closed when the proposed tests fail to load, and Manage still opens it', async () => {
    apiState.listCandidates.mockRejectedValueOnce(new Error('network down'))
    render(<CandidatesSection appId="app-1" referenceDocs={[]} sourcesPanel={<div>SOURCES-MANAGER</div>} />)
    await screen.findByRole('alert')
    // A failed load is not "no issues": an app with tests must not look empty.
    expect(screen.queryByText('SOURCES-MANAGER')).toBeNull()
    await userEvent.click(sourcesButton())
    expect(await screen.findByText('SOURCES-MANAGER')).toBeInTheDocument()
  })

  it('keeps what the user chose with Manage before the proposed tests loaded', async () => {
    let resolveList: (list: unknown[]) => void = () => {}
    apiState.listCandidates.mockReturnValueOnce(new Promise(r => { resolveList = r }))
    render(<CandidatesSection appId="app-1" referenceDocs={[]} sourcesPanel={<div>SOURCES-MANAGER</div>} />)
    await userEvent.click(sourcesButton())
    expect(await screen.findByText('SOURCES-MANAGER')).toBeInTheDocument()
    // These tests would start Sources closed, but the user opened it.
    resolveList(fromIssues())
    await screen.findByText('One')
    expect(screen.getByText('SOURCES-MANAGER')).toBeInTheDocument()
  })
})

/**
 * The guard against building the same suggestion twice.
 *
 * Three separate reasons a suggestion must not be tickable, which used
 * to collapse into one and, in the running app, into none: the status
 * prop was never passed, so every suggestion looked unbuilt forever.
 */
describe('CandidatesSection — when a suggestion cannot be built again', () => {
  const built = {
    ...NOTHING_BUILT_YET,
    byCandidate: { c1: 'planned' as const },
    summary: { total: 2, proposed: 1, planned: 1, scripted: 0, ready: 0 },
  }

  function renderWith(props: Record<string, unknown>) {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Alpha' }),
      makeCandidate({ _id: 'c2', name: 'Beta' }),
    ])
    return render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} variants={[{ id: 'v-1', name: 'Prod' }]} selectedVariantId="v-1" {...props} />)
  }

  /** Finds a row's tick box by candidate name. Deliberately not the
   * sibling describe's `Select <name>` matcher: a blocked row's label is
   * the REASON it is blocked, so a matcher keyed on "Select" would fail
   * to find exactly the rows these tests are about. */
  function tickBox(name: string): HTMLElement {
    return screen.getByRole('checkbox', { name: new RegExp(name, 'i') })
  }

  it('will not let one that already has a test be ticked', async () => {
    renderWith({ scriptedStatus: built })
    await screen.findByText('Alpha')
    expect(tickBox('Alpha')).toBeDisabled()
  })

  it('says why, rather than just refusing', async () => {
    renderWith({ scriptedStatus: built })
    await screen.findByText('Alpha')
    expect(tickBox('Alpha')).toHaveAccessibleName(/already has a test/i)
  })

  it('leaves the others alone', async () => {
    renderWith({ scriptedStatus: built })
    await screen.findByText('Beta')
    expect(tickBox('Beta')).not.toBeDisabled()
  })

  it('will not let one be ticked while a run is writing it', async () => {
    // The status cannot express this: until the run writes the test
    // case, the suggestion honestly has none. Without this the operator
    // can start a second run for the same suggestion, which is the bug
    // this guards against.
    renderWith({ scriptedStatus: NOTHING_BUILT_YET, writingCandidateIds: new Set(['c1']) })
    await screen.findByText('Alpha')
    expect(tickBox('Alpha')).toBeDisabled()
    expect(tickBox('Alpha')).toHaveAccessibleName(/writing this test now/i)
  })

  it('will not let anything be ticked when the status could not be read', async () => {
    // Fails CLOSED. This used to be treated as "nothing is built",
    // which is how a silently missing status became permission to
    // create duplicates.
    renderWith({})
    await screen.findByText('Alpha')
    expect(tickBox('Alpha')).toBeDisabled()
    expect(tickBox('Alpha')).toHaveAccessibleName(/couldn't check/i)
  })

  it('hands the started run and its suggestions to the page', async () => {
    // The page follows the run; it can only do that if it is told which
    // suggestions the run was started for, and it has to be told before
    // the selection is cleared.
    const onRunStarted = vi.fn()
    apiState.triggerRun.mockResolvedValueOnce({ runId: 'run-abc' })
    renderWith({ scriptedStatus: NOTHING_BUILT_YET, onRunStarted })
    await screen.findByText('Alpha')

    await userEvent.click(tickBox('Alpha'))
    await userEvent.click(screen.getByRole('button', { name: /Create test/i }))
    await startFromSettings()

    await waitFor(() => expect(onRunStarted).toHaveBeenCalledWith('run-abc', ['c1']))
  })
})

describe('CandidatesSection — per-suggestion actions', () => {
  it('keeps Edit and Archive on a suggestion, but drops the per-suggestion re-propose', async () => {
    const user = userEvent.setup()
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c1', name: 'Login with MFA', source: 'proposed', referenceDocId: 'd1' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'auth-spec.docx' }]} />)
    await user.click(await screen.findByText('Login with MFA'))
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Archive/ })).toBeInTheDocument()
    // The per-suggestion "suggest again" icon is gone; the toolbar covers it.
    expect(screen.queryByRole('button', { name: /Suggest tests again from/i })).toBeNull()
  })
})

describe('CandidatesSection — a suggestion its source no longer contains', () => {
  it.each([
    ['a document', {}, 'No longer in the document'],
    ['an issue', { linkedProvider: 'jira', referenceDocId: null }, 'No longer in the issue'],
  ])('marks one from %s', async (_label, over, label) => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c-gone', name: 'Search by design number', missingFromSourceAt: '2026-10-12T00:00:00Z', ...over }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    const badge = await screen.findByText(label)
    expect(badge.getAttribute('title')).toMatch(/Its tests still count\. Archive it if it no longer applies\./)
  })

  it('does not tell users an archived suggestion still counts', async () => {
    // Persistent: switching the status filter reloads the list.
    apiState.listCandidates.mockResolvedValue([
      makeCandidate({ _id: 'c-live', name: 'Active one' }),
      makeCandidate({ _id: 'c-arch', name: 'Archived one', active: false, missingFromSourceAt: '2026-10-12T00:00:00Z' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    // The list opens on active suggestions; switch the status filter to All.
    await screen.findByText('Active one')
    const statusFilter = selectButtons().find(c =>
      optionPairs(c).some(([value, label]) => value === 'active' && label === 'Active'),
    )!
    await chooseOptionAsUser(userEvent, statusFilter, 'all')
    await screen.findByText('Archived one')
    const badge = await screen.findByText('No longer in the document')
    expect(badge.getAttribute('title')).not.toMatch(/still count/)
  })

  it('shows "document deleted" alone once the document itself is gone', async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      makeCandidate({ _id: 'c-orph', name: 'Orphaned', wasOrphaned: true, referenceDocId: null, missingFromSourceAt: '2026-10-12T00:00:00Z' }),
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[]} />)
    expect(await screen.findByText('document deleted')).toBeInTheDocument()
    expect(screen.queryByText(/No longer in the/)).toBeNull()
  })
})

describe('CandidatesSection — Delete all proposed tests', () => {
  /** Two active suggestions and one archived, served the way the API
   * does: the archived one only when archived rows are asked for. */
  function serveMixed(active = [makeCandidate({ _id: 'a1' }), makeCandidate({ _id: 'a2', name: 'Second' })]) {
    const archived = makeCandidate({ _id: 'x1', name: 'Archived', active: false })
    apiState.listCandidates.mockImplementation(async (_app: string, opts?: { includeInactive?: boolean }) =>
      opts?.includeInactive ? [...active, archived] : active)
  }

  beforeEach(() => {
    apiState.deleteAllCandidates.mockReset().mockResolvedValue({ deleted: 2, kept: 1 })
  })

  it('counts archived proposed tests in the confirm title', async () => {
    serveMixed()
    render(<CandidatesSection appId="app-1" appName="USPTO Search" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete all proposed tests' }))
    expect(await screen.findByText('Delete all 3 proposed tests?')).toBeInTheDocument()
  })

  it('still offers the action when only archived proposed tests remain', async () => {
    serveMixed([])
    render(<CandidatesSection appId="app-1" appName="USPTO Search" />)
    expect(await screen.findByRole('button', { name: 'Delete all proposed tests' })).toBeInTheDocument()
  })

  it('is not offered when there are no proposed tests at all', async () => {
    render(<CandidatesSection appId="app-1" appName="USPTO Search" />)
    await screen.findByText('Nothing proposed yet')
    expect(screen.queryByRole('button', { name: 'Delete all proposed tests' })).not.toBeInTheDocument()
  })

  async function confirmDeleteAll() {
    await userEvent.click(await screen.findByRole('button', { name: 'Delete all proposed tests' }))
    const box = await screen.findByPlaceholderText('Type USPTO Search')
    const del = screen.getByRole('button', { name: 'Delete' })
    expect(del).toBeDisabled()
    await userEvent.type(box, 'USPTO Search')
    await userEvent.click(del)
  }

  it('deletes after the app name is typed, and says how many were kept', async () => {
    serveMixed()
    const mutated = vi.fn()
    render(<CandidatesSection appId="app-1" appName="USPTO Search" onCandidatesMutated={mutated} />)
    await confirmDeleteAll()
    expect(apiState.deleteAllCandidates).toHaveBeenCalledWith('app-1')
    expect(await screen.findByText('Deleted 2 proposed tests')).toBeInTheDocument()
    expect(screen.getByText('Kept 1 because tests were built from them.')).toBeInTheDocument()
    await waitFor(() => expect(mutated).toHaveBeenCalled())
  })

  it('says nothing was deleted when every proposed test is in use', async () => {
    serveMixed()
    apiState.deleteAllCandidates.mockResolvedValue({ deleted: 0, kept: 3 })
    render(<CandidatesSection appId="app-1" appName="USPTO Search" />)
    await confirmDeleteAll()
    expect(await screen.findByText('Nothing deleted')).toBeInTheDocument()
    expect(screen.getByText('All 3 proposed tests have tests built from them.')).toBeInTheDocument()
  })

  it('uses singular wording when the one proposed test left is in use', async () => {
    serveMixed([])
    apiState.deleteAllCandidates.mockResolvedValue({ deleted: 0, kept: 1 })
    render(<CandidatesSection appId="app-1" appName="USPTO Search" />)
    await confirmDeleteAll()
    expect(await screen.findByText('The one proposed test has tests built from it.')).toBeInTheDocument()
  })
})

// Four filters in one row cut every label to a fragment in the
// narrow panel. They sit two to a row, as on the Active list. Whether a
// label is cut off depends on drawn widths, which jsdom doesn't compute,
// so this pins the layout. Measured in a browser with the real Select:
// the four default labels fit at 360px and at 280px, with room to spare
// for a scrollbar up to 17px.
describe('CandidatesSection — the filters sit two to a row', () => {
  it('puts sort, tag, status and progress filters in a two-column grid, sort and tag first', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(
      <CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Production' }]} selectedVariantId="v-1" scriptedStatus={makeStatus()} />,
    )
    await screen.findByText('Alpha')
    const filters = screen.getByTestId('proposed-filters')
    expect(filters.className).toMatch(/\bgrid\b/)
    expect(filters.className).toMatch(/\bgrid-cols-2\b/)
    const selects = selectButtons().filter(b => filters.contains(b))
    expect(selects.map(b => selectedLabel(b))).toEqual(['Sort: Priority', 'All tags', 'Active', 'Status'])
    expect(selects.every(b => !b.className.includes('flex-1'))).toBe(true)
  })

  it('leaves the progress filter out when no progress counts are passed, with the other three in the grid', async () => {
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'Alpha' })])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]} />)
    await screen.findByText('Alpha')
    const filters = screen.getByTestId('proposed-filters')
    expect(selectButtons().filter(b => filters.contains(b)).map(b => selectedLabel(b))).toEqual(['Sort: Priority', 'All tags', 'Active'])
  })
})

describe('CandidatesSection — existing tests as a source', () => {
  it('names Add existing tests in the empty state, and opens it from there', async () => {
    apiState.listCandidates.mockResolvedValueOnce([])
    const onAddExistingTests = vi.fn()
    render(<CandidatesSection appId="app-1" referenceDocs={[]} onAddExistingTests={onAddExistingTests} />)
    expect(await screen.findByText(/Already have Playwright tests\?/)).toHaveTextContent(
      'Already have Playwright tests? Add existing tests to turn each one into a proposed test.',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Add existing tests' }))
    expect(onAddExistingTests).toHaveBeenCalledTimes(1)
  })

  it("names the file and the test a proposed test came from in its Source", async () => {
    apiState.listCandidates.mockResolvedValueOnce([
      { ...makeCandidate({ _id: 'c1', name: 'Redirect after signing in', referenceDocId: 'd-zip' }), sourceTest: { file: 'login/specs/login-redirect.spec.ts', title: 'redirects to the stored URL after login' } },
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd-zip', filename: 'grants-e2e.zip' }]} />)
    await userEvent.click(await screen.findByText('Redirect after signing in'))
    expect(await screen.findByText((_, el) => el?.tagName === 'SPAN' && (el.textContent ?? '').startsWith('from grants-e2e.zip'))).toHaveTextContent(
      'from grants-e2e.zip · login/specs/login-redirect.spec.ts · “redirects to the stored URL after login”',
    )
    expect(screen.queryByText(/may be missing checks/)).toBeNull()
  })

  it.each([
    ['some of its code was left out', { codeLeftOut: true }],
    ['the reader left out a check', { checksIncomplete: true }],
  ])('says a proposed test may be missing checks when %s, and only then', async (_, cause) => {
    apiState.listCandidates.mockResolvedValueOnce([
      { ...makeCandidate({ _id: 'c1', name: 'Cut short', referenceDocId: 'd-zip' }), sourceTest: { file: 'e2e/a.spec.ts', title: 'a', ...cause } },
      { ...makeCandidate({ _id: 'c2', name: 'Read whole', referenceDocId: 'd-zip' }), sourceTest: { file: 'e2e/b.spec.ts', title: 'b' } },
    ])
    render(<CandidatesSection appId="app-1" referenceDocs={[{ id: 'd-zip', filename: 'grants-e2e.zip' }]} />)
    await userEvent.click(await screen.findByText('Cut short'))
    expect(await screen.findByText('This test may be missing checks. Check its steps before you use it.')).toBeInTheDocument()
    await userEvent.click(screen.getByText('Read whole'))
    await waitFor(() => expect(screen.queryByText(/may be missing checks/)).toBeNull())
  })
})

/**
 * The search finds a row by what it shows about where it came from, so a
 * person can check that each file of a zip became a proposed test.
 */
describe('CandidatesSection — searching by source', () => {
  const FILE = 'tests/e2e/login/specs/login-redirect.spec.ts'
  const DOCS = [
    { id: 'd-zip', filename: 'Archive.zip', parts: [{ id: 't1', title: 'redirects after login' }] },
    { id: 'd-doc', filename: 'Leave policy.pdf', parts: [{ id: 'p1', title: 'Apply for leave' }] },
  ]
  const ROWS = [
    { ...makeCandidate({ _id: 'c1', name: 'Redirect', description: 'x', referenceDocId: 'd-zip', sourcePartId: 't1' }), sourceTest: { file: FILE, title: 'redirects after login' } },
    { ...makeCandidate({ _id: 'c2', name: 'Whole file', description: 'x', referenceDocId: 'd-zip' }), sourceTest: { file: 'tests/e2e/home.spec.ts' } },
    makeCandidate({ _id: 'c3', name: 'Ask', description: 'x', referenceDocId: 'd-doc', sourcePartId: 'p1', tags: ['search'] }),
    makeCandidate({ _id: 'c4', name: 'From issue', description: 'x', linkedProvider: 'jira', linkedDisplayKey: 'SHOP-41' }),
    makeCandidate({ _id: 'c5', name: 'By hand', description: 'x', source: 'user-created' }),
    { ...makeCandidate({ _id: 'c6', name: 'Zip gone', description: 'x', wasOrphaned: true }), referenceDocId: null, sourceTest: { file: FILE, title: 'redirects after login' } },
  ]
  const NAMES = ROWS.map(r => r.name)
  const listed = () => NAMES.filter(name => screen.queryByText(name) !== null)
  const type = async (text: string) => {
    const box = screen.getByPlaceholderText('Search tests…')
    await userEvent.clear(box)
    await userEvent.type(box, text)
  }
  async function open(props: Partial<Parameters<typeof CandidatesSection>[0]> = {}) {
    apiState.listCandidates.mockResolvedValueOnce(ROWS)
    const view = render(<CandidatesSection appId="app-1" referenceDocs={DOCS} {...props} />)
    await screen.findByText(/^Showing /)
    return view
  }

  it.each([
    ["a zip's name", 'ARCHIVE.z', ['Redirect', 'Whole file']],
    ['a file', 'login-redirect.spec.ts', ['Redirect']],
    ['a folder', 'e2e/login', ['Redirect']],
    ['a file on no badge', 'home.spec', ['Whole file']],
    ["a test's own title", 'after login', ['Redirect']],
    ["a document's name", 'policy.PDF', ['Ask']],
    ['a requirement', 'apply for', ['Ask']],
    ["an issue's key", 'shop-41', ['From issue']],
    ['a test added by hand', 'added man', ['By hand']],
    ['a deleted document', 'deleted doc', ['Zip gone']],
    ['a name, as before', 'whole', ['Whole file']],
    ['spaces around the words', '  apply  for ', ['Ask']],
    ['words from two texts', 'Archive.zip redirects', []],
    ['nothing the rows say', 'zzz', []],
  ])('finds the rows by %s, and counts them', async (_, text, names) => {
    await open()
    await type(text)
    expect(listed()).toEqual(names)
    expect(screen.getByText(new RegExp(`^Showing ${names.length} of 6`))).toBeInTheDocument()
  })

  it('narrows the list together with the filters', async () => {
    await open({ referenceDocId: 'd-zip' })
    await type('e2e')
    expect(listed()).toEqual(['Redirect', 'Whole file'])
    await type('policy')
    expect(listed()).toEqual([])
    cleanup()

    await open()
    await chooseOptionAsUser(userEvent, selectShowing('All tags'), 'search')
    await type('e2e')
    expect(listed()).toEqual([])
    await type('apply')
    expect(listed()).toEqual(['Ask'])
  })

  it('keeps the totals after the count as they are', async () => {
    const status = { ...makeStatus(), summary: { total: 6, proposed: 3, planned: 1, scripted: 2, ready: 0 } }
    await open({ variants: [{ id: 'v-1', name: 'Prod' }], selectedVariantId: 'v-1', scriptedStatus: status })
    await type('e2e')
    expect(screen.getByText(/^Showing /)).toHaveTextContent('Showing 2 of 6 in Prod · 0 ready · 2 scripted · 1 planned · 3 proposed')
  })

  it('follows a file name and a requirement that change, with no more typing', async () => {
    const view = await open()
    await type('2027')
    expect(listed()).toEqual([])
    view.rerender(<CandidatesSection appId="app-1" referenceDocs={[DOCS[0]!, { ...DOCS[1]!, filename: 'Policy 2027.pdf' }]} />)
    expect(listed()).toEqual(['Ask'])
    view.rerender(<CandidatesSection appId="app-1" referenceDocs={[{ ...DOCS[0]!, parts: [{ id: 't1', title: '2027 redirects' }] }, DOCS[1]!]} />)
    expect(listed()).toEqual(['Redirect'])
  })

  it("follows the tracker's name when it loads after the list", async () => {
    const { invalidateTrackerDescriptors } = await import('@/hooks/useTrackerDescriptors')
    invalidateTrackerDescriptors()
    let load!: (list: unknown[]) => void
    apiState.listProviders.mockReturnValueOnce(new Promise<unknown[]>(resolve => { load = resolve }))
    apiState.listCandidates.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'No key', linkedProvider: 'jira' })])
    render(<CandidatesSection appId="app-1" referenceDocs={[]} />)
    await screen.findByText('No key')
    await type('cloud')
    expect(screen.queryByText('No key')).toBeNull()
    load([{ provider: 'jira', displayName: 'Jira Cloud' }])
    expect(await screen.findByText('No key')).toBeInTheDocument()
    invalidateTrackerDescriptors()
  })

  it('reads the sources once while a person types', async () => {
    let reads = 0
    const parts = [{ id: 't1', get title() { reads += 1; return 'redirects after login' } }]
    apiState.listCandidates.mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) =>
      makeCandidate({ _id: `c${i}`, name: `Row ${i}`, referenceDocId: 'd-zip', sourcePartId: 't1' })))
    const docs = [{ id: 'd-zip', filename: 'Archive.zip', parts }]
    render(<CandidatesSection appId="app-1" referenceDocs={docs} />)
    await screen.findByText(/^Showing 20 of 20/)
    const before = reads
    await type('redirects')
    expect(screen.getByText(/^Showing 20 of 20/)).toBeInTheDocument()
    expect(reads).toBe(before)
  })
})
