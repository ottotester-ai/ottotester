/**
 * Right-pane content for the unified Tests page when a test is
 * selected.
 *
 * Replaces the entire right column of the old TestPlan.tsx,
 * preserving every existing capability AND adding two new toggles:
 *
 *   - **View toggle** (Test Case / Test Script / Side-by-side) —
 *     operator decides whether to scan the Playwright code, the
 *     English plan, or both at once. Default is Test Script (the
 *     code is what executes and what fails). Side-by-side splits
 *     the body via `<ResizablePanels>`; the other modes render a
 *     single scrollable column. Internal `ViewMode` values stay
 *     `'side-by-side' | 'english' | 'script'` (the persisted
 *     localStorage key uses these); only the visible labels and
 *     the button order changed.
 *   - **Read / Edit toggle** — Read renders description / steps /
 *     expected as text (and Monaco read-only); Edit swaps in
 *     `<Textarea>`s for those + Monaco editable + a Save button.
 *
 * **Preserved from TestPlan parity:**
 *   - Inline selectors for priority (P0–P3), intent, role (sourced
 *     from variant credentials); these save immediately on change.
 *   - Multi-suite chips on the header (new in unified) — also
 *     immediate save per toggle.
 *   - Tags editor (add via text input, remove via × per chip).
 *   - Fixture badges + source-library tag + workflow text.
 *   - Fixture relationships: depends-on for regular tests,
 *     used-by for fixtures, with cross-links that navigate the
 *     sidebar selection.
 *   - Page-snapshots accordion (per-step DOM dumps).
 *   - Blocked-reason callout.
 *   - Delete button with confirmation dialog.
 *
 * **Save semantics:**
 *   - Inline selectors (priority/intent/role/tags/suite-membership):
 *     immediate save per change. Matches TestPlan's existing pattern.
 *   - Edit-mode body fields (description/steps/expected/scriptCode):
 *     buffered into a draft state, persisted on Save button click.
 *     This avoids per-keystroke API spam and gives the operator a
 *     clear "I've changed something — commit?" moment.
 *
 * The pane reloads its parent's data via `onReload()` after every
 * successful mutation so the sidebar's health-icon / status pill
 * stay in sync.
 */
import { type ReactNode, useEffect, useId, useMemo, useState } from 'react'
import { PanelRight, Pencil, Play, Wrench } from 'lucide-react'
import {
  Camera,
  ChevronDown,
  ChevronRight,
  RotateCcw,
  History,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { CopyIconButton } from '@/components/CopyIconButton'
import { formatDateTime, listInWords, scrollIntoViewOnMount } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { foldRoleName, isSignInStep } from '@ottotester/shared-types'
import { PrioritySelect } from '@/components/PrioritySelect'
import { IntentSelect } from '@/components/IntentSelect'
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Chip,
  Disclosure,
  DisclosurePanel,
  DisclosureTrigger,
  Select,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  buttonVariants,
} from '@/components/ui'
import { ResizablePanels } from '@/components/ResizablePanels'
import { useAppContext } from '@/hooks/useAppContext'
import { useIdentityReady } from '@/hooks/useIdentity'
import { usePersistedState } from '@/hooks/usePersistedState'
import { applicationsAPI, systemFixturesAPI, testCasesAPI, testDataAPI, testPlansAPI, type TestCaseRevision } from '@/lib/api'
import { useToast } from '@/hooks/useToast'
import { useManualRunTemplates } from '@/hooks/useManualRunTemplates'
import { ResumeTemplateDialog } from '@/components/ResumeTemplateDialog'
import { ReplayTemplateDialog } from '@/components/ReplayTemplateDialog'
import { useStartRun } from '../useStartRun'
import { describePhases, phaseLabel } from '@/lib/runPhases'
import type { McpStep, PipelinePhase, PlanTestCase, ReplayTemplate, TestCase, TestSuite } from '@/types'
import { buildTestCaseSaveBody } from './testCaseSaveBody'
import { renderAssertion } from '@/types'
import { MonacoCodePane } from './MonacoCodePane'
import { MultiSuiteChips } from './MultiSuiteChips'
import { TestDataBanner } from './TestDataBanner'
import { SaveCommitDialog } from './SaveCommitDialog'
import { HistoryPanel } from './HistoryPanel'
import { useUndoCopy } from '../useUndoCopy'
import { FixHistoryPanel, fixSummary } from './FixHistoryPanel'
import { DiffPane } from './DiffPane'
import { RestoreCommitDialog } from './RestoreCommitDialog'
import { McpStepsEditor, findSavedNumberProblems, mcpStepsEqual } from './McpStepsEditor'
import { buildPrerequisiteLinks } from '../prerequisiteLinks'
import type { TestCaseHistoryEntry } from '@/lib/api'

type ViewMode = 'side-by-side' | 'english' | 'script'
type EditMode = 'read' | 'edit'


/** One label/value row in the Details drawer: the field name on
 * the left, its value or control on the right. */
function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 py-2 border-b border-dashed border-border/60">
      <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">{label}</span>
      <div className="min-w-0 text-right text-xs">{children}</div>
    </div>
  )
}

export interface TestDetailProps {
  testCase: PlanTestCase
  merged: TestCase | undefined
  allCases: PlanTestCase[]
  allSuites: TestSuite[]
  onReload: () => void | Promise<void>
  /** Sidebar selection callback so depends-on / used-by chips can
   * cross-navigate without leaving the page. */
  onSelectTest: (id: string) => void
  /** Every suggestion of the app, archived ones included, by id. Drives
   * the Suggestion chip. `undefined` while unknown: the chip then stays
   * hidden rather than guessing whether this test is linked. */
  suggestionsById?: ReadonlyMap<string, { name: string; active: boolean }>
  /** A step to point out, from 1: a link from a run log line opened the
   * test at it. It's marked and scrolled into view. */
  highlightStep?: number
  /** Open a suggestion on the Proposed tab. */
  onOpenSuggestion?: (candidateId: string) => void
}

/** What "Add as a suggestion" reused, said on screen. A new suggestion
 * needs no explanation; reusing one with the same text does, and an
 * archived one needs a way to restore it. */
type SuggestionNotice =
  | { kind: 'existing'; name: string }
  | { kind: 'archived'; id: string; name: string }

/** One saved login as the Auth dropdown lists it: its fixed name, which is
 * what a test stores, and its current roles as the label. */
export interface SavedLoginChoice {
  key: string
  roles: string[]
  label: string
}

/** The variant's saved logins as dropdown entries, one per login, labeled
 * with its current roles. A login saved before fixed names existed is
 * named by its first role; one with no name at all can't be picked. */
export function toLoginChoices(credentials: ReadonlyArray<{ key?: string; roles?: string[] }>): SavedLoginChoice[] {
  const out: SavedLoginChoice[] = []
  for (const c of credentials) {
    const roles = (c.roles ?? []).map((r) => r.trim()).filter(Boolean)
    const key = (c.key ?? '').trim() || roles[0]
    if (!key) continue
    out.push({ key, roles, label: roles.length > 0 ? roles.join(', ') : key })
  }
  return out
}

/** The saved login a test's stored role names, matched the way the server
 * matches it: the login's fixed name first, then its current roles,
 * ignoring capitals and surrounding spaces. Undefined when none matches,
 * which the dropdown shows as "(not in credentials)". */
export function findLoginChoice(logins: readonly SavedLoginChoice[], role: string): SavedLoginChoice | undefined {
  const wanted = foldRoleName(role)
  if (!wanted) return undefined
  return logins.find((l) => foldRoleName(l.key) === wanted) ?? logins.find((l) => l.roles.some((r) => foldRoleName(r) === wanted))
}

