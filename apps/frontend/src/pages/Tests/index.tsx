/**
 * /workspaces/:wsId/tests — unified Tests page.
 *
 * Collapses the prior `/test-plan` + `/test-suites` pages into one
 * screen. Sidebar lists every test in the workspace (search +
 * filters + Group-by: Suite / None / Status / Intent); the right
 * pane swaps content based on what the sidebar selected:
 *
 *   - **Test selected** → side-by-side "What it does" (English plan)
 *     + "How it runs" (Monaco-rendered Playwright spec). Multi-suite
 *     chips on the header for membership editing. View toggle
 *     (Side-by-side / English / Script) + Read/Edit modes.
 *   - **Suite selected** → suite metadata + drag-reorderable member
 *     list + "Add tests" picker + read-only chips for replay
 *     templates that bind this suite.
 *
 * Composition lives at the suite level and uses the same page
 * shell — no third "compose" mode. The pane just shows different
 * content based on selection.
 *
 * **State split:**
 *   - URL-backed (`useTestsSelection`, deep-linkable): selected
 *     entity, group-by dimension, sort.
 *   - localStorage-backed (`usePersistedState` calls inside the
 *     sidebar component): filter dropdowns, selected tags.
 *
 * **Data loading:** centralized in `useTestsData()` — three
 * parallel API calls, indexed for cheap lookup from the sidebar +
 * detail panes. Hand-rolled `useEffect`+`useState` matches the
 * surrounding test-family pages (React Query reserved for the
 * dashboard subtree per convention).
 *
 * **Old route migration:** in the cutover commit, `/test-plan`
 * and `/test-suites` become `<Navigate to="../tests" replace />`
 * and the old page files are deleted. Sidebar collapses two
 * entries into one. Matches the prior route-retirement precedent
 * in App.tsx (no deprecation banner).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { FilePlus2, FolderDown, FolderPlus, FolderUp, Folders, Layers, Play, RotateCcw } from 'lucide-react'
import { Button, EmptyState, Tabs, TabsList, TabsTrigger, TabsContent, Tooltip } from '@/components/ui'
import { ConfirmDeleteDialog } from '@/components/ConfirmDeleteDialog'
import { DeleteAllIcon } from '@/components/DeleteAllIcon'
import { TestAuthoringTemplateDialog } from '@/components/TestAuthoringTemplateDialog'
import { ResumeTemplateDialog } from '@/components/ResumeTemplateDialog'
import { ReplayTemplateDialog } from '@/components/ReplayTemplateDialog'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { countUnfinishedForResume } from '@/lib/resumeScope'
import { useManualRunTemplates } from '@/hooks/useManualRunTemplates'
import { useRepoDownload } from './useRepoDownload'
import { activeCountTip, proposedCountTip } from './tabCountTips'
import { SharedStartRun, useStartRun } from './useStartRun'
import { useReferenceDocExtractionPolling } from '@/hooks/useReferenceDocExtractionPolling'
import { useProposedScriptedStatus } from './useProposedScriptedStatus'
import { useCoverage } from '@/hooks/useCoverage'
import { useToast } from '@/hooks/useToast'
import { ResizablePanels } from '@/components/ResizablePanels'
import { CandidatesSection } from '@/components/CandidatesSection'
import { applicationsAPI } from '@/lib/api'
import { invalidateCoverage } from '@/lib/issueCoverage'
import type { ReplayTemplate, TestSuite } from '@/types'
import { REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES } from '@/components/ReferenceDocsSection'
import { DocumentReviewQueue } from '@/components/DocumentPartsReview'
import { useAppContext } from '@/hooks/useAppContext'
import { useCanIWorkspace } from '@/hooks/useCanI'
import { testCasesAPI, testSuitesAPI } from '@/lib/api'
import { cn } from '@/lib/utils'
import { NewSuiteDialog } from './components/NewSuiteDialog'
import { CopyTestsDialog } from './components/CopyTestsDialog'
import { ExportTestsDialog } from './components/ExportTestsDialog'
import { ImportTestsDialog } from './components/ImportTestsDialog'
import { AddExistingTestsDialog } from './components/AddExistingTestsDialog'
import { useUndoCopy } from './useUndoCopy'
import { SuiteDetail } from './components/SuiteDetail'
import { TestDetail } from './components/TestDetail'
import { ReviewDrawer } from './components/ReviewDrawer'
import { TestsSidebar } from './components/TestsSidebar'
import { useTestsData } from './useTestsData'
import { useTestsSelection, parseStage, parseStepParam, type TestsStage } from './useTestsSelection'
import { ProposedSources, type IssueSourceState } from './ProposedSources'

/**
 * The Tests page, started over for each workspace, the way the Runs page is
 * (see `Results`, which explains the choice of key).
 *
 * Switching workspace from the picker lands on Tests, so switching while
 * already here keeps the page open. Its loads have no guard against a late
 * answer, so an answer for the workspace just left could still fill the
 * list. A fresh copy per workspace drops that answer with the old copy,
 * along with everything else the old copy held for the old workspace.
 */
export default function TestsPage() {
  const { workspaceId } = useAppContext()
  return <WorkspaceTestsPage key={workspaceId} />
}

function WorkspaceTestsPage() {
  const {
    selectedApp,
    selectedAppId,
    selectedVariantId,
    selectedVariant,
    variants = [],
    setSelectedAppId,
    setSelectedVariantId,
    refreshApp,
    workspaceId,
  } = useAppContext()
  const canImportTestData = useCanIWorkspace('testData.write', workspaceId)
  const canCopyCredentials = useCanIWorkspace('credentials.write', workspaceId)
  // Export Tests carries every secret, so it takes both: Testers and Admins
  // have them, Reviewers have neither. The server checks the same two.
  const canReadSecrets = useCanIWorkspace('credentials.readPlaintext', workspaceId)
  const canExportTests = canImportTestData && canReadSecrets
  // Import Tests writes tests, Test Data and logins, so it takes all three:
  // Testers and Admins have them, Reviewers have none. The server checks
  // the same three.
  const canWriteTests = useCanIWorkspace('testCases.write', workspaceId)
  const canImportTests = canWriteTests && canImportTestData && canCopyCredentials
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  /** The app a link handed over on mount, until the page is showing it.
   * The document filter is only checked against an app's documents once
   * this is clear, so a link into another app never has its filter
   * checked against the app that was selected before the switch. */
  const pendingHandoffAppId = useRef<string | null>(searchParams.get('appId'))

  // App + variant handoff URL params. Cross-link
  // sources (today: the Candidates pane's "Open in Tests" button)
  // navigate here with `?appId=<id>&variantId=<id>` to align the
  // global app + variant context with the candidate's scope before
  // the Tests page fetches plans. Both MUST travel together: passing
  // only the variant would silently switch scope to a variant that
  // belongs to a DIFFERENT app than the global header is showing,
  // leaving the user with a mis-routed page. On mount we apply
  // both, then strip both — once
  // applied, leaving the params on the URL would let a header-
  // driven app/variant switch later fight a stale handoff.
  useEffect(() => {
    const handoffAppId = searchParams.get('appId')
    const handoffVariantId = searchParams.get('variantId')
    if (!handoffAppId && !handoffVariantId) return
    if (handoffAppId && handoffAppId !== selectedAppId) {
      setSelectedAppId(handoffAppId)
    }
    if (handoffVariantId && handoffVariantId !== selectedVariantId) {
      setSelectedVariantId(handoffVariantId)
    }
    // Strip both — the AppContext's variants-load effect will
    // reconcile selectedVariantId against the new app's variants
    // (validating-or-clobbering) on the next tick. If the variant
    // doesn't belong to the handoff app (broken inbound link, or
    // the variant got deleted between authoring the link and
    // following it), the reconciliation correctly substitutes the
    // app's first variant — the empty-state UX is honest about
    // the failed handoff at that point.
    setSearchParams(
      (prev) => {
        const out = new URLSearchParams(prev)
        out.delete('appId')
        out.delete('variantId')
        return out
      },
      { replace: true },
    )
    // Intentionally limited deps: the handoff is a one-shot mount-
    // time read. Re-running on every selectedAppId / selectedVariantId
    // change would be wrong — the strip would fight the user's
    // subsequent header-driven switches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const { cases, suites, scriptByCaseId, scriptHealthKnown, reviewsByCaseId, loading, error, reload: reloadCases } = useTestsData()
  // The review a Plan or Script badge opened, in the list or the panel.
  const [openReview, setOpenReview] = useState<{ testCaseId: string; which: 'plan' | 'script' } | null>(null)
  const { selection, groupBy, sortBy, setSelection, setGroupBy, setSortBy } = useTestsSelection()

  // Per-reference-doc filter, carried by the View link on a
  // reference-doc row. Unlike the appId / variantId handoff above this
  // is NOT stripped on mount: it is an active filter the user can see
  // and remove, so it stays in the URL where a reload keeps it and the
  // view stays shareable — the same treatment `?stage=` gets.
  const referenceDocId = searchParams.get('referenceDocId')
  // A dashboard gap row narrows further, to one requirement's proposed tests:
  // a document part (`?partId=`, beside its `referenceDocId`) or an
  // imported issue (`?issueConnectionId=&issueExternalId=`). Kept in the
  // URL like the document filter, for the same reasons.
  const partId = searchParams.get('partId')
  const issueConnectionId = searchParams.get('issueConnectionId')
  const issueExternalId = searchParams.get('issueExternalId')
  const issueFilter = useMemo(
    () => (issueConnectionId && issueExternalId
      ? { connectionId: issueConnectionId, externalId: issueExternalId }
      : null),
    [issueConnectionId, issueExternalId],
  )
  // `?sources=open` (the empty coverage tile's link) opens Sources.
  const openSources = searchParams.get('sources') === 'open'
  function clearReferenceDocFilter() {
    setSearchParams((prev) => {
      const out = new URLSearchParams(prev)
      out.delete('referenceDocId')
      out.delete('partId')
      return out
    }, { replace: true })
  }
  // A document filter for a document the app no longer has (deleted, or
  // from another app) would hide every proposed test behind a chip that
  // shows only an id. Drop it once the right app's documents are in:
  // a missing list means not loaded yet, not an empty one. It also waits
  // until the handoff has taken `appId` and `variantId` out of the
  // address, because two address updates in one render overwrite each
  // other, and this one would put them back.
  const selectedAppDocs = selectedApp?.id === selectedAppId && Array.isArray(selectedApp.referenceDocs)
    ? selectedApp.referenceDocs
    : null
  const handoffInAddress = searchParams.has('appId') || searchParams.has('variantId')
  if (pendingHandoffAppId.current && selectedApp?.id === pendingHandoffAppId.current) {
    pendingHandoffAppId.current = null
  }
  const filterDocMissing = Boolean(
    referenceDocId
      && !pendingHandoffAppId.current
      && !handoffInAddress
      && selectedAppDocs
      && !selectedAppDocs.some(d => d.id === referenceDocId),
  )
  useEffect(() => {
    if (filterDocMissing) clearReferenceDocFilter()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterDocMissing])
  function filterByPart(docId: string, partId: string) {
    setSearchParams((prev) => {
      const out = new URLSearchParams(prev)
      out.set('referenceDocId', docId)
      out.set('partId', partId)
      return out
    }, { replace: true })
  }
  function clearIssueFilter() {
    setSearchParams((prev) => {
      const out = new URLSearchParams(prev)
      out.delete('issueConnectionId')
      out.delete('issueExternalId')
      return out
    }, { replace: true })
  }

  // Lifecycle stage, driven by a stable `?stage=` value.
  const stage = parseStage(searchParams.get('stage'))
  // A link from a run log line opens a test at one of its steps
  // (`testsPageHref`): the step to point out.
  const linkedStep = parseStepParam(searchParams.get('step'))
  function setStage(next: TestsStage) {
    setSearchParams((prev) => {
      const out = new URLSearchParams(prev)
      // Default stage keeps the URL clean; a non-default stage is
      // stamped so refresh + bookmark land back on it. Push (the
      // default, not replace) so browser back/forward steps between
      // stages as distinct history entries.
      if (next === 'active') out.delete('stage')
      else out.set('stage', next)
      return out
    })
  }

  // Scope the Proposed stage to exactly the header-selected
  // variant. Handing CandidatesSection a single-variant list keeps its
  // own variant selector hidden (the global header owns variant choice
  // for BOTH stages) while its coverage strip still names the variant.
  const scopedVariants = useMemo(
    () => (selectedVariant ? [{ id: selectedVariant.id, name: selectedVariant.name }] : undefined),
    [selectedVariant],
  )

  const selectedTest = selection?.kind === 'test'
    ? cases.find((c) => c.id === selection.id) ?? null
    : null
  const selectedSuite = selection?.kind === 'suite'
    ? suites.find((s) => s.id === selection.id) ?? null
    : null

  const [confirmingDeleteAll, setConfirmingDeleteAll] = useState(false)
  /** Whether the unified New Suite dialog is open. The dialog
   * (`NewSuiteDialog`) carries all draft state — name, description,
   * Batch/Workflow toggle, members, step labels, skip-rest — and
   * POSTs a single complete payload on Save. Replaces the prior
   * one-click create + duplicate `+ New Workflow` button that
   * shipped earlier (see the dialog's header docstring for
   * the rationale). */
  const [newSuiteOpen, setNewSuiteOpen] = useState(false)
  const [copyTestsOpen, setCopyTestsOpen] = useState(false)
  /** Whether the Export Tests dialog, which asks for the passphrase, is open. */
  const [exportTestsOpen, setExportTestsOpen] = useState(false)
  const [importTestsOpen, setImportTestsOpen] = useState(false)
  // Add existing tests, on the Proposed tab: one dialog for the Sources
  // row's button and the empty state's link.
  const [addExistingOpen, setAddExistingOpen] = useState(false)
  /** New Test opens the Create Tests settings, so it starts a run that
   * writes tests rather than creating an empty one here. It is the
   * Create Tests the Runs page used to have. */
  const [newTestOpen, setNewTestOpen] = useState(false)
  /** Resume Tests opens the Resume settings, whose Run finishes the tests
   * still unfinished. It moved here from the Runs page, beside the tests
   * it works on. */
  const [resumeOpen, setResumeOpen] = useState(false)
  /** Run Tests opens the Run Tests settings, whose Run starts a run of the
   * tests already written. It moved here from the Runs page, which now
   * only shows runs. */
  const [runTestsOpen, setRunTestsOpen] = useState(false)
  /** The suite whose name should open ready to edit, set by the suite
   * kebab's Rename.
   *
   * Cleared as soon as the selection moves, so returning to the same suite
   * later opens it normally. Without that it stays set forever and every
   * later visit steals focus into the name field for someone who never
   * asked to rename anything (Copilot review). */
  const [renamingSuiteId, setRenamingSuiteId] = useState<string | null>(null)
  const [confirmingDeleteSuite, setConfirmingDeleteSuite] = useState<TestSuite | null>(null)

  /** Renaming applies to the selection it was asked for, and only that
   * one. Any later change of selection drops it. */
  useEffect(() => {
    if (renamingSuiteId && !(selection?.kind === 'suite' && selection.id === renamingSuiteId)) {
      setRenamingSuiteId(null)
    }
  }, [selection, renamingSuiteId])
  const { byKind: manualTemplates, loaded: manualTemplatesLoaded, reload: reloadManualTemplates } = useManualRunTemplates(selectedVariantId)
  const repoDownload = useRepoDownload(selectedAppId ?? '', selectedVariantId ?? undefined)
  const startRun = useStartRun()
  const wp = useWorkspacePath()
  // The Proposed tab's per-variant scripted status. Held here,
  // not inside the section, because the page owns the run lifecycle the
  // status has to follow. Restores the fetch that `Applications.tsx`
  // performed before the section moved here without it.
  const proposedStatus = useProposedScriptedStatus(selectedAppId, selectedVariantId, {
    // The coverage bar must move with the row badges, so every re-read of
    // the status re-reads coverage too.
    onReread: () => { void invalidateCoverage(queryClient) },
    // A finished run can change the suggestions themselves: one it could
    // not write comes back with a reason. Reload the list to show it.
    onRunFinished: () => setProposedRefreshKey(k => k + 1),
  })
  // The Proposed tab's coverage bar reads the one coverage response the
  // dashboard reads. Passed down only when it is for the selected variant.
  const coverageQuery = useCoverage(selectedAppId, selectedVariantId)
  const proposedTestsForVariant =
    coverageQuery.data && coverageQuery.data.variantId === selectedVariantId
      ? coverageQuery.data.proposedTests
      : undefined
  const { refresh: refreshProposedStatus } = proposedStatus
  /** The status snapshot, only when it belongs to the selected variant.
   * The badge, the uncounted filter and the chips all read this, so a
   * variant switch never shows the previous variant's numbers. */
  const statusForVariant =
    proposedStatus.scriptedStatus && proposedStatus.scriptedStatus.variantId === selectedVariantId
      ? proposedStatus.scriptedStatus
      : undefined

  /** Every suggestion of this app, archived ones included, by id: the
   * name and whether it is active. The Suggestion chip on a test reads
   * it. `undefined` while loading or after a failed read, and the chip
   * then stays hidden rather than guessing whether a test is linked. */
  const [suggestionsById, setSuggestionsById] =
    useState<ReadonlyMap<string, { name: string; active: boolean }> | undefined>()
  const [suggestionsKey, setSuggestionsKey] = useState(0)
  useEffect(() => {
    if (!selectedAppId) { setSuggestionsById(undefined); return }
    let cancelled = false
    void applicationsAPI.listCandidates(selectedAppId, { includeInactive: true })
      .then(list => {
        if (!cancelled) setSuggestionsById(new Map(list.map(c => [c._id, { name: c.name, active: c.active }])))
      })
      .catch(() => { if (!cancelled) setSuggestionsById(undefined) })
    return () => { cancelled = true }
  }, [selectedAppId, suggestionsKey])

  // Every change made on the Active tab ends in this reload: deleting a
  // test, deleting them all, saving an edit, adding a test as a
  // suggestion. A deleted test can be the last one linked to a
  // suggestion, so the Proposed tab's statuses are read again too, after
  // the test list, so the read sees the change. Kept as the one `reload`
  // the page hands out, so a new caller cannot forget it.
  const reload = useCallback(async () => {
    await reloadCases()
    refreshProposedStatus()
    setSuggestionsKey(k => k + 1)
  }, [reloadCases, refreshProposedStatus])

  /** "Show them": the Active list narrowed to the tests that count toward
   * no active suggestion. A flag, not a copy of the ids: the ids are read
   * from the current status each render, so the list and the count on the
   * Proposed tab always match, and a test added as a suggestion drops out
   * at once. Cleared on a variant switch, since the ids are per variant. */
  const [showUncounted, setShowUncounted] = useState(false)
  useEffect(() => { setShowUncounted(false) }, [selectedVariantId])
  const uncountedIds = useMemo(
    () => (showUncounted ? new Set(statusForVariant?.uncountedTestIds ?? []) : null),
    [showUncounted, statusForVariant],
  )

  /** A suggestion to open on the Proposed tab, from a test's chip. Rides
   * the URL (`?suggestion=`) with the stage, and is dropped once the
   * section has opened it. */
  const focusSuggestionId = searchParams.get('suggestion')
  function openSuggestion(id: string) {
    setSearchParams((prev) => {
      const out = new URLSearchParams(prev)
      out.set('stage', 'proposed')
      out.set('suggestion', id)
      // A step a run log link pointed out was for another test.
      out.delete('step')
      return out
    })
  }
  const clearFocusSuggestion = useCallback(() => {
    setSearchParams((prev) => {
      const out = new URLSearchParams(prev)
      out.delete('suggestion')
      return out
    }, { replace: true })
  }, [setSearchParams])

  // Advance the document statuses in Sources while they are still
  // being read. This is the third thing a move to this page left behind:
  // the move dropped the scripted-status fetch (restored above), and
  // a later change dropped this loop, which stayed on the Applications page
  // for ten days refreshing a pill that page no longer draws. Hence a
  // tested hook rather than another effect inline in this file.
  //
  // Called before the `selectedApp` guard below, because hooks cannot be
  // conditional; no app simply means nothing to watch.
  useReferenceDocExtractionPolling(
    selectedApp?.referenceDocs,
    () => { void refreshApp(selectedAppId) },
  )

  // Reload the Proposed list whenever a document's read moves on. The
  // polling above refreshes the application, not the list, and a long
  // document saves its tests round by round, so without this the list
  // would only show them on a manual reload. The new tests also change the
  // row badges and the coverage bar, so the status is read again too; that
  // re-read refreshes coverage (see `onReread` above).
  const readSignature = (selectedApp?.referenceDocs ?? [])
    .map(d => `${d.id}:${d.extractionStatus ?? ''}:${d.readProgress?.partsDone ?? ''}:${d.candidateCount ?? ''}`)
    .join('|')
  const [proposedRefreshKey, setProposedRefreshKey] = useState(0)
  const lastReadSignature = useRef(readSignature)
  useEffect(() => {
    if (lastReadSignature.current === readSignature) return
    lastReadSignature.current = readSignature
    setProposedRefreshKey(k => k + 1)
    refreshProposedStatus()
  }, [readSignature, refreshProposedStatus])

  const toast = useToast()
  const undoCopy = useUndoCopy()

  /** Where this app stands with an issue tracker, for the Import issues
   * button on the Proposed tab's Sources panel.
   *
   * Read from the app's integrations, which also say whether the workspace
   * has any tracker connected. A failed read is its own state, so the panel
   * never tells someone to set up what may already be set up: the request
   * failing, the server saying it couldn't list the trackers, or a response
   * missing either part. Best-effort on purpose: a tracker that is down must
   * not stop the suggestions list from loading, which is the thing this tab
   * is actually for. */
  const [issueSource, setIssueSource] = useState<IssueSourceState>({ kind: 'loading' })
  useEffect(() => {
    setIssueSource({ kind: 'loading' })
    if (!selectedAppId) return
    let cancelled = false
    void applicationsAPI.getIntegrations(selectedAppId)
      .then(res => {
        if (cancelled) return
        // Both parts are read before choosing, so a response missing either
        // throws here and lands in the catch below.
        const binding = res.bindings.issueSource ?? null
        const { connections, error } = res.issueTracker
        // A failed read stays failed. A removed connection is the server's
        // word, so it shows whether the workspace has other connections or
        // none.
        setIssueSource(error || !Array.isArray(connections)
          ? { kind: 'failed' }
          : res.bindings.issueSourceConnectionRemoved === true
            ? { kind: 'connectionRemoved' }
            : connections.length === 0
              ? { kind: 'noConnection' }
              : { kind: 'connected', binding, connections })
      })
      .catch(() => { if (!cancelled) setIssueSource({ kind: 'failed' }) })
    return () => { cancelled = true }
  }, [selectedAppId])

  async function deleteAllTests() {
    if (!selectedAppId) return
    await testCasesAPI.deleteAllByApp(selectedAppId)
    setSelection(null)
    setConfirmingDeleteAll(false)
    await reload()
  }

  // Empty state — no app/variant selected. This isn't really a "no
  // tests yet" state; it's an entry-barrier where the operator hasn't
  // picked the scope yet. Keep the title oriented around the action
  // they need to take (pick from the header) rather than implying
  // tests are missing.
  if (!selectedApp || !selectedAppId || !selectedVariantId) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-bold">Tests</h1>
        <EmptyState
          icon={Layers}
          title="Pick an app and variant"
          body="Tests are scoped to a specific app and variant. Choose both from the header above to view this variant's tests."
        />
      </div>
    )
  }

  // The Proposed badge: suggestions still waiting for a test script in
  // this variant (proposed + planned), from the same snapshot as the bar
  // and the summary line. Not shown until that snapshot is in, rather
  // than falling back to the app-wide total, which is a different number.
  const waitingCount = statusForVariant
    ? statusForVariant.summary.proposed + statusForVariant.summary.planned
    : 0
  // The rest of the suggestions: their tests have a script, so they are on
  // the Active tab. The badge's tip names them.
  const withTestsCount = statusForVariant
    ? statusForVariant.summary.scripted + statusForVariant.summary.ready
    : 0
  const variantLabel = selectedVariant?.name ?? 'this variant'

  // Header counters mirror the prior TestPlan summary line — gives
  // the operator quick scale-of-the-page context.
  const counts = cases.reduce(
    (acc, c) => {
      acc[c.status] = (acc[c.status] ?? 0) + 1
      acc.total++
      return acc
    },
    { total: 0 } as Record<string, number>,
  )
  /** What a Resume run would take: planned, blocked, or written with a
   * failing script. Shown on the Resume Tests button. Null when the script
   * list could not be read: which scripts fail is then unknown, and the
   * server may still find work, so the button stays usable and shows no
   * number rather than claiming there is nothing to resume. Computed
   * plainly, like the counts beside it, not with a hook: this runs after
   * the "Pick an app and variant" return, and a hook here would run on
   * some renders and not others, which React refuses. */
  const unfinishedCount = scriptHealthKnown ? countUnfinishedForResume(cases, scriptByCaseId) : null
  // The Active badge counts tests only. A sign-in helper sets up a session
  // and is not a test, so it is left out here, as it is from coverage.
  // `counts.total` still includes helpers, because "Delete all" removes
  // them too and must say how many it will remove. The list shows them, so
  // the tab's tip says how many it leaves out.
  const testCount = cases.filter(c => c.type !== 'fixture').length
  const fixtureCount = counts.total - testCount

  /** After anything changes a document: refresh the application, and ask
   * for coverage again, since a document's type and its confirmed list
   * decide what counts as a requirement or defect. */
  const onDocumentsChange = () => {
    void refreshApp(selectedAppId)
    void invalidateCoverage(queryClient)
  }

  return (
    // One run starting at a time across the page: the toolbar, a test and
    // a suite all start through this instance (see `useStartRun`).
    <SharedStartRun.Provider value={startRun}>
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">Tests</h1>
        <p className="text-sm text-muted-foreground">
          The test lifecycle for {selectedApp.name} · {selectedVariant?.name ?? 'this variant'} — from Proposed to Active.
        </p>
      </div>

      {/* Opens the review popup by itself for each document whose read
          has finished but whose list nobody has confirmed. Here, not in
          the documents list, because that list is only mounted while
          "Manage sources" is open. Keyed by app so a put-off document in
          one app does not carry over to the next. */}
      <DocumentReviewQueue
        key={selectedAppId}
        appId={selectedAppId}
        docs={selectedApp.referenceDocs ?? []}
        onChange={onDocumentsChange}
      />

      {/* Two lifecycle stages. Proposed lists the candidate
          tests the proposer produced (from every source) awaiting
          authoring; Active is today's authored-tests browser. The
          active stage rides a stable `?stage=` value so it survives
          refresh, bookmarking, and back/forward. */}
      <Tabs defaultValue="active" value={stage} onValueChange={(v) => setStage(v as TestsStage)}>
        <TabsList className="w-full justify-start">
          {/* Each tab's tip opens while the pointer is anywhere on the tab,
              or the tab has keyboard focus, in the shared Tooltip. `wrap`
              puts the tab itself inside the tip's wrapper, so the tab stays
              the one control and the tip sits beside it, not inside it. No
              tip (null) when the count needs no explaining. */}
          <Tooltip wrap align="start" content={waitingCount > 0
            ? proposedCountTip(waitingCount, withTestsCount, variantLabel)
            : null}>
            <TabsTrigger value="proposed">
              Proposed
              {waitingCount > 0 && (
                <span className="ml-1.5 text-[10px] text-muted-foreground tabular-nums">
                  {waitingCount}
                </span>
              )}
            </TabsTrigger>
          </Tooltip>
          <Tooltip wrap align="start" content={activeCountTip(testCount, fixtureCount)}>
            <TabsTrigger value="active">
              Active
              {testCount > 0 && (
                <span className="ml-1.5 text-[10px] text-muted-foreground tabular-nums">
                  {testCount}
                </span>
              )}
            </TabsTrigger>
          </Tooltip>
        </TabsList>

        {/* Proposed = the existing CandidatesSection, relocated from the
            Apps page. The list, review/multi-select, provenance,
            and app·variant scoping are unchanged — only its home moved. */}
        <TabsContent value="proposed" className="mt-4 space-y-4">
          {/* The sources (documents, links and issues) live behind
              the "Manage sources" control in CandidatesSection's toolbar
              instead of stacking above the suggested-tests list. They are
              passed as `sourcesPanel`; the page still owns the app, the
              variant, `refreshApp` and the issue-tracker state.

              The reference-doc "View" link still navigates with
              `?referenceDocId=`, which this page reads and passes down as a
              filter on the list below. Importing issues stays IMPORT-only:
              the link to a tracker is set up on the app's integrations tab,
              and the panel's Change button opens that tab's own card. */}
          {/* Keyed by app so nothing from the previous app (its rows, an open
              delete-all dialog and its count) survives a switch in the header.
              Without it, a dialog opened for one app could delete from the next. */}
          {/* One Add existing tests dialog for the Sources row's button and
              the empty state's link. */}
          <AddExistingTestsDialog
            open={addExistingOpen}
            onOpenChange={setAddExistingOpen}
            appId={selectedAppId}
            onAdded={onDocumentsChange}
          />
          <CandidatesSection
            key={selectedAppId}
            refreshKey={proposedRefreshKey}
            appId={selectedAppId}
            appName={selectedApp.name}
            sourcesPanel={
              <ProposedSources
                appId={selectedAppId}
                appName={selectedApp.name}
                selectedVariantId={selectedVariantId ?? undefined}
                docs={selectedApp.referenceDocs ?? []}
                totalOriginalCapBytes={REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES}
                onDocumentsChange={onDocumentsChange}
                issueSource={issueSource}
                // A save in the Proposed tab's settings drawer. The settings
                // box and the list read the saved settings from here.
                onIssueSettingsChange={binding =>
                  setIssueSource(prev => (prev.kind === 'connected' ? { ...prev, binding } : prev))}
                onAddExistingTests={() => setAddExistingOpen(true)}
              />
            }
            onAddExistingTests={() => setAddExistingOpen(true)}
            referenceDocs={selectedApp.referenceDocs}
            referenceDocId={referenceDocId}
            partId={partId}
            onClearReferenceDocFilter={clearReferenceDocFilter}
            onFilterByPart={filterByPart}
            issueFilter={issueFilter}
            onClearIssueFilter={clearIssueFilter}
            openSourcesOnMount={openSources}
            variants={scopedVariants}
            selectedVariantId={selectedVariantId}
            onCandidatesMutated={() => {
              void refreshApp(selectedAppId)
              proposedStatus.refresh()
              setSuggestionsKey(k => k + 1)
            }}
            scriptedStatus={proposedStatus.scriptedStatus}
            proposedTests={proposedTestsForVariant}
            writingCandidateIds={proposedStatus.writingCandidateIds}
            onRunStarted={proposedStatus.onRunStarted}
            onShowUncounted={() => {
              setShowUncounted(true)
              setStage('active')
            }}
            focusCandidateId={focusSuggestionId}
            onFocusCandidateHandled={clearFocusSuggestion}
            highlightStep={linkedStep}
          />
        </TabsContent>

        {/* Active = today's authored browser, behavior unchanged. */}
        <TabsContent value="active" className="mt-4 space-y-4">
          {/* All-tests actions as icons that name themselves on hover.
              The counts summary and the kebab are gone — the
              "Active" tab badge already carries the count, and download /
              delete are direct, visible icons (red for the destructive one)
              rather than buried in a menu. Gating and handlers are the ones
              the labeled buttons and kebab items used.

              Run Tests and Resume Tests sit first, labeled: both moved here
              from the Runs page, beside the tests they work on. Run Tests is
              the solid button, as Run this Test is on one test. With no Run
              Tests settings, its place says so, once the settings have been
              read. Resume's number is what a Resume run would take, and it
              is hidden when the variant has no Resume settings. */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              {manualTemplates.replay ? (
                <span title="Run tests or test suites you already have">
                  {/* Grayed out while the tests load and while a run is
                      starting, and when there is nothing to run. */}
                  <Button size="sm"
                    onPress={() => setRunTestsOpen(true)}
                    disabled={loading || startRun.starting || testCount === 0}>
                    <Play className="h-3.5 w-3.5 mr-1.5" />
                    Run Tests
                  </Button>
                </span>
              ) : manualTemplatesLoaded && (
                <span className="text-xs text-muted-foreground">
                  This variant isn't set up to run tests yet.{' '}
                  <Link to={wp('/applications')} className="text-primary underline underline-offset-2">Open Apps</Link>
                  {' '}to check it.
                </span>
              )}
              {manualTemplates.resume && (
                <>
                  <span title="Finish tests that were started but never completed">
                    {/* Grayed out while the tests load, which includes a
                        variant switch, so the count is never the previous
                        variant's. */}
                    <Button variant="outline" size="sm"
                      onPress={() => setResumeOpen(true)}
                      disabled={!selectedVariantId || loading || unfinishedCount === 0}>
                      <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                      Resume Tests
                      {unfinishedCount !== null && (
                        <span className="ml-1.5 text-[11px] text-muted-foreground tabular-nums">{unfinishedCount}</span>
                      )}
                    </Button>
                  </span>
                  {/* Visible text, not a hover hint: a disabled button never
                      shows its `title`. */}
                  {unfinishedCount === 0 && !loading && (
                    <span className="text-xs text-muted-foreground">Nothing to resume.</span>
                  )}
                </>
              )}
            </div>
            <div className="flex items-center gap-1.5">
            {/* Every icon here shows its name in the shared Tooltip, at once
                on hover or keyboard focus, in place of the browser's slow
                hover label, even while it is grayed out. */}
            <ToolbarIconButton label="New Suite" unavailable={counts.total === 0}
              onPress={() => setNewSuiteOpen(true)}>
              <FolderPlus className="h-4 w-4" />
            </ToolbarIconButton>
            <ToolbarIconButton label="New Test" unavailable={!selectedVariantId || !manualTemplates.generation}
              onPress={() => setNewTestOpen(true)}>
              <FilePlus2 className="h-4 w-4" />
            </ToolbarIconButton>
            <span className="mx-0.5 h-5 w-px bg-border" aria-hidden="true" />
            {/* Export Tests opens the passphrase dialog. A Reviewer sees it
                grayed out, with the reason in its tip. */}
            <ToolbarIconButton label="Export Tests"
              tip={canExportTests ? undefined : "Reviewers can't export tests."}
              unavailable={!canExportTests || repoDownload.loading || !selectedAppId || !selectedVariantId}
              onPress={() => setExportTestsOpen(true)}>
              <FolderDown className="h-4 w-4" />
            </ToolbarIconButton>
            {/* Import Tests opens the import dialog, into the variant shown.
                A Reviewer sees it grayed out, with the reason in its tip. */}
            <ToolbarIconButton label="Import Tests"
              tip={canImportTests ? 'Import tests from another app, workspace or OttoTester install' : "Reviewers can't import tests."}
              unavailable={!canImportTests || !selectedAppId || !selectedVariantId}
              onPress={() => setImportTestsOpen(true)}>
              <FolderUp className="h-4 w-4" />
            </ToolbarIconButton>
            {/* Copies tests and their scripts to another variant of this
                app. Grayed out with no other variant to copy to, or no
                tests to copy. */}
            <ToolbarIconButton label="Copy Tests to another variant"
              unavailable={!selectedAppId || !selectedVariantId || testCount === 0 || variants.length < 2}
              onPress={() => setCopyTestsOpen(true)}>
              <Folders className="h-4 w-4" />
            </ToolbarIconButton>
            <ToolbarIconButton label="Delete all Tests" className="text-destructive hover:text-destructive"
              unavailable={counts.total === 0}
              onPress={() => setConfirmingDeleteAll(true)}>
              <DeleteAllIcon className="h-4 w-4" />
            </ToolbarIconButton>
            </div>
          </div>

          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}

          {!loading && counts.total === 0 && suites.length === 0 ? (
            <EmptyState
              icon={Layers}
              title="No tests yet"
              body="Tests live alongside the variant they target. Press New Test to have OttoTester look around the app and write some, or pick suggested tests on the Proposed tab."
              {...(selectedVariantId && manualTemplates.generation
                ? { action: { label: 'New Test', onPress: () => setNewTestOpen(true) } }
                : {})}
            />
          ) : (
          <div className="h-[calc(100dvh-17rem)] border rounded-lg overflow-hidden">
            <ResizablePanels
              defaultWidth={340}
              minWidth={260}
              maxWidth={520}
              left={
                <TestsSidebar
                  cases={cases}
                  suites={suites}
                  scriptByCaseId={scriptByCaseId}
                  reviewsByCaseId={reviewsByCaseId}
                  onOpenReview={(testCaseId, which) => setOpenReview({ testCaseId, which })}
                  selection={selection}
                  groupBy={groupBy}
                  sortBy={sortBy}
                  onSelect={setSelection}
                  onGroupByChange={setGroupBy}
                  onSortChange={setSortBy}
                  onRenameSuite={(id) => {
                    setSelection({ kind: 'suite', id })
                    setRenamingSuiteId(id)
                  }}
                  onDeleteSuite={setConfirmingDeleteSuite}
                  onlyIds={uncountedIds}
                  onClearOnlyIds={() => setShowUncounted(false)}
                />
              }
              right={
                <div className="h-full bg-card">
                  {/* Right pane swaps based on selection kind:
                      - test → <TestDetail> (English + Monaco)
                      - suite → <SuiteDetail> (members + reorder + chips)
                      - null → "select something" prompt */}
                  {loading ? (
                    <div className="flex items-center justify-center h-full text-muted-foreground">
                      Loading…
                    </div>
                  ) : !selection ? (
                    <div className="flex items-center justify-center h-full text-muted-foreground">
                      Select a test or suite from the sidebar
                    </div>
                  ) : selection.kind === 'test' && selectedTest ? (
                    <TestDetail
                      testCase={selectedTest}
                      merged={scriptByCaseId[selectedTest.id]}
                      allCases={cases}
                      allSuites={suites}
                      onReload={reload}
                      onSelectTest={(id) => setSelection({ kind: 'test', id })}
                      suggestionsById={suggestionsById}
                      onOpenSuggestion={openSuggestion}
                      highlightStep={linkedStep}
                    />
                  ) : selection.kind === 'test' && !selectedTest ? (
                    <div className="flex items-center justify-center h-full text-muted-foreground">
                      Selected test not found — it may have been deleted. Pick another from the sidebar.
                    </div>
                  ) : selection.kind === 'suite' && selectedSuite ? (
                    <SuiteDetail
                      suite={selectedSuite}
                      allCases={cases}
                      scriptByCaseId={scriptByCaseId}
                      onReload={reload}
                      onSelectTest={(id) => setSelection({ kind: 'test', id })}
                      onSuiteDeleted={() => setSelection(null)}
                      autoFocusName={renamingSuiteId === selectedSuite.id}
                      key={`${selectedSuite.id}:${renamingSuiteId === selectedSuite.id ? 'rename' : 'view'}`}
                    />
                  ) : (
                    <div className="flex items-center justify-center h-full text-muted-foreground">
                      Selected suite not found — it may have been deleted. Pick another from the sidebar.
                    </div>
                  )}
                </div>
              }
            />
          </div>
          )}
        </TabsContent>
      </Tabs>

      {confirmingDeleteSuite && (
        <ConfirmDeleteDialog
          title={`Delete "${confirmingDeleteSuite.name}"?`}
          /* The suite goes; the tests in it do not. Saying so matters —
             "delete suite" reads as deleting its contents to anyone who
             has not thought about it. */
          message="This removes the suite. The tests in it stay, and keep any other suites they belong to."
          onConfirm={async () => {
            await testSuitesAPI.delete(confirmingDeleteSuite.id)
            if (selection?.kind === 'suite' && selection.id === confirmingDeleteSuite.id) {
              setSelection(null)
            }
            await reload()
          }}
          onCancel={() => setConfirmingDeleteSuite(null)}
        />
      )}

      {confirmingDeleteAll && (
        <ConfirmDeleteDialog
          title={`Delete all ${counts.total} tests?`}
          /* "from here" is the honest qualifier: the files live in
             a repository, so an engineer can recover them, but nothing in
             the product can — the per-test history needs a test row, and
             after this there are none. */
          message={`This removes every test and every script for "${selectedApp.name}". It cannot be undone from here.`}
          confirmPhrase={selectedApp.name}
          onConfirm={deleteAllTests}
          onCancel={() => setConfirmingDeleteAll(false)}
        />
      )}

      <ExportTestsDialog
        open={exportTestsOpen}
        onOpenChange={setExportTestsOpen}
        variantName={variantLabel}
        exporting={repoDownload.loading}
        onExport={async (passphrase) => {
          const result = await repoDownload.download(passphrase)
          if (result.ok) return true
          // 409 is the server refusing for a reason it states, such as a
          // variant with nothing to export or a login it can't read; its
          // message says what to do. Anything else gets the general one.
          toast({
            title: 'Could not export',
            description: result.status === 409
              ? result.message
              : `Couldn't export the tests for ${variantLabel}. Try again.`,
            variant: 'error',
          })
          return false
        }}
      />

      {/* Mounted only while open, so each opening starts fresh, on the
          variant shown then, with no file or passphrase left from before. */}
      {selectedVariant && importTestsOpen && (
        <ImportTestsDialog
          open={importTestsOpen}
          onOpenChange={setImportTestsOpen}
          applicationId={selectedAppId}
          variants={variants}
          initialTargetId={selectedVariant.id}
          onImported={({ copyId, added, replaced, heldBack, target }) => {
            const shown = target.id === selectedVariantId
            if (shown) void reload()
            // Sticky, since it carries Undo.
            toast({
              title: `Imported ${added + replaced} test${added + replaced === 1 ? '' : 's'} into ${target.name}`,
              description: `${added} new, ${replaced} replaced.${heldBack.length > 0 ? ` ${heldBack.length} held back.` : ''} Run them to check them.`,
              variant: 'success',
              kind: 'sticky',
              actions: [{
                label: 'Undo',
                onAction: () => {
                  void undoCopy(copyId, target.name, 'import').then(ok => {
                    if (ok && shown) void reload()
                  })
                },
              }],
            })
          }}
        />
      )}

      {selectedVariant && (
        <CopyTestsDialog
          open={copyTestsOpen}
          onOpenChange={setCopyTestsOpen}
          applicationId={selectedAppId}
          source={selectedVariant}
          variants={variants}
          cases={cases}
          suites={suites}
          canImportTestData={canImportTestData}
          canCopyCredentials={canCopyCredentials}
          onCopied={({ copyId, added, replaced, target }) => {
            // Sticky, since it carries Undo.
            toast({
              title: `Copied ${added + replaced} test${added + replaced === 1 ? '' : 's'} to ${target.name}`,
              description: `${added} new, ${replaced} replaced. They start unverified there. Run them on ${target.name} to check them.`,
              variant: 'success',
              kind: 'sticky',
              actions: [{ label: 'Undo', onAction: () => { void undoCopy(copyId, target.name) } }],
            })
          }}
        />
      )}

      <NewSuiteDialog
        open={newSuiteOpen}
        onOpenChange={setNewSuiteOpen}
        applicationId={selectedAppId}
        variantId={selectedVariantId}
        allCases={cases}
        onCreated={async (created) => {
          await reload()
          // Jump selection to the new suite so the operator lands in
          // detail view with the newly-created suite focused.
          setSelection({ kind: 'suite', id: created.id })
        }}
      />

      {/* New Test opens the Create Tests settings: the same editor
          the settings list and the Proposed tab open, so there is one place
          those settings live. It is the Create Tests the Runs page used to
          have. Saving here starts nothing; the dialog's own Run does. */}
      {newTestOpen && selectedVariantId && manualTemplates.generation && (
        <TestAuthoringTemplateDialog
          template={manualTemplates.generation}
          allTemplates={[]}
          appId={selectedAppId ?? ''}
          variantId={selectedVariantId}
          // Named for the button, not the settings it opens.
          title="New Test"
          onClose={() => setNewTestOpen(false)}
          onSaved={() => { setNewTestOpen(false); void reload() }}
          /* Without this the dialog offers Save and Cancel only, so New
             Test would open settings you can edit but never run from —
             which is not what the button says (Codex review). */
          launch={async (settings) => {
            setNewTestOpen(false)
            await startRun.start(
              manualTemplates.generation!.id,
              'Writing tests…',
              settings,
            )
          }}
        />
      )}

      {/* Run Tests opens the Run Tests settings, the same dialog the Runs
          page used. Its Run starts the run and goes to watch it, like New
          Test above. The suites are this variant's, so Which tests offers
          no other app's suite. Saving re-reads the settings. */}
      {runTestsOpen && selectedVariantId && selectedAppId && manualTemplates.replay && (
        <ReplayTemplateDialog
          template={manualTemplates.replay as unknown as ReplayTemplate}
          variantId={selectedVariantId}
          applicationId={selectedAppId}
          suites={suites}
          onClose={() => setRunTestsOpen(false)}
          onSaved={() => { void reloadManualTemplates() }}
          launch={async (settings) => {
            setRunTestsOpen(false)
            await startRun.start(
              manualTemplates.replay!.id,
              'Running tests…',
              settings,
            )
          }}
        />
      )}

      {/* Resume Tests opens the Resume settings, the same dialog and footer
          the Runs page used. Its Run starts the run and goes to watch it,
          like New Test above. */}
      {resumeOpen && selectedVariantId && selectedAppId && manualTemplates.resume && (
        <ResumeTemplateDialog
          template={manualTemplates.resume}
          variantId={selectedVariantId}
          applicationId={selectedAppId}
          onClose={() => setResumeOpen(false)}
          onSaved={() => { /* the run starts from `launch`; nothing to reload here */ }}
          launch={async (settings) => {
            setResumeOpen(false)
            await startRun.start(
              manualTemplates.resume!.id,
              'Resuming tests…',
              settings,
            )
          }}
        />
      )}
      <ReviewDrawer open={openReview} onClose={() => setOpenReview(null)} />
    </div>
    </SharedStartRun.Provider>
  )
}

/** An icon button in the toolbar, with its name (or `tip`) in the shared
 * Tooltip. When it can't be used it is grayed out with `aria-disabled`, not
 * `disabled`: a disabled button takes no focus or hover, so its tip would
 * never show. A click on it then does nothing. */
function ToolbarIconButton({ label, tip, unavailable, className, onPress, children }: {
  label: string
  tip?: string
  unavailable: boolean
  className?: string
  onPress: () => void
  children: ReactNode
}) {
  return (
    <Tooltip wrap content={tip ?? label}>
      <Button variant="ghost" size="icon-sm" aria-label={label}
        aria-disabled={unavailable || undefined}
        className={cn(unavailable && 'opacity-50 cursor-default hover:bg-transparent hover:text-foreground', className)}
        onPress={() => {
          if (!unavailable) onPress()
        }}>
        {children}
      </Button>
    </Tooltip>
  )
}