export function TestDetail({
  testCase,
  merged,
  allCases,
  allSuites,
  onReload,
  onSelectTest,
  suggestionsById,
  onOpenSuggestion,
  highlightStep,
}: TestDetailProps) {
  const tz = useUserTimezone()
  const toast = useToast()
  const { selectedAppId, selectedVariantId, selectedVariant } = useAppContext()
  const undoCopy = useUndoCopy()
  const { user } = useIdentityReady()
  const descriptionHeadingId = useId()

  // View / Edit modes are operator-muscle-memory across page
  // reloads — localStorage, not URL. Default view = 'script' so the
  // first thing the operator sees is the Playwright code that's
  // going to run (the English plan is the source spec; the script
  // is what gets executed and what fails).
  const [savedViewMode, setSavedViewMode] = usePersistedState<ViewMode>('tests-view-mode', 'script')
  const [savedEditMode, setSavedEditMode] = usePersistedState<EditMode>('tests-edit-mode', 'read')
  // A link that opened the test at a step shows that step for this visit:
  // the plan in read view, beside the script when the script-only view was
  // picked. The saved choices are left alone, and come back once the person
  // picks a view or mode, or opens the test without a step.
  const linkVisitOf = (step: number | undefined) => (step !== undefined ? `${testCase.id}:${step}` : null)
  const [linkVisit, setLinkVisit] = useState<string | null>(() => linkVisitOf(highlightStep))
  useEffect(() => {
    setLinkVisit(linkVisitOf(highlightStep))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightStep, testCase.id])
  const followingLink = linkVisit !== null && linkVisit === linkVisitOf(highlightStep)
  const viewMode: ViewMode = followingLink && savedViewMode === 'script' ? 'side-by-side' : savedViewMode
  const editMode: EditMode = followingLink ? 'read' : savedEditMode
  const setViewMode = (next: ViewMode) => { setLinkVisit(null); setSavedViewMode(next) }
  const setEditMode = (next: EditMode) => { setLinkVisit(null); setSavedEditMode(next) }
  // Details drawer open/closed. Per-browser, same as the View
  // and Mode toggles above — a layout preference, not per-user state.
  const [detailsOpen, setDetailsOpen] = usePersistedState<boolean>('tests-details-open', false)

  // Edit-mode draft state — buffered until Save. Re-seeded any
  // time the selected case changes OR the underlying data
  // refreshes (matches TestPlan's draft reset behavior).
  //
  // The canonical step shape is `McpStep[]`; the editor
  // operates on it directly instead of a flat string-list draft.
  const [draftName, setDraftName] = useState(testCase.name)
  const [draftDescription, setDraftDescription] = useState(testCase.description ?? '')
  const [draftMcpSteps, setDraftMcpSteps] = useState<McpStep[]>(testCase.mcpSteps ?? [])
  const [draftScript, setDraftScript] = useState(merged?.scriptCode ?? '')
  useEffect(() => {
    setDraftName(testCase.name)
    setDraftDescription(testCase.description ?? '')
    setDraftMcpSteps(testCase.mcpSteps ?? [])
    setDraftScript(merged?.scriptCode ?? '')
  }, [testCase.id, testCase.name, testCase.description, testCase.mcpSteps, merged?.scriptCode])

  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Is the buffered draft different from the canonical source? Save
  // is disabled when not — there's nothing to commit, and exposing a
  // live Save button on a clean form invites a dialog → empty commit.
  // Steps are deep-compared via `mcpStepsEqual` so per-step `expect[]`
  // re-orderings or empty-string differences surface as dirty (or not)
  // exactly as the renderer/editor would treat them.
  const dirty = useMemo(() => {
    return (
      draftName !== testCase.name ||
      draftDescription !== (testCase.description ?? '') ||
      draftScript !== (merged?.scriptCode ?? '') ||
      !mcpStepsEqual(draftMcpSteps, testCase.mcpSteps ?? [])
    )
  }, [draftName, draftDescription, draftMcpSteps, draftScript, testCase.name, testCase.description, testCase.mcpSteps, merged?.scriptCode])

  // The variant's saved logins for the Auth dropdown, each listed once by
  // its current roles. Loaded once per variant change. Quietly empty on
  // failure — the dropdown still works (you just get the bare
  // "unauthenticated" option).
  const [availableLogins, setAvailableLogins] = useState<SavedLoginChoice[]>([])
  // The login this test signs in with: its stored role is the login's fixed
  // name, or a name saved before those existed.
  const testLogin = testCase.role ? findLoginChoice(availableLogins, testCase.role) : undefined
  const [retrying, setRetrying] = useState(false)
  useEffect(() => {
    if (!selectedVariantId) {
      setAvailableLogins([])
      return
    }
    let cancelled = false
    testDataAPI
      .get(selectedVariantId)
      .then((doc: { credentials?: Array<{ key?: string; roles?: string[] }> }) => {
        if (cancelled) return
        setAvailableLogins(toLoginChoices(doc.credentials ?? []))
      })
      .catch(() => !cancelled && setAvailableLogins([]))
    return () => {
      cancelled = true
    }
  }, [selectedVariantId])

  // Tags editor — open/close toggle + the staging text for a new tag.
  const [editingTags, setEditingTags] = useState(false)
  const [newTag, setNewTag] = useState('')

  // Snapshots accordion (per-step DOM dumps). Top-level collapse
  // + nested per-step expansion.
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false)
  const [expandedSnapshotIndex, setExpandedSnapshotIndex] = useState<number | null>(null)

  // Delete confirmation modal.
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // The tests that need this one to run first, asked for when the delete
  // dialog opens, so it can warn before they stop running (ADR 0041). Null
  // until the answer comes, or when it can't be had: the dialog is then
  // today's, and the delete still blocks those tests on the server.
  // Not `buildPrerequisiteLinks`: that holds only the tests that link
  // straight to this one in this plan, and the warning names every test
  // that would stop, through another test or in another plan too.
  const [neededBy, setNeededBy] = useState<{ tests: Array<{ id: string; name: string }> } | null>(null)
  const [checkingNeeds, setCheckingNeeds] = useState(false)
  useEffect(() => {
    if (!confirmingDelete || !selectedAppId || !selectedVariantId) return
    let cancelled = false
    setNeededBy(null)
    setCheckingNeeds(true)
    testPlansAPI.neededBy(selectedAppId, selectedVariantId, testCase.id)
      .then(r => { if (!cancelled) setNeededBy(r) })
      .catch(() => { /* today's dialog */ })
      .finally(() => { if (!cancelled) setCheckingNeeds(false) })
    return () => { cancelled = true }
  }, [confirmingDelete, selectedAppId, selectedVariantId, testCase.id])
  const needing = neededBy?.tests ?? []

  // Save-with-commit-message dialog. Opened by the Save button in
  // Edit mode; the actual save runs inside the dialog's onSubmit so
  // the dialog can close on success.
  const [commitDialogOpen, setCommitDialogOpen] = useState(false)

  // Version-history side panel + selected revision. When historyOpen
  // is false the right area renders the live Monaco unchanged. When
  // historyOpen is true the side panel is visible; when a row is
  // selected, the script column is replaced with a DiffPane.
  const [historyOpen, setHistoryOpen] = useState(false)
  // Fix history side panel. It takes the same spot as Version history, so
  // opening one closes the other.
  const [fixesOpen, setFixesOpen] = useState(false)
  const [selectedHistorySha, setSelectedHistorySha] = useState<string | null>(null)
  // Restore confirmation. HistoryPanel hands us the row data + the
  // current commit's sha (so the dialog can detect plan divergence
  // via two parallel revision fetches without a HEAD-ref endpoint).
  /** Settings for a run this person starts and watches. `replay` is the
   * kind that runs tests that already exist, which is what this button
   * does. Absent when the variant has none, and then the button is not
   * offered at all. */
  const { byKind: manualTemplates } = useManualRunTemplates(selectedVariantId)
  const replayTemplateId = manualTemplates.replay?.id
  const resumeTemplateId = manualTemplates.resume?.id
  /** Which stages each button will run. Read from the template the
   * button uses, so an edited one tells the truth. Run and fix is the case
   * this exists for: it overrides the saved phases with execute + heal, so
   * it skips Plan and Generate and nothing said so. Run this Test shows no
   * line: it only runs, so the line repeated the button. */
  /** Write this test must include the writing step, even when the saved
   * Resume Tests settings leave it out (a run-and-heal-only template would
   * otherwise "write" nothing). Null means the saved settings already
   * write, so nothing is overridden. */
  const writePhases = useMemo(() => {
    const saved = manualTemplates.resume?.phaseFilter ?? []
    if (saved.length === 0 || saved.includes('generate')) return null
    return ['generate', ...saved]
  }, [manualTemplates.resume])
  const writeThisTestStages = writePhases
    ? writePhases.map(p => phaseLabel(p as Parameters<typeof phaseLabel>[0])).join(' → ')
    : describePhases(manualTemplates.resume)
  const runAndFixStages = [phaseLabel('execute'), phaseLabel('heal')].join(' → ')
  const startRun = useStartRun()
  const startingRun = startRun.starting

  /** What "Run and fix" lays over the saved Resume Tests settings, for one
   * run only.
   *
   * Not a fourth saved template: it appears per test and nowhere else, so
   * there is nothing to edit and nothing to keep. The trace is always on
   * because the trace is what the fixer reads to work out what broke — a
   * cost on an ordinary run, the input here. The timeouts are double the
   * usual so a test that failed only because the app was slow is not
   * diagnosed as broken and "fixed" into something wrong. Console and
   * network errors are reported for the same reason: they are often the
   * actual cause.
   *
   * How many attempts a run makes is NOT set here. The healer caps itself
   * at MAX_HEAL_ATTEMPTS, so every caller inherits one limit rather than
   * competing with a second. */
  const RUN_AND_FIX_SETTINGS = {
    phaseFilter: ['execute', 'heal'],
    playwrightTimeout: 60_000,
    assertionTimeout: 15_000,
    captureTrace: 'always',
    logLevel: 'debug',
    testDataMode: 'off',
    reportConsoleErrors: true,
    reportNetworkErrors: true,
  } as const

  /** Whether the Run this Test settings are open. */
  const [runThisTestOpen, setRunThisTestOpen] = useState(false)

  /** Run this one test, after showing its settings.
   *
   * Opens the saved Run Tests settings for this test, as Write this Test
   * and Run and Fix open theirs, so what the run will use is on screen
   * before it starts. Their Run sends what is on screen and this test's id
   * as a one-run override, so what Run Tests does next time is unchanged
   * (the trigger can do this, and the server refuses an
   * override on anything but the manual pool). Nothing here writes. */
  function handleRunThisTest() {
    if (!replayTemplateId || startingRun) return
    setRunThisTestOpen(true)
  }

  /** Which one-test settings are open: Write this Test or Run and Fix.
   *
   * Both buttons open the Resume settings for this test before anything
   * starts, so what the run will do is on screen first, as it is for every
   * other button that writes or fixes a test. The settings start from what
   * the button sends, and their Run starts it; nothing is saved. */
  const [oneTestRun, setOneTestRun] = useState<'write' | 'fix' | null>(null)

  /** Run it, then try to fix it if it fails. */
  function handleRunAndFix() {
    if (!resumeTemplateId || startingRun) return
    setOneTestRun('fix')
  }

  /** Write the test that has not been written yet.
   *
   * Same shape as running one: the saved Resume Tests settings with this
   * test's id sent for one run. The scope is what makes the button mean
   * the test on screen — a resume otherwise takes the oldest unfinished
   * case within its cap, so without it this would write a different test
   * and nothing would say so. */
  function handleWriteThisTest() {
    if (!resumeTemplateId || startingRun) return
    setOneTestRun('write')
  }

  /** Start a run for just this test. The hook owns triggering, saying so
   * and going to the run — shared with New Test on the page above, which
   * wants exactly the same three things. */
  async function startScopedRun(
    templateId: string,
    startedMessage: string,
    extraSettings: Record<string, unknown> = {},
  ) {
    await startRun.start(templateId, startedMessage, {
      ...extraSettings,
      // LAST, so it cannot be overridden. This helper means "run THIS
      // test"; a caller that could widen the selection would start a run
      // against tests the operator did not press the button on, and the
      // run would look entirely normal (Copilot review).
      testCaseIds: [testCase.id],
    })
  }

  const [restoreTarget, setRestoreTarget] = useState<
    { revision: TestCaseHistoryEntry; currentSha: string } | null
  >(null)
  const [restoring, setRestoring] = useState(false)
  // Bumped after a successful restore so HistoryPanel's `key` changes,
  // forcing a remount + refetch. Without this the panel keeps its
  // stale `entries`, the old HEAD still reads as "current" + restore
  // remains offered on it, until the operator closes and reopens the
  // panel. (Copilot review on the restore PR.)
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0)
  type RevisionState =
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'ready'; revision: TestCaseRevision }
    | { kind: 'missing' }
    | { kind: 'error'; message: string }
  const [revisionState, setRevisionState] = useState<RevisionState>({ kind: 'idle' })

  // "Add as a suggestion" (and the Restore its notice may offer).
  const [addingSuggestion, setAddingSuggestion] = useState(false)
  const [suggestionNotice, setSuggestionNotice] = useState<SuggestionNotice | null>(null)
  useEffect(() => { setSuggestionNotice(null) }, [testCase.id])

  /** Turn this test into a suggestion so it counts toward coverage. The
   * server reuses a suggestion with exactly the same text instead of
   * making a second one, and says so; the page's reload then refreshes
   * the counts, the chip and the Proposed tab together. */
  async function addAsSuggestion() {
    if (!selectedAppId || addingSuggestion) return
    setAddingSuggestion(true)
    setSaveError(null)
    try {
      const res = await applicationsAPI.addSuggestionFromTest(selectedAppId, testCase.id)
      if (res.outcome === 'existing') {
        setSuggestionNotice({ kind: 'existing', name: res.candidate.name })
      } else if (res.outcome === 'archived') {
        setSuggestionNotice({ kind: 'archived', id: res.candidate._id, name: res.candidate.name })
      } else {
        toast({ title: 'Added as a proposed test', variant: 'success' })
      }
      await onReload()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn't add the proposed test")
    } finally {
      setAddingSuggestion(false)
    }
  }

  async function restoreSuggestion(id: string) {
    if (!selectedAppId) return
    setSaveError(null)
    try {
      await applicationsAPI.updateCandidate(selectedAppId, id, { active: true })
      setSuggestionNotice(null)
      await onReload()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Restore failed')
    }
  }

  // Clear history state whenever the selected test case changes —
  // the previous test's revisions are meaningless for the new one.
  useEffect(() => {
    setHistoryOpen(false)
    setFixesOpen(false)
    setSelectedHistorySha(null)
    setRevisionState({ kind: 'idle' })
    setRestoreTarget(null)
  }, [testCase.id])

  async function doRestore(commit: { message: string; details?: string }) {
    if (!restoreTarget) return
    setRestoring(true)
    setSaveError(null)
    let closed = false
    try {
      await testCasesAPI.restore(testCase.id, restoreTarget.revision.fullSha, commit)
      setRestoreTarget(null)
      closed = true
      // After restore, drop the diff view back to live Monaco — the
      // newest commit is now the restore commit itself, and the user
      // wants to see what landed, not compare to what they just
      // overwrote.
      setSelectedHistorySha(null)
      setRevisionState({ kind: 'idle' })
      // Force HistoryPanel to remount + refetch so the new restore
      // commit shows as current and the "previous HEAD" is no longer
      // marked current / offered for restore on stale data.
      setHistoryRefreshKey(k => k + 1)
      await onReload()
    } catch (e) {
      // While the dialog is still open, the error goes back to it, which
      // shows it: the page behind an open dialog is hidden from screen
      // readers. Once it has closed, the page shows it.
      if (!closed) throw e instanceof Error ? e : new Error('Restore failed')
      setSaveError(e instanceof Error ? e.message : 'Restore failed')
    } finally {
      setRestoring(false)
    }
  }

  // Lazy-fetch the revision content when the user picks a row in the
  // history panel. Tri-state load (loading/ready/missing/error) so
  // the script-pane render can tell a 404 (`missing`) apart from an
  // in-flight request, and so a failed fetch never leaves stale
  // ready-content visible under an error banner.
  useEffect(() => {
    if (!selectedHistorySha) {
      setRevisionState({ kind: 'idle' })
      return
    }
    let cancelled = false
    setRevisionState({ kind: 'loading' })
    testCasesAPI
      .getRevision(testCase.id, selectedHistorySha)
      .then((data) => {
        if (cancelled) return
        setRevisionState(data ? { kind: 'ready', revision: data } : { kind: 'missing' })
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setRevisionState({
          kind: 'error',
          message: e instanceof Error ? e.message : 'Failed to load revision',
        })
      })
    return () => {
      cancelled = true
    }
  }, [selectedHistorySha, testCase.id])

  const isFixture = testCase.type === 'fixture'
  const builtInHelperName = useBuiltInHelperName(testCase.sourceLibraryId)
  const isBlocked = testCase.status === 'blocked'
  /** Blocked while OttoTester was writing it: its steps couldn't be seen
   * working, or a test it needs isn't ready. A sign-in block keeps its own
   * wording, and so does an older block that saved no kind. */
  const writingBlock = isBlocked && !testCase.cutOffByDeletedTest && (testCase.blockedKind === 'generation' || testCase.blockedKind === 'prerequisite')
  const scriptCode = merged?.scriptCode ?? ''
  /** Run this test is offered only when there is a script AND settings to
   * run it with. A test that was never written, or whose write was blocked,
   * has nothing to run. */
  const lastRunFailed = merged?.healthStatus === 'failing'
  /** The test passed, but its last run couldn't confirm its cleanup removed
   * what it made. Run and fix repairs the cleanup, so it replaces Run this
   * test. A test that failed is a failing test first. */
  const cleanupNotConfirmed = merged?.cleanupStatus === 'not-confirmed' && !lastRunFailed && !isBlocked
  /** The steps were changed after the script was written, so the script
   * checks the old steps and the next run that writes tests replaces it.
   * Running or fixing the old script would only repeat its old checks, so
   * Write this test is offered instead. */
  const rewriteRequested = testCase.status === 'planned' && !!scriptCode && !isFixture
  /** Run this test is for a script that is not known to be failing. A
   * failing or blocked one gets Run and fix instead, so exactly one button
   * sits beside the name. */
  const canRunThisTest = !!replayTemplateId && !!scriptCode && !isBlocked && !lastRunFailed && !cleanupNotConfirmed && !rewriteRequested
  /** Run and fix takes the other half: a script that failed, one the
   * writer gave up on, or one whose cleanup didn't confirm. Blocked had no
   * button at all before. Not a
   * test a deleted prerequisite test cut off, by the server's chain rule
   * and whatever its block says: runs leave it out, so a run can't fix it,
   * and only a plan that sets up the same thing lifts it. */
  const cutOffByDeletedTest = testCase.cutOffByDeletedTest === true
  const canRunAndFix = !!resumeTemplateId && !!scriptCode && (isBlocked || lastRunFailed || cleanupNotConfirmed) && !rewriteRequested && !cutOffByDeletedTest
  /** How many fixes have already been tried, so the operator can see that
   * the last two failed before starting a third. Never a limit. */
  const healAttempts = merged?.healAttempts ?? 0
  const healSuccesses = merged?.healSuccesses ?? 0
  /** Fix history is offered only when there is something in it. */
  const canShowFixes = healAttempts > 0 && !!merged?.scriptId
  function openFixes() {
    // The Details drawer overlays the right edge, so left open it would
    // cover the panel, including when its own See why opened it.
    setDetailsOpen(false)
    setHistoryOpen(false)
    setSelectedHistorySha(null)
    setFixesOpen(true)
  }
  /** Write this test takes the other half: a test with no script yet, and
   * settings to write it with. The two are exclusive, so
   * exactly one button occupies that spot. */
  const canWriteThisTest = !!resumeTemplateId && !isBlocked && (!scriptCode || rewriteRequested)

  // Which tests this one needs first and which need it (ADR 0041),
  // counted the way the tests list counts them.
  const links = useMemo(() => buildPrerequisiteLinks(allCases)(testCase.id), [allCases, testCase.id])

  /** A chip for the row under the name: the one test it names opens, and
   * with two or more, Details opens with all of them. A sign-in step gets
   * no "Needed by" chip, since nearly every test would count. */
  function renderLinkChip(label: 'Needs' | 'Needed by', tests: PlanTestCase[]) {
    const first = tests[0]
    if (!first) return null
    const many = tests.length > 1
    return (
      <Chip
        onPress={() => (many ? setDetailsOpen(true) : onSelectTest(first.id))}
        title={many
          ? `${label} ${listInWords(tests.map((t) => t.name))}. Details lists them all.`
          : `Open "${first.name}"`}
      >
        <span className="text-muted-foreground font-normal">{label}</span>
        <span className="text-muted-foreground">·</span>
        <span className="truncate max-w-[12rem]">{first.name}</span>
        {many && <span className="text-muted-foreground shrink-0">+{tests.length - 1}</span>}
        <ChevronRight className="h-3 w-3 text-primary shrink-0" />
      </Chip>
    )
  }

  // ── Mutations ────────────────────────────────────────────────────

  async function updateInline(patch: Partial<PlanTestCase>) {
    if (!selectedAppId || !selectedVariantId) return
    try {
      await testPlansAPI.updateTestCase(selectedAppId, selectedVariantId, testCase.id, patch)
      await onReload()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Save failed')
    }
  }

  // Re-check a sign-in-blocked test now. Clears the block if the
  // sign-in resolves, refreshes the reason if it still can't. Same reload
  // path as the inline edits.
  async function doRetry() {
    if (!selectedAppId || !selectedVariantId) return
    setRetrying(true)
    setSaveError(null)
    try {
      await testCasesAPI.retry(testCase.id)
      await onReload()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Try again failed')
    } finally {
      setRetrying(false)
    }
  }

  /** Save opens the commit-message dialog, but only for steps the server
   * would accept: a number comparison with nothing saved before it, or a
   * name saved twice, is named in the error bar instead, before the
   * operator writes a message for a save that cannot happen. The server
   * runs the same check and refuses with the same sentence. */
  function openSaveDialog() {
    const problems = findSavedNumberProblems(draftMcpSteps)
    if (problems.length > 0) {
      setSaveError(`Couldn't save. ${problems[0]}`)
      return
    }
    setSaveError(null)
    setCommitDialogOpen(true)
  }

  async function saveBodyEdits(commit: { message: string; details?: string }) {
    setSaving(true)
    setSaveError(null)
    let closed = false
    try {
      // Body edits target two endpoints:
      //   - testCasesAPI.update: name, description, mcpSteps,
      //     scriptCode. Atomic per-app git commit lands here.
      //   - testPlansAPI.updateTestCase: priority/intent/role/
      //     categories (handled separately by the inline selectors).
      await testCasesAPI.update(
        testCase.id,
        buildTestCaseSaveBody({
          name: draftName,
          description: draftDescription,
          mcpSteps: draftMcpSteps,
          draftScript,
          // Sent only when a script row exists and its text was changed:
          // the server 404s on scriptCode with no row, and treats a
          // save without it as a step edit that asks for a new script.
          savedScript: merged?.scriptId ? (merged.scriptCode ?? '') : null,
        }),
        commit,
      )
      setEditMode('read')
      setCommitDialogOpen(false)
      closed = true
      await onReload()
    } catch (e) {
      // While the dialog is still open, the error goes back to it, which
      // shows it: the page behind an open dialog is hidden from screen
      // readers. Once it has closed, the page shows it.
      if (!closed) throw e instanceof Error ? e : new Error('Save failed')
      setSaveError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function doDelete() {
    if (!selectedAppId || !selectedVariantId) return
    try {
      await testPlansAPI.deleteTestCase(selectedAppId, selectedVariantId, testCase.id)
      setConfirmingDelete(false)
      await onReload()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Delete failed')
      setConfirmingDelete(false)
    }
  }

  function addTag(tag: string) {
    const trimmed = tag.trim()
    if (!trimmed) return
    const current = testCase.categories ?? []
    // Strict union (PlanCategoryName) is bypassed because tags are
    // free-form operator strings — the backend accepts any string;
    // the type's predefined union is the planner's suggestion set,
    // not a hard schema constraint. Mirrors TestPlan.tsx:258's
    // `as any` / `as string[]` pattern.
    if (current.includes(trimmed as PlanTestCase['categories'][number])) return
    void updateInline({ categories: [...current, trimmed] as PlanTestCase['categories'] })
    setNewTag('')
  }

  function removeTag(tag: string) {
    const current = testCase.categories ?? []
    void updateInline({ categories: current.filter((c) => c !== tag) as PlanTestCase['categories'] })
  }

  /** Render the test case as plain text for the English-view copy
   * affordance — name, description, then numbered steps with
   * their per-step expects nested underneath. Format matches what
   * an operator would paste into a doc / ticket without needing to
   * re-layout. */
  function formatPlanAsText(): string {
    const lines: string[] = []
    lines.push(testCase.name)
    if (testCase.description?.trim()) {
      lines.push('')
      lines.push(`Description: ${testCase.description.trim()}`)
    }
    const steps = testCase.mcpSteps ?? []
    if (steps.length > 0) {
      lines.push('')
      lines.push('Steps:')
      steps.forEach((step, i) => {
        const action = step.perform?.trim() || '(no action)'
        lines.push(`${i + 1}. ${action}`)
        for (const exp of step.expect) {
          lines.push(`   → Expect: ${renderAssertion(exp)}`)
        }
      })
    }
    return lines.join('\n')
  }

  // ── Render ───────────────────────────────────────────────────────

  return (
    <div className="h-full flex flex-col bg-card">
      {/* Row 1 — the workflow this test lives in, its name, and the
          actions reached for most. Name leads; the View/Mode
          toggles that used to sit above it moved down to row 2, and the
          informational fields moved into the Details drawer. */}
      <div className="flex-none px-5 py-2.5 border-b">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {editMode === 'edit' ? (
              <TextField aria-label="Test name" value={draftName} onChange={setDraftName} className="text-lg font-semibold" />
            ) : (
              <h2 className="text-lg font-semibold truncate" title={testCase.name}>{testCase.name}</h2>
            )}
          </div>
          <div className="flex items-start gap-2 shrink-0">
            {/* Run just this one. Only when there is a
                script to run: on a planned test the button would do
                nothing, so the script pane says so instead. */}
            {canRunThisTest && (
              <span title="Run just this test, not the whole suite." className="shrink-0 text-center">
                <Button size="sm" disabled={startingRun} onPress={handleRunThisTest}>
                  <Play className="h-3.5 w-3.5 mr-1.5" />
                  {startingRun ? 'Starting…' : 'Run this Test'}
                </Button>
              </span>
            )}
            {canRunAndFix && (
              <span
                title={cleanupNotConfirmed ? 'Run this test and fix its cleanup.' : 'Run this test and try to fix it if it fails.'}
                className="shrink-0 text-center"
              >
                <Button size="sm" disabled={startingRun} onPress={handleRunAndFix}>
                  <Wrench className="h-3.5 w-3.5 mr-1.5" />
                  {startingRun ? 'Starting…' : 'Run and Fix'}
                </Button>
                <p className="mt-1 text-[10px] text-muted-foreground">{runAndFixStages}</p>
                {healAttempts > 0 && (
                  <p className="mt-1 text-[10px] text-amber-600 dark:text-amber-500">
                    {healAttempts === 1 ? 'Tried to fix once' : `Tried to fix ${healAttempts} times`}
                    {canShowFixes && (
                      <>
                        {' · '}
                        <Button variant="bare" type="button" className="underline" onPress={openFixes}>
                          See why
                        </Button>
                      </>
                    )}
                  </p>
                )}
              </span>
            )}
            {canWriteThisTest && (
              <span title="Write this test so it can be run." className="shrink-0 text-center">
                <Button size="sm" disabled={startingRun} onPress={handleWriteThisTest}>
                  <Pencil className="h-3.5 w-3.5 mr-1.5" />
                  {startingRun ? 'Starting…' : 'Write this Test'}
                </Button>
                {writeThisTestStages && (
                  <p className="mt-1 text-[10px] text-muted-foreground">{writeThisTestStages}</p>
                )}
              </span>
            )}
            {editMode === 'edit' && (
              // Wrapper span owns the tooltip: a disabled button gets
              // pointer-events-none and never receives hover.
              <span title={!saving && !dirty ? 'No changes to save' : undefined}>
                <Button size="sm" onPress={openSaveDialog} disabled={saving || !dirty}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </span>
            )}
            {/* Secondary actions as icons that name themselves on hover.
                Delete is a direct red icon, not a kebab — the whole
                point is to surface it. History and Details keep their active
                state via the button variant. */}
            <ToggleButton
              className={buttonVariants({ variant: historyOpen ? 'default' : 'ghost', size: 'icon-sm' })}
              pressed={historyOpen}
              onPressedChange={() => {
                setHistoryOpen((open) => !open)
                setFixesOpen(false)
                if (historyOpen) setSelectedHistorySha(null)
              }}
              title="History"
              aria-label="History"
            >
              <History className="h-4 w-4" />
            </ToggleButton>
            {canShowFixes && (
              <ToggleButton
                className={buttonVariants({ variant: fixesOpen ? 'default' : 'ghost', size: 'icon-sm' })}
                pressed={fixesOpen}
                onPressedChange={() => (fixesOpen ? setFixesOpen(false) : openFixes())}
                title="Fix history"
                aria-label="Fix history"
              >
                <Wrench className="h-4 w-4" />
              </ToggleButton>
            )}
            <ToggleButton
              className={buttonVariants({ variant: detailsOpen ? 'default' : 'ghost', size: 'icon-sm' })}
              pressed={detailsOpen}
              onPressedChange={setDetailsOpen}
              title="Details"
              aria-label="Details"
            >
              <PanelRight className="h-4 w-4" />
            </ToggleButton>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-destructive hover:text-destructive"
              onPress={() => setConfirmingDelete(true)}
              title="Delete this Test"
              aria-label="Delete this Test"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      <SaveCommitDialog
        open={commitDialogOpen}
        onOpenChange={(open) => !saving && setCommitDialogOpen(open)}
        author={{ name: user.name || user.email, email: user.email }}
        onSubmit={saveBodyEdits}
        saving={saving}
      />

      {/* Write this Test and Run and Fix show their settings before they
          start: the saved Resume settings, with what the button sends on
          top. Run starts it for this test only, with what is on screen;
          nothing is saved. */}
      {oneTestRun && resumeTemplateId && manualTemplates.resume && selectedVariantId && selectedAppId && (
        <ResumeTemplateDialog
          template={manualTemplates.resume}
          variantId={selectedVariantId}
          applicationId={selectedAppId}
          oneTest={oneTestRun === 'fix'
            ? {
                title: 'Run and Fix',
                testName: testCase.name,
                initial: { ...RUN_AND_FIX_SETTINGS, phaseFilter: [...RUN_AND_FIX_SETTINGS.phaseFilter] },
              }
            : {
                title: 'Write this Test',
                testName: testCase.name,
                initial: writePhases ? { phaseFilter: writePhases as PipelinePhase[] } : {},
              }}
          onClose={() => setOneTestRun(null)}
          onSaved={() => { /* nothing is saved from here */ }}
          launch={async (settings) => {
            const kind = oneTestRun
            setOneTestRun(null)
            await startScopedRun(
              resumeTemplateId,
              kind === 'fix' ? `Fixing ${testCase.name}…` : `Writing ${testCase.name}…`,
              settings,
            )
          }}
        />
      )}

      {/* Run this Test shows its settings before it starts: the saved Run
          Tests settings for this test only. Run starts it with what is on
          screen; nothing is saved. */}
      {runThisTestOpen && replayTemplateId && manualTemplates.replay && selectedVariantId && selectedAppId && (
        <ReplayTemplateDialog
          template={manualTemplates.replay as unknown as ReplayTemplate}
          variantId={selectedVariantId}
          applicationId={selectedAppId}
          suites={allSuites}
          oneTest={{ title: 'Run this Test', testName: testCase.name }}
          onClose={() => setRunThisTestOpen(false)}
          onSaved={() => { /* nothing is saved from here */ }}
          launch={async (settings) => {
            setRunThisTestOpen(false)
            await startScopedRun(replayTemplateId, `Running ${testCase.name}…`, settings)
          }}
        />
      )}

      {saveError && (
        <div className="flex-none border-b bg-destructive/10 text-destructive text-xs px-5 py-2 flex items-start gap-3" role="alert">
          <span className="flex-1"><strong>Error:</strong> {saveError}</span>
          <Button variant="bare" type="button" className="underline" onPress={() => setSaveError(null)}>Dismiss</Button>
        </div>
      )}

      {suggestionNotice && (
        <div className="flex-none border-b bg-muted/40 text-xs px-5 py-2 flex items-center gap-3" role="status">
          <span className="flex-1">
            {suggestionNotice.kind === 'existing'
              ? `Linked to the existing proposed test with the same text: ${suggestionNotice.name}.`
              : `Linked to an archived proposed test with the same text: ${suggestionNotice.name}. Restore it to count this test.`}
          </span>
          {suggestionNotice.kind === 'archived' && (
            <Button size="sm" variant="outline" className="h-7 text-xs"
              onPress={() => void restoreSuggestion(suggestionNotice.id)}>
              <RotateCcw className="h-3.5 w-3.5 mr-1" />
              Restore
            </Button>
          )}
          <Button variant="bare" type="button" className="underline" onPress={() => setSuggestionNotice(null)}>Dismiss</Button>
        </div>
      )}

      {/* Row 2 — how you view the body (View / Mode) and what the test is
          attached to (Test Data, Suites), split by a divider. The
          informational fields moved into the Details drawer, opened from
          row 1. */}
      {/* Single non-wrapping strip: on a narrow pane it scrolls sideways
          rather than wrapping to a third line, so the header stays two rows.
          `[&>*]:shrink-0` keeps each control at its
          natural width; the Suites popover is portaled, so the horizontal
          scroll container can't clip it. */}
      <div className="flex-none px-5 py-2 border-b flex items-center gap-2.5 flex-nowrap overflow-x-auto text-xs [&>*]:shrink-0">
        <span className="text-muted-foreground">View</span>
        <ToggleButtonGroup
          selectionMode="single"
          aria-label="View"
          value={viewMode}
          onChange={(v) => setViewMode(v as ViewMode)}
          insetFocus
          className="inline-flex bg-muted rounded-md overflow-hidden"
        >
          {(['english', 'script', 'side-by-side'] as ViewMode[]).map((m) => (
            <ToggleButton key={m} value={m} className="px-2.5 py-1 text-muted-foreground hover:text-foreground data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:text-primary-foreground">
              {m === 'script' ? 'Test Script' : m === 'english' ? 'Test Case' : 'Side-by-side'}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <span className="text-muted-foreground">Mode</span>
        <ToggleButtonGroup
          selectionMode="single"
          aria-label="Mode"
          value={editMode}
          onChange={(v) => setEditMode(v as EditMode)}
          insetFocus
          className="inline-flex bg-muted rounded-md overflow-hidden"
        >
          {(['read', 'edit'] as EditMode[]).map((m) => (
            <ToggleButton key={m} value={m} className="px-2.5 py-1 text-muted-foreground hover:text-foreground data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:text-primary-foreground">
              {m === 'read' ? 'Read' : 'Edit'}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        {/* Divider: body-view controls on the left, the test's
            associations on the right. */}
        <span className="self-stretch w-px bg-border mx-1" />
        {/* The tests this one needs first and the tests that need it come
            first: this row scrolls sideways, and a test that can't run
            without another test needs that link in view. */}
        {renderLinkChip('Needs', links.needs)}
        {renderLinkChip('Needed by', testCase.stateId ? links.neededBy : [])}
        <TestDataBanner scriptId={merged?.scriptId} testCaseId={testCase.id} compact />
        <MultiSuiteChips
          allSuites={allSuites}
          testCaseId={testCase.id}
          onChanged={onReload}
          onError={setSaveError}
          compact
        />
        {/* Which suggestion this test counts toward. Coverage is counted per
            suggestion, so a test with none (or one whose suggestion was
            deleted) runs but counts toward nothing; this is where that
            shows and where it is fixed. Sign-in helpers never count, so
            they get no chip. Hidden until the suggestion list is known. */}
        {!isFixture && suggestionsById && (() => {
          const id = testCase.candidateTestId
          const linked = id ? suggestionsById.get(id) : undefined
          if (id && linked) {
            return (
              <Chip
                onPress={() => onOpenSuggestion?.(id)}
                title={linked.active
                  ? `Open "${linked.name}" on the Proposed tab`
                  : `"${linked.name}" is archived, so this test doesn't count toward coverage. Open it to restore it.`}
              >
                <span className="text-muted-foreground font-normal">Proposed test</span>
                <span className="text-muted-foreground">·</span>
                <span className="truncate max-w-[14rem]">{linked.name}</span>
                {!linked.active && <span className="text-muted-foreground font-normal">(archived)</span>}
                <ChevronRight className="h-3 w-3 text-primary shrink-0" />
              </Chip>
            )
          }
          return (
            <span
              className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap"
              title="Not linked to a proposed test, so it doesn't count toward coverage."
            >
              <span className="text-muted-foreground font-normal">Proposed test</span>
              <span className="text-muted-foreground">·</span>
              <span>None</span>
              <Button size="sm" className="h-6 px-2 text-xs" disabled={addingSuggestion}
                onPress={() => void addAsSuggestion()}>
                {addingSuggestion ? 'Adding…' : 'Add as a proposed test'}
              </Button>
            </span>
          )
        })()}
      </div>

      {/* Body — view-mode dispatch, optionally with the version-history
          side panel on the right, and the Details drawer overlaying the
          right edge on demand. `relative` anchors that overlay. */}
      <div className="flex-1 min-h-0 overflow-hidden flex relative">
        <div className="flex-1 min-w-0">
          {viewMode === 'side-by-side' ? (
            <ResizablePanels
              // Nested split inside the page's right column. 480px
              // gives the English pane comfortable room for the
              // description + steps prose while leaving Monaco enough
              // width to render Playwright code without aggressive
              // word-wrap. Operator can drag to taste; min/max keeps
              // either pane usable. This
              // used to pass `undefined` via a cast, which only
              // worked accidentally via JS default-param fallthrough.
              defaultWidth={480}
              minWidth={280}
              maxWidth={900}
              left={renderEnglishPane()}
              right={renderScriptPane()}
            />
          ) : viewMode === 'english' ? (
            <div className="h-full overflow-y-auto">{renderEnglishPane()}</div>
          ) : (
            <div className="h-full">{renderScriptPane()}</div>
          )}
        </div>
        {historyOpen && (
          <HistoryPanel
            key={historyRefreshKey}
            testCaseId={testCase.id}
            selectedSha={selectedHistorySha}
            onSelect={setSelectedHistorySha}
            onClose={() => {
              setHistoryOpen(false)
              setSelectedHistorySha(null)
            }}
            onRestore={(revision, currentSha) => setRestoreTarget({ revision, currentSha })}
            onUndoCopy={async (copyId, kind) => {
              if (!(await undoCopy(copyId, selectedVariant?.name ?? 'this variant', kind))) return
              setSelectedHistorySha(null)
              setHistoryRefreshKey(k => k + 1)
              await onReload()
            }}
          />
        )}
        {fixesOpen && canShowFixes && (
          <FixHistoryPanel
            // Keyed on the count so a new attempt refetches.
            key={`${merged!.scriptId}-${healAttempts}`}
            scriptId={merged!.scriptId!}
            onClose={() => setFixesOpen(false)}
          />
        )}
        {/* Details drawer — the informational fields, on demand.
            Overlays the body's right edge so rows 1–2 and the body do not
            reflow when it opens. Priority / Intent / Auth / Categories are
            still editable here, just as they were on the old header. */}
        {detailsOpen && (
          <div className="absolute top-0 right-0 bottom-0 w-[264px] border-l bg-card shadow-[-16px_0_34px_rgba(15,23,42,0.13)] z-20 overflow-y-auto">
            {/* No heading or Hide here: the Details button in the
                header toggles this drawer open and shut, so the panel opens
                straight onto the first field. */}
            <div className="p-3">
              <DetailRow label="Status">
                <Badge variant={testCase.status === 'scripted' ? 'statusOk' : testCase.status === 'blocked' ? 'statusWarn' : 'statusOff'}>{testCase.status}</Badge>
              </DetailRow>
              <DetailRow label="Priority">
                <PrioritySelect
                  value={testCase.priority}
                  onChange={(p) => void updateInline({ priority: (p ?? undefined) as PlanTestCase['priority'] })}
                />
              </DetailRow>
              {canShowFixes && (
                <DetailRow label="Fixes">
                  <span className="text-muted-foreground">{fixSummary(healAttempts, healSuccesses)}</span>
                  {' · '}
                  <Button variant="bare" type="button" className="text-primary font-medium hover:underline" onPress={openFixes}>
                    See why
                  </Button>
                </DetailRow>
              )}
              <DetailRow label="Intent">
                <IntentSelect
                  value={testCase.intent}
                  onChange={(i) => void updateInline({ intent: (i ?? undefined) as PlanTestCase['intent'] })}
                />
              </DetailRow>
              <DetailRow label="Auth">
                <Select
                  aria-label="Auth"
                  value={testLogin ? testLogin.key : (testCase.role ?? '')}
                  onChange={(v) => void updateInline({ role: v || undefined })}
                  className="h-auto w-auto max-w-[9rem] px-2 py-0.5 text-xs rounded cursor-pointer shadow-none"
                  title="The saved login this test signs in with"
                  options={[
                    { value: '', label: 'unauthenticated' },
                    ...availableLogins.map((l) => ({ value: l.key, label: l.label })),
                    ...(testCase.role && !testLogin ? [{ value: testCase.role, label: `${testCase.role} (not in credentials)` }] : []),
                  ]}
                />
              </DetailRow>
              {/* Categories (was labeled "Tags") — the inferred `categories`,
                  still editable inline. */}
              <div className="py-2 border-b border-dashed border-border/60">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">Categories</span>
                  {!editingTags ? (
                    <Button variant="outline" size="sm" className="h-6 px-2 text-xs" onPress={() => setEditingTags(true)}>Edit</Button>
                  ) : (
                    <Button variant="bare" onPress={() => { setEditingTags(false); setNewTag('') }} className="text-xs text-muted-foreground hover:underline">Done</Button>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(testCase.categories ?? []).map((cat) => (
                    <Chip key={cat} className="hover:bg-transparent">
                      {cat}
                      {editingTags && (
                        <Button variant="bare" onPress={() => removeTag(cat)} className="ml-1 hover:text-destructive" aria-label={`Remove category ${cat}`}>
                          <X className="h-3 w-3" />
                        </Button>
                      )}
                    </Chip>
                  ))}
                  {editingTags && (
                    <div className="flex items-center gap-1">
                      <TextField
                        aria-label="New tag"
                        value={newTag}
                        onChange={setNewTag}
                        onKeyDown={(e) => e.key === 'Enter' && addTag(newTag)}
                        placeholder="Add…"
                        className="h-6 text-xs"
                        fieldClassName="w-24"
                      />
                      <Button variant="ghost" size="sm" className="h-6 w-6 p-0" onPress={() => addTag(newTag)}>
                        <Plus className="h-3 w-3" />
                      </Button>
                    </div>
                  )}
                  {!editingTags && (testCase.categories ?? []).length === 0 && (
                    <span className="text-xs text-muted-foreground italic">none</span>
                  )}
                </div>
              </div>
              {/* What kind of setup this is, and which built-in helper it
                  started from — only when they apply. */}
              {(isFixture || testCase.sourceLibraryId || testCase.signInHelperUpgradeAvailable !== undefined) && (
                <div className="py-2 border-b border-dashed border-border/60 flex flex-wrap gap-1.5">
                  {isFixture && (
                    <Chip className="hover:bg-transparent">{isSignInStep(testCase) ? 'Sign-in helper' : 'Setup step'}</Chip>
                  )}
                  {testCase.sourceLibraryId && (
                    <Chip
                      className="hover:bg-transparent"
                      title={`This test started from ${builtInHelperName ? `the built-in ${builtInHelperName} sign-in helper` : 'a built-in sign-in helper'}${testCase.sourceLibraryVersion !== undefined ? ` (version ${testCase.sourceLibraryVersion})` : ''}. It may have changed since, through edits or healing.`}
                    >
                      {builtInHelperName ? `From ${builtInHelperName}` : 'From a built-in sign-in helper'}
                    </Chip>
                  )}
                  {testCase.signInHelperUpgradeAvailable !== undefined && (
                    <Badge
                      variant="statusWarn"
                      title={`This sign-in helper was changed after it was set up (through edits or healing), so we kept it instead of replacing it. A newer version (v${testCase.signInHelperUpgradeAvailable}) is available.`}
                    >
                      ↑ Newer version available (v{testCase.signInHelperUpgradeAvailable})
                    </Badge>
                  )}
                </div>
              )}
              {/* What this test sets up for other tests, in words, and its
                  links both ways (ADR 0041). */}
              {testCase.stateInWords && (
                <DetailRow label="Sets up">
                  <span title="What this test leaves in the app for the tests that need it.">{testCase.stateInWords}</span>
                </DetailRow>
              )}
              {(links.needs.length > 0 || links.missing.length > 0) && (
                <div className="py-2 border-b border-dashed border-border/60 text-xs">
                  <span className="text-muted-foreground">Needs: </span>
                  {[
                    ...links.needs.map((n) => (
                      <Button variant="bare" key={n.id} onPress={() => onSelectTest(n.id)} className="text-primary hover:underline">{n.name}</Button>
                    )),
                    ...(links.missing.length > 0 ? [
                      <span
                        key="deleted"
                        className="text-destructive italic"
                        title={links.missing.length === 1 ? 'The test this one needs was deleted.' : 'The tests this one needs were deleted.'}
                      >
                        {links.missing.length === 1 ? 'a deleted test' : `${links.missing.length} deleted tests`}
                      </span>,
                    ] : []),
                  ].map((node, i) => (
                    <span key={i}>{i > 0 && ', '}{node}</span>
                  ))}
                </div>
              )}
              {/* A setup test says so even when nothing needs it. It still
                  runs: every run writes every setup step and runs them all. */}
              {(links.neededBy.length > 0 || isFixture || testCase.stateId) && (
                <div className="py-2 border-b border-dashed border-border/60 text-xs">
                  {links.neededBy.length === 0 ? (
                    <span className="text-muted-foreground italic">Needed by no tests.</span>
                  ) : (
                    <>
                      <span className="text-muted-foreground">Needed by {links.neededBy.length} test{links.neededBy.length !== 1 ? 's' : ''}: </span>
                      {links.neededBy.map((d, i) => (
                        <span key={d.id}>
                          {i > 0 && ', '}
                          <Button variant="bare" onPress={() => onSelectTest(d.id)} className="text-primary hover:underline">{d.name}</Button>
                        </span>
                      ))}
                    </>
                  )}
                </div>
              )}
              {/* Dates — least-glanced, so they sit at the foot. Both are
                  kept in full here because this is where one test is
                  examined; "changed" is hidden when it equals creation. */}
              {testCase.createdAt && (
                <p className="pt-2 text-[11px] text-muted-foreground">
                  <span title={formatDateTime(testCase.createdAt, 'absolute', tz)}>
                    Created {formatDateTime(testCase.createdAt, 'relative', tz)}
                  </span>
                  {testCase.updatedAt
                    && new Date(testCase.updatedAt).getTime() - new Date(testCase.createdAt).getTime() > 1000 && (
                    <>
                      {' · '}
                      <span title={formatDateTime(testCase.updatedAt, 'absolute', tz)}>
                        changed {formatDateTime(testCase.updatedAt, 'relative', tz)}
                      </span>
                    </>
                  )}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {restoreTarget && (
        <RestoreCommitDialog
          open={restoreTarget != null}
          onOpenChange={(open) => !restoring && !open && setRestoreTarget(null)}
          testCaseId={testCase.id}
          revision={restoreTarget.revision}
          currentSha={restoreTarget.currentSha}
          author={{ name: user.name || user.email, email: user.email }}
          onSubmit={doRestore}
          restoring={restoring}
        />
      )}

      {/* Delete confirmation */}
      <Dialog open={confirmingDelete} onOpenChange={(open) => !open && setConfirmingDelete(false)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete test?</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="text-sm text-muted-foreground">
              Permanently delete <strong>"{testCase.name}"</strong> and its script? This cannot be undone.
            </p>
            {needing.length > 0 && (
              <div className="mt-3 rounded-md px-3 py-2 text-sm text-foreground" data-testid="delete-needed-by">
                {needing.length === 1 ? '1 test needs' : `${needing.length} tests need`} this test to run first:
                <ul className="my-1.5 list-disc pl-5">
                  {needing.slice(0, 3).map(t => <li key={t.id}>{t.name}</li>)}
                  {needing.length > 3 && <li>and {needing.length - 3} more</li>}
                </ul>
                Once it's deleted, {needing.length === 1 ? 'it' : 'they'} won't run until another test sets up{' '}
                {testCase.stateInWords ?? 'what this one does'} for {needing.length === 1 ? 'it' : 'them'}. Create Tests can plan one.
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onPress={() => setConfirmingDelete(false)}>Cancel</Button>
            <Button variant="destructive" onPress={doDelete} disabled={checkingNeeds}>
              {needing.length > 0 ? 'Delete anyway' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )

  function renderEnglishPane() {
    return (
      <div className="h-full flex flex-col">
        {/* Pane header mirrors the Script pane's "Playwright spec" bar —
            keeps the copy affordance consistent across both views.
            Plain-text plan copies as name + description + numbered steps
            with per-step expects nested underneath; matches what an
            operator would paste into a doc / ticket. */}
        <div className="flex-none px-3 py-1 border-b flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
          <span>Test plan</span>
          {editMode === 'read' && (
            <CopyIconButton value={formatPlanAsText()} title="Copy test plan" />
          )}
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {/* Description */}
        {/* A real heading, so a screen reader can jump to it. Inline, as
            the old label was, so the spacing stays. In edit mode it names
            the box. */}
        <div>
          <h3 id={descriptionHeadingId} className="inline text-xs font-semibold uppercase leading-none tracking-wider text-muted-foreground">Description</h3>
          {editMode === 'edit' ? (
            <TextField
              multiline
              aria-labelledby={descriptionHeadingId}
              value={draftDescription}
              onChange={setDraftDescription}
              rows={3}
              className="mt-1"
            />
          ) : (
            <p className="text-sm mt-1">{testCase.description || <span className="text-muted-foreground italic">none</span>}</p>
          )}
        </div>

        {/* Steps — per-step structured shape. Each step
            carries its own action prose + per-step expected outcomes;
            the legacy flat textareas (steps + expectedResult) are gone
            because the underlying schema doesn't carry them anymore. */}
        <div>
          <h3 className="text-xs font-semibold uppercase leading-none tracking-wider text-muted-foreground">Steps</h3>
          {editMode === 'edit' ? (
            <div className="mt-1">
              <McpStepsEditor value={draftMcpSteps} onChange={setDraftMcpSteps} />
            </div>
          ) : (testCase.mcpSteps ?? []).length > 0 ? (
            <ol className="list-decimal list-inside space-y-2 mt-1">
              {testCase.mcpSteps.map((step, i) => (
                <li
                  key={i}
                  ref={i + 1 === highlightStep ? scrollIntoViewOnMount : undefined}
                  aria-current={i + 1 === highlightStep ? 'step' : undefined}
                  className={i + 1 === highlightStep ? 'text-sm rounded-md bg-primary/10 ring-2 ring-primary px-2 py-1' : 'text-sm'}
                >
                  <span>{step.perform || <span className="text-muted-foreground italic">(no action)</span>}</span>
                  {step.expect.length > 0 && (
                    <ul className="list-none pl-5 mt-0.5 space-y-0.5">
                      {step.expect.map((e, ei) => (
                        <li key={ei} className="text-xs text-muted-foreground">
                          → Expect: {renderAssertion(e)}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted-foreground italic mt-1">none</p>
          )}
        </div>

        {/* Blocked reason */}
        {isBlocked && testCase.blockedReason && (
          <div className="p-3 rounded-md bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800">
            <h3 className="text-sm font-medium text-red-800 dark:text-red-200 mb-1">{writingBlock ? "Couldn't write this test" : 'Blocked'}</h3>
            <p className="text-sm text-red-700 dark:text-red-300 whitespace-pre-line">{testCase.blockedReason}</p>
            {testCase.canRetrySignInBlock && (
              <div className="mt-3 flex items-center gap-3">
                <Button variant="bare"
                  type="button"
                  onPress={() => void doRetry()}
                  disabled={retrying}
                  className="text-sm font-medium rounded-md border border-red-300 dark:border-red-700 bg-white dark:bg-transparent text-red-800 dark:text-red-200 px-3 py-1.5 hover:bg-red-100 dark:hover:bg-red-900 disabled:opacity-60"
                >
                  {retrying ? 'Checking…' : 'Try again'}
                </Button>
                <span className="text-xs text-red-700/80 dark:text-red-300/80">
                  Checks the sign-in again. If it works now, this clears.
                </span>
              </div>
            )}
          </div>
        )}

        {/* Snapshots */}
        {testCase.snapshots && testCase.snapshots.length > 0 && (
          <Disclosure expanded={snapshotsExpanded} onExpandedChange={setSnapshotsExpanded}>
            <DisclosureTrigger className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring">
              {snapshotsExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              <Camera className="h-4 w-4" />
              Page Snapshots ({testCase.snapshots.length})
            </DisclosureTrigger>
            <DisclosurePanel className="mt-2 space-y-2">
              {testCase.snapshots.map((snap, idx) => (
                <Disclosure
                  key={idx}
                  className="border rounded-md"
                  expanded={expandedSnapshotIndex === idx}
                  onExpandedChange={(open) => setExpandedSnapshotIndex(open ? idx : null)}
                >
                  <DisclosureTrigger className="w-full flex items-center justify-between px-3 py-2 text-left hover:bg-muted/50 outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring">
                    <span className="text-xs">
                      <span className="font-medium">Step {snap.stepIndex}:</span>{' '}
                      <span className="text-muted-foreground">{snap.url}</span>
                    </span>
                    {expandedSnapshotIndex === idx ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  </DisclosureTrigger>
                  <DisclosurePanel>
                    <pre className="p-3 text-xs font-mono bg-muted/30 overflow-x-auto max-h-64 overflow-y-auto border-t">
                      {snap.snapshot}
                    </pre>
                  </DisclosurePanel>
                </Disclosure>
              ))}
            </DisclosurePanel>
          </Disclosure>
        )}
        </div>
      </div>
    )
  }

  function renderScriptPane() {
    // No script row means the test hasn't been generated. Show the
    // "write this test first" placeholder in EVERY mode, not just Read, so the
    // script pane is never a writable empty editor whose typed content the save
    // would silently drop (the save omits scriptCode when there is no row).
    if (!merged?.scriptId) {
      return (
        <div className="h-full flex items-center justify-center p-6">
          <div className="text-center text-sm text-muted-foreground max-w-sm space-y-2">
            {testCase.status === 'planned' ? (
              <>
                {/* Write this Test is missing only when the variant has no
                    Resume settings, and then Resume Tests is hidden too,
                    so there is nowhere to send anyone. */}
                <p>
                  This test has not been written yet.
                  {canWriteThisTest ? ' Use Write this test above.' : ' This variant has no Resume settings to write it with.'}
                </p>
              </>
            ) : isBlocked ? (
              <>
                <p>
                  {testCase.blockedKind === 'sign-in'
                    ? "OttoTester couldn't write this test's script, because its sign-in isn't ready."
                    : "OttoTester couldn't write this test's script."}
                </p>
                {/* The reason itself, with the steps it names, so the
                    tester needn't look for it elsewhere. */}
                {testCase.blockedReason && <p className="text-left text-foreground whitespace-pre-line">{testCase.blockedReason}</p>}
                {/* The reason says what to fix: steps not seen working, a
                    provider to plan, or tries used up. */}
                {/* A test whose prerequisite was deleted: its saved reason
                    already says what to replace, and nothing else is added. */}
                {!testCase.cutOffByDeletedTest && testCase.blockedKind === 'generation' && <p>Fix what the reason above says, then write it again.</p>}
                {!testCase.cutOffByDeletedTest && testCase.blockedKind === 'prerequisite' && <p>Get the test it needs written first, then write this one again.</p>}
                {!testCase.cutOffByDeletedTest && testCase.blockedKind === 'sign-in' && <p>Check its role on the Credentials tab of Test Data, then try again.</p>}
              </>
            ) : (
              <p>No script available.</p>
            )}
          </div>
        </div>
      )
    }
    return (
      <div className="h-full flex flex-col">
        {rewriteRequested && (
          <p className="flex-none border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-400">
            Steps changed. This script will be rewritten on the next run that writes tests.
            {canWriteThisTest ? ' Use Write this Test above to do it now.' : ''}
          </p>
        )}
        <div className="flex-none px-3 py-1 border-b flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
          <span>
            Playwright spec
            {merged?.scriptFilename && (
              <span className="ml-2 normal-case tracking-normal font-normal text-foreground/80">
                · {merged.scriptFilename}
              </span>
            )}
          </span>
          <span className="flex items-center gap-2 normal-case tracking-normal font-normal">
            {editMode === 'read' && scriptCode && (
              <CopyIconButton value={scriptCode} title="Copy script" />
            )}
          </span>
        </div>
        <div className="flex-1 min-h-0">
          {historyOpen && selectedHistorySha ? (
            revisionState.kind === 'loading' ? (
              <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
                Loading revision…
              </div>
            ) : revisionState.kind === 'missing' ? (
              <div className="h-full flex items-center justify-center p-6 text-center text-xs text-muted-foreground">
                Revision not found in the per-app git repo (the history list may be stale).
              </div>
            ) : revisionState.kind === 'error' ? (
              <div className="h-full flex items-center justify-center p-6 text-center text-xs text-destructive" role="alert">
                Failed to load revision: {revisionState.message}
              </div>
            ) : revisionState.kind === 'ready' ? (
              <DiffPane
                // Current on the LEFT, selected revision on the RIGHT
                // — operators primarily want to answer "what would
                // change if I restored this?", which reads better when
                // their current code is the reference column. Monaco
                // colors invert accordingly (selected = +adds/-dels
                // against current as the baseline).
                original={scriptCode}
                modified={revisionState.revision.scriptCode ?? '// (script did not exist at this revision)\n'}
                originalLabel="HEAD · current"
                modifiedLabel={`${revisionState.revision.sha.slice(0, 7)} · selected`}
              />
            ) : null
          ) : (
            <MonacoCodePane
              value={editMode === 'edit' ? draftScript : scriptCode}
              onChange={(v) => editMode === 'edit' && setDraftScript(v)}
              readOnly={editMode === 'read'}
            />
          )}
        </div>
      </div>
    )
  }
}

/** The display name of the built-in sign-in helper a test started from,
 * from the same catalog the Credentials screen reads. `null` while it
 * loads, if the request fails, or if the id isn't in the catalog, so the
 * caller falls back to plain words and never shows the raw id. */
function useBuiltInHelperName(libraryId: string | undefined): string | null {
  const [name, setName] = useState<string | null>(null)
  useEffect(() => {
    setName(null)
    if (!libraryId) return
    let cancelled = false
    systemFixturesAPI.list()
      .then((catalog) => { if (!cancelled) setName(catalog.find((f) => f.id === libraryId)?.name ?? null) })
      .catch(() => { /* the fallback wording stands */ })
    return () => { cancelled = true }
  }, [libraryId])
  return name
}
