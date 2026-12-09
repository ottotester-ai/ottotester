/**
 * ReplayTemplateDialog — create / edit a replay template
 * (variant-scoped). Extracted from the now-retired pages/Templates.tsx
 * so the Start (TestRunner) page can render the editor inline.
 *
 * See TestAuthoringTemplateDialog.tsx for the consolidation rationale.
 *
 * **One test.** Run this Test opens this dialog for a single test
 * (`oneTest`), so the run's settings are on screen before it starts, as
 * they are for Write this Test and Run and Fix on the Resume dialog. The
 * title is the button's name, "Only this test" stands in for Which tests,
 * and Name, Description and the CI triggers are left out, because they
 * belong to the saved settings and nothing is saved from here. There is no
 * Save settings box for the same reason.
 *
 * **Run Suite has no Save settings box either.** It opens these settings
 * aimed at one suite, so saving from it would write that suite as Which
 * tests and its name as the settings' name, and Run Tests would run only
 * that suite from then on. Its Schedule tab still saves the schedule's own
 * copy.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Info } from 'lucide-react'
import {
  Button,
  Badge,
  Label,
  TextField,
  Select,
  Checkbox,
  Tooltip,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  RadioGroup,
  Radio,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from '@/components/ui'
import { BrowserSelect, type BrowserOption } from '@/components/BrowserSelect'
import { BetweenTestsPauseRow } from '@/components/BetweenTestsPauseRow'
import { BetweenStepsPauseRow } from '@/components/BetweenStepsPauseRow'
import { TestDataRow, toTestDataChoice } from '@/components/TestDataRow'
import { TestTimeLimitRow } from '@/components/TestTimeLimitRow'
import { CheckWaitRow } from '@/components/CheckWaitRow'
import { replayTemplatesAPI, testPlansAPI, applicationsAPI } from '@/lib/api'
import { useAppContextOptional } from '@/hooks/useAppContext'
import { ScheduleFields, type SchedulePayload } from '@/components/ScheduleFields'
import { createSuiteSchedule, updateSuiteSchedule } from '@/lib/createSuiteSchedule'
import { TriggersSection } from '@/components/TriggersSection'
import { useToast } from '@/hooks/useToast'
import { toUserMessage, extractRawDetails } from '@/lib/userMessage'
import { useRunTemplateLaunch } from '@/hooks/useRunTemplateLaunch'
import { RunTemplateLaunchFooter } from '@/components/RunTemplateLaunchFooter'
import type { ReplayTemplate, RunTemplatePool, RunTemplateSettings, TestSuite } from '@/types'
import {
  DEFAULT_INTER_TEST_DELAY_MS,
  DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
  DEFAULT_SLOW_MOTION_MS,
} from '@ottotester/shared-types'

export function ReplayTemplateDialog({ template, variantId, applicationId, suites, onClose, onSaved, launch, oneTest, pool, presetSuiteId, schedulable, editingSchedule }: {
  template: ReplayTemplate | null
  variantId: string
  /** Needed to list the variant's tests for the Specific tests picker.
   * A prop rather than context, matching the resume
   * dialog: reading context here would make every test that renders this
   * dialog need a provider, and 38 of them do not have one. */
  applicationId: string
  suites: TestSuite[]
  onClose: () => void
  onSaved: () => void
  /** Present when the dialog was opened by the Run button rather than from
   * a list. Swaps the footer for Run and the Save settings
   * box. `settings` is what is on screen; passing it starts the run with
   * those values without saving, and omitting it starts the run with
   * whatever is saved. */
  launch?: (settings?: Record<string, unknown>) => Promise<void> | void
  /** Present when the dialog was opened for one test (Run this Test).
   * `title` is the button's name and `testName` the test. Needs `launch`:
   * the run starts from Run, the caller pins it to the test, and nothing
   * is saved. */
  oneTest?: {
    title: string
    testName: string
  }
  /** Which pool a NEW template is created in.
   * Ignored on edit — the pool is write-once, because a schedule or a CI
   * rule already points at the row and moving it would leave that
   * reference outside its own pool. Omitted means the manual pool, via
   * the schema default. */
  pool?: RunTemplatePool
  /** Open with this suite already chosen, instead of whatever the template
   * has saved. Set by the Run Suite button, which opens this dialog
   * aimed at the suite the operator pressed it on.
   *
   * INITIAL ONLY. It seeds the `whichTests` initializer below and nothing
   * watches it afterwards, because every caller mounts this dialog to open
   * it rather than keeping it mounted. A caller that opens the dialog for
   * one suite and then another must remount it — keying on the suite id is
   * enough — or it will keep showing the first. */
  presetSuiteId?: string
  /** Show the When tab so this run can be started now OR put on a schedule.
   * Set by a suite's Run Suite button. When set, Schedule saves the
   * on-screen settings into a scheduler-pool run-setting the new schedule
   * owns; a hand-run stays ephemeral. Off elsewhere (per-test run, editing a
   * template on Runs) — those cannot schedule. */
  schedulable?: boolean
  /** Editing an existing schedule from Runs. When set, `template` is
   * the schedule's own scheduler-pool run-setting, the When tab shows that
   * schedule's timetable (no Run now), and saving updates both the settings
   * and the timetable. */
  editingSchedule?: {
    _id: string
    frequency?: string
    cronExpression?: string
    timezone?: string
    startDate?: string
    endDate?: string
    daysOfWeek?: number[]
  }
}) {
  const toast = useToast()
  // Failed-test issues open in the repository picked in the app's own
  // settings, through the workspace's GitHub Issues connection. The app
  // comes from context, so no caller has to pass it.
  const failedTestRepositoryId = useAppContextOptional()?.apps.find((a) => a.id === applicationId)?.failedTestRepositoryId ?? null
  const issueTrackingConfigured = !!failedTestRepositoryId
  const failedTestRepoName = useRepositoryName(applicationId, failedTestRepositoryId)
  const [name, setName] = useState(() => {
    // A run or schedule aimed at a suite reads best named after that suite,
    // not the variant's default template — so a schedule made here
    // shows up as "Smoke Tests", not the manual template's name.
    if (presetSuiteId && suites.some(s => s.id === presetSuiteId)) {
      return suites.find(s => s.id === presetSuiteId)?.name || template?.name || ''
    }
    return template?.name || ''
  })
  const [description, setDescription] = useState(template?.description || '')
  /** Which tests this run covers, as ONE choice.
   *
   * `__all__`, a suite id, or `__pick__` for a hand-picked list. Underneath
   * they are two separate stored fields — `suiteId` and `testCaseIds` — and
   * the id list silently wins over the suite at run time. Two controls could
   * therefore disagree with nothing on screen saying which one ran, so there
   * is one, and saving writes whichever field the choice implies and clears
   * the other.
   *
   * A saved id list opens as `__pick__`; anything else falls back to the
   * suite, and an unknown suite falls back to all tests. */
  const [whichTests, setWhichTests] = useState(() => {
    // A caller that opened this FOR a suite wins over the saved
    // selection, including a saved id list. The operator pressed Run on
    // that suite; showing them the template's own choice instead would be
    // answering a question they did not ask. Still validated against the
    // known suites, for the same reason a saved id is.
    if (presetSuiteId && suites.some(s => s.id === presetSuiteId)) return presetSuiteId
    if (template?.testCaseIds?.length) return '__pick__'
    const sid = template?.suiteId || '__all__'
    if (sid === '__all__') return sid
    return suites.some(s => s.id === sid) ? sid : '__all__'
  })
  const [pickedTestIds, setPickedTestIds] = useState<ReadonlySet<string>>(
    () => new Set(template?.testCaseIds ?? []),
  )
  const [testDataMode, setTestDataMode] = useState(toTestDataChoice(template?.testDataMode))
  const [browser, setBrowser] = useState<BrowserOption>(template?.browser || 'chromium')
  const [healOnFailure, setHealOnFailure] = useState(template?.healOnFailure ?? false)
  const [playwrightTimeout, setPlaywrightTimeout] = useState((template?.playwrightTimeout ?? DEFAULT_PLAYWRIGHT_TIMEOUT_MS) / 1000)
  // Per-assertion polling timeout (`await expect(...)`).
  // Separate from the page (test-level) timeout above; the UI
  // exposes this knob in MILLISECONDS (matching Playwright's docs
  // vocabulary and the field's persisted unit) rather than seconds
  // — operators tuning expect() polling typically reason in
  // milliseconds (Playwright's docs, the trace report, and
  // surfacing all use ms). Coalesce to 5000ms for legacy templates
  // fetched before the field existed: the Mongoose schema-level
  // default reads back as 5000 on hydration, but lean() reads
  // skip defaults so the dialog must coalesce too for symmetry.
  // Surface in SECONDS to match the sibling Page
  // timeout row (operators reading "Assertion timeout: 5000" next to
  // "Page timeout: 10" couldn't tell whether the units were mismatched
  // or mistyped). The schema and Playwright API still live in ms; we
  // convert at I/O boundaries (init: ms→s, save: s→ms).
  //
  // `Math.round` on init handles legacy templates saved under the
  // prior 500ms step (e.g., 5500ms → 6s) — without it the input would
  // surface fractional values that don't match the new integer step,
  // and the operator sees an "off" display. First save normalizes.
  const [assertionTimeout, setAssertionTimeout] = useState(Math.round((template?.assertionTimeout ?? 5000) / 1000))
  // Pacing, stored in ms; between tests is shown in seconds.
  // 0 = no pause. A new template starts with the shared defaults; an
  // existing one shows what it stores, and a row without the field reads 0.
  const [interTestDelaySec, setInterTestDelaySec] = useState(
    Math.round((template ? template.interTestDelayMs ?? 0 : DEFAULT_INTER_TEST_DELAY_MS) / 1000),
  )
  const [slowMotionMs, setSlowMotionMs] = useState(
    template ? template.slowMotionMs ?? 0 : DEFAULT_SLOW_MOTION_MS,
  )
  // Coerce persisted values to the known tri-state set before
  // hydrating the Select. The backend route updates ReplayTemplates
  // via `findOneAndUpdate` WITHOUT `runValidators: true` (see
  // replayTemplateRepository.updateOneByIdInWorkspace), so an out-
  // of-enum value could in principle be persisted via a malformed
  // PUT body and surface here — without this guard the Select would
  // render with a value that doesn't match any <option>, leaving the
  // control visibly empty. Belt-and-suspenders: the route should
  // also be tightened, but the dialog must not assume a clean read
  // either.
  const captureTriState = (v: unknown): 'off' | 'on-failure' | 'always' =>
    v === 'off' || v === 'on-failure' || v === 'always' ? v : 'on-failure'
  const [captureTrace, setCaptureTrace] = useState<'off' | 'on-failure' | 'always'>(captureTriState(template?.captureTrace))
  // Paralleling captureTrace. Default 'on-failure'
  // matches the previous always-on-failure screenshot behavior so the
  // dialog opens with the same effective settings legacy templates ran
  // under, without forcing a Mongo migration.
  const [captureScreenshot, setCaptureScreenshot] = useState<'off' | 'on-failure' | 'always'>(captureTriState(template?.captureScreenshot))
  // A template saved before Video capture existed reads as absent, and
  // the run treats that as On failure, so the dialog opens there too.
  const [captureVideo, setCaptureVideo] = useState<'off' | 'on-failure' | 'always'>(captureTriState(template?.captureVideo))
  // `headedMode` was removed — see the dispatcher comment for
  // why (Docker has no X server; the option was silently broken for
  // every customer's canonical execution path). The field is also
  // dropped from the schema + scrubbed from existing docs by a boot-
  // time backfill in `backfillDropHeadedMode.ts`.
  const [logLevel, setLogLevel] = useState<'info' | 'debug' | 'trace'>(template?.logLevel || 'info')
  const [createIssueOnFailure, setCreateIssueOnFailure] = useState(template?.createIssueOnFailure ?? false)
  // GitHub Check Run reporter flag. Default false for all
  // templates (including older docs that lack the field). The field
  // is only meaningful when the workspace has a GitHub CI integration; the
  // runtime dispatch silently skips if none is present.
  const [postCheckRunOnFailure, setPostCheckRunOnFailure] = useState(template?.postCheckRunOnFailure ?? false)
  // Run-health reporting flags. Same shape + defaults as the
  // matching fields on the authoring template editor so the operator
  // doesn't have to remember which template type owns the signal.
  const [reportConsoleErrors, setReportConsoleErrors] = useState(template?.reportConsoleErrors ?? false)
  const [reportNetworkErrors, setReportNetworkErrors] = useState(template?.reportNetworkErrors ?? false)
  /** The variant's tests, for the picker. Fetched only when the picker is
   * open: everyone who runs everything pays nothing, which is most runs.
   * A failed read leaves the list empty, and the picker says so rather than
   * showing an empty box that looks like the variant has no tests. */
  const [availableTests, setAvailableTests] = useState<Array<{ id: string; name: string }>>([])
  const [loadingTests, setLoadingTests] = useState(false)
  const [testsError, setTestsError] = useState(false)
  /** Whether `availableTests` is a real answer. It starts empty and a failed
   * read empties it too, so an empty list alone can't say "no tests". */
  const [testsLoaded, setTestsLoaded] = useState(false)
  // One test's settings hide the picker, so they never need the list.
  const isOneTest = !!oneTest
  useEffect(() => {
    if (whichTests !== '__pick__' || !applicationId || !variantId || isOneTest) return
    let cancelled = false
    setLoadingTests(true)
    setTestsError(false)
    void testPlansAPI.getTestCases(applicationId, variantId)
      .then(rows => {
        if (cancelled) return
        setAvailableTests(rows.map(r => ({ id: r.id, name: r.name })))
        setTestsLoaded(true)
      })
      .catch(() => {
        // Kept apart from an empty list: both leave nothing to show, but
        // "this variant has no tests" is a fact about their app and would
        // be a lie when the read simply failed.
        if (cancelled) return
        setAvailableTests([])
        setTestsLoaded(false)
        setTestsError(true)
      })
      .finally(() => { if (!cancelled) setLoadingTests(false) })
    return () => { cancelled = true }
  }, [whichTests, applicationId, variantId, isOneTest])

  /** The chosen tests that still exist.
   *
   * A template keeps a test's id after the test is deleted, on purpose:
   * removing it could empty the list, and an empty list means all tests.
   * So once the variant's tests have loaded, a chosen id counts only if it
   * is among them. That drives the label, the header, the empty-choice
   * check below and what Save writes, so a deleted test is dropped on the
   * next save and never counted.
   *
   * Until then (still loading, or the read failed) there is nothing to
   * check against, and filtering would drop tests that exist. The saved ids
   * are used as they are, and the run start skips any that were deleted. */
  const existingTestIds = testsLoaded && !loadingTests && !testsError
    ? new Set(availableTests.map(tc => tc.id))
    : null
  const keepExisting = (ids: string[]) => (existingTestIds ? ids.filter(id => existingTestIds.has(id)) : ids)
  const chosenTestIds = keepExisting([...pickedTestIds])

  const togglePickedTest = (id: string) =>
    setPickedTestIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const [saving, setSaving] = useState(false)

  // Unified Run/Schedule dialog. The When tab shows only when the
  // caller allows scheduling (a suite's Run Suite). Settings holds how the
  // suite runs; When picks run-now (ephemeral) or a schedule (its own copy).
  const [activeTab, setActiveTab] = useState<'settings' | 'when'>('settings')
  /** A tab's panel when the dialog has tabs; the content alone when not. */
  const inTab = (id: 'settings' | 'when', content: ReactNode) =>
    schedulable ? <TabsContent value={id} className="mt-0">{content}</TabsContent> : content
  // Editing a schedule is always a schedule (no run-now); creating defaults to
  // run-now so the dialog behaves like today's Run Suite until you pick When.
  const [whenMode, setWhenMode] = useState<'now' | 'schedule'>(editingSchedule ? 'schedule' : 'now')
  const [schedulePayload, setSchedulePayload] = useState<SchedulePayload | null>(null)

  /** "Specific tests" with nothing ticked cannot be saved or run.
   *
   * It would not do nothing — it would run EVERYTHING. The two fields are
   * read in order at trigger time, and an empty id list falls through to
   * the suite, which this choice sets to all tests. So the screen would say
   * Specific tests and the run would cover the lot, with nothing to notice.
   * Blocking is better than quietly reverting to All tests, which is a
   * different silent answer to a choice the operator made.
   *
   * Counted from the tests that still exist, because a template whose
   * chosen tests were all deleted would otherwise save that same empty
   * list. */
  const pickedNothing = whichTests === '__pick__' && chosenTestIds.length === 0

  /** Everything on screen, in the shape the template is stored in.
   *
   * Split out of `handleSave` because the Run button needs
   * the same object without writing it — one builder, so a field added to
   * the form cannot reach the save path and miss the run path. */
  function buildSettings(): RunTemplateSettings {
    return {
      name: name.trim(),
      description: description.trim() || undefined,
      // One control, two stored fields. Whichever the choice does not use is
      // cleared, so a later read cannot find a stale value from the other.
      suiteId: whichTests === '__pick__' ? '__all__' : whichTests,
      testCaseIds: whichTests === '__pick__' ? chosenTestIds : [],
      testDataMode,
      browser,
      healOnFailure,
      playwrightTimeout: playwrightTimeout * 1000,
      // Both timeouts surface in seconds in the
      // UI and are converted to ms here for the schema. The
      // round-then-clamp normalizes out-of-range typed values
      // that may not have been blurred before Save was clicked
      // (the onChange accepts any non-negative integer to keep
      // the "clear-then-type-larger" flow usable; final guard
      // belongs here).
      assertionTimeout: Math.min(Math.max(Math.round(assertionTimeout) || 5, 1), 60) * 1000,
      // s→ms, clamped to [0, 30] seconds (0 = no pause).
      interTestDelayMs: Math.min(Math.max(Math.round(interTestDelaySec) || 0, 0), 30) * 1000,
      // Per-action slow-motion (ms), already in ms.
      slowMotionMs: Math.max(Math.round(slowMotionMs) || 0, 0),
      captureTrace,
      captureScreenshot,
      captureVideo,
      logLevel,
      createIssueOnFailure,
      postCheckRunOnFailure,
      reportConsoleErrors,
      reportNetworkErrors,
    }
  }

  /** Returns true when the write landed. A run with Save settings selected
   * needs to know: a failed save must not be followed by a run against the
   * old values while the screen shows the new ones. */
  async function handleSave(): Promise<boolean> {
    if (!name.trim()) return false
    setSaving(true)
    try {
      const data = { variantId, ...buildSettings() }
      if (template) {
        await replayTemplatesAPI.update(template.id, data)
      } else {
        await replayTemplatesAPI.create({ ...data, ...(pool ? { pool } : {}) })
      }
      onSaved()
      return true
    } catch (err) {
      toast({
        title: 'Failed to save replay template',
        description: toUserMessage(
          err,
          "Couldn't save the replay template. Try again — if the problem continues, check your connection.",
        ),
        rawDetails: extractRawDetails(err) ?? undefined,
        variant: 'error',
      })
      return false
    } finally {
      setSaving(false)
    }
  }

  /** Create a schedule for this suite: save the on-screen settings as
   * a scheduler-pool run-setting the schedule owns, then create the schedule
   * pointing at it. Each schedule keeps its own settings copy, so
   * editing a hand-run never changes what runs overnight. On failure the
   * just-created run-setting is deleted; a failed cleanup is benign — the row
   * never runs on its own. */
  async function handleCreateSchedule() {
    if (!name.trim() || pickedNothing || !schedulePayload) return
    setSaving(true)
    try {
      await createSuiteSchedule({ variantId, settings: buildSettings(), schedule: schedulePayload })
      onSaved()
      onClose()
    } catch (err) {
      toast({
        title: 'Failed to create schedule',
        description: toUserMessage(
          err,
          "Couldn't create the schedule. Try again — if the problem continues, check your connection.",
        ),
        rawDetails: extractRawDetails(err) ?? undefined,
        variant: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  /** Save edits to an existing schedule from Runs: write the settings
   * back to the run-setting the schedule owns, then update its timetable. */
  async function handleUpdateSchedule() {
    if (!editingSchedule || !template || !name.trim() || pickedNothing || !schedulePayload) return
    setSaving(true)
    try {
      await updateSuiteSchedule({
        scheduleId: editingSchedule._id,
        templateId: template.id,
        variantId,
        settings: buildSettings(),
        schedule: schedulePayload,
      })
      onSaved()
      onClose()
    } catch (err) {
      toast({
        title: 'Failed to save schedule',
        description: toUserMessage(
          err,
          "Couldn't save the schedule. Try again — if the problem continues, check your connection.",
        ),
        rawDetails: extractRawDetails(err) ?? undefined,
        variant: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  // Only wired when the dialog was opened by the Run button. `launch` is a
  // no-op stand-in otherwise so the hook's call order never changes with a
  // prop — the rules of hooks do not bend for an optional feature.
  const launcher = useRunTemplateLaunch({
    buildSettings,
    save: handleSave,
    launch: launch ?? (() => {}),
    // Dropping deleted tests from the chosen ones, once the list loads, is
    // the dialog's own doing, not a change to offer to save.
    normalize: settings => Array.isArray(settings.testCaseIds)
      ? { ...settings, testCaseIds: keepExisting(settings.testCaseIds as string[]) }
      : settings,
  })

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{oneTest ? oneTest.title : editingSchedule ? 'Edit Schedule' : schedulable ? 'Run Suite' : template ? 'Edit Replay Template' : 'New Replay Template'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <TabsWhenSchedulable
            schedulable={!!schedulable}
            value={activeTab}
            onValueChange={(v) => setActiveTab(v as 'settings' | 'when')}
          >
          {/* Settings and Schedule: real tabs, so a screen reader hears a tab
              row and the arrow keys move. The row keeps its underline look. */}
          {schedulable && (
            <TabsList
              aria-label="Run settings or schedule"
              className="flex h-auto w-full justify-start gap-1 rounded-none border-b border-border bg-transparent p-0 text-current"
            >
              {(['settings', 'when'] as const).map(t => (
                <TabsTrigger
                  key={t}
                  value={t}
                  className="-mb-px rounded-none border-b-2 border-transparent bg-transparent px-3 py-2 text-muted-foreground shadow-none hover:bg-transparent hover:text-foreground data-[selected]:border-primary data-[selected]:bg-transparent data-[selected]:text-foreground data-[selected]:shadow-none"
                >
                  {t === 'settings' ? 'Settings' : 'Schedule'}
                </TabsTrigger>
              ))}
            </TabsList>
          )}
          {activeTab === 'settings' && inTab('settings', (
          <div className="space-y-4">
          {oneTest ? (
            <p className="text-xs text-muted-foreground">
              Only this test: <span className="font-medium text-foreground">{oneTest.testName}</span>
            </p>
          ) : (
            <>
              <TextField label="Name" value={name} onChange={setName} placeholder="Nightly Smoke" />
              <TextField label="Description (optional)" value={description} onChange={setDescription} placeholder="Brief description" />
            </>
          )}
          <div className="space-y-2">
            <Label id="browser-select-label" className="text-xs">Browser</Label>
            <BrowserSelect value={browser} onChange={setBrowser} ariaLabelledby="browser-select-label" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            {!oneTest && (
            <div className="space-y-2">
              <Select
                label="Which tests"
                labelClassName="text-xs"
                id="which-tests"
                options={[
                  { value: '__all__', label: 'All tests' },
                  ...suites.map(s => ({ value: s.id, label: s.name })),
                  {
                    value: '__pick__',
                    // The closed control has to say WHICH, not just that a
                    // choice was made: "Specific tests…" reads the same for
                    // one test and for twenty, and reopening to find out is
                    // the thing this label exists to save.
                    label: chosenTestIds.length > 0
                      ? `${chosenTestIds.length} test${chosenTestIds.length === 1 ? '' : 's'} chosen`
                      : 'Specific tests…',
                  },
                ]}
                value={whichTests} onChange={v => setWhichTests(v)} />
            </div>
            )}
            <TestDataRow value={testDataMode} onChange={setTestDataMode} align="end" className="space-y-2" />
          </div>
          {/* Only when specific tests are chosen, so the common case of
              running everything looks exactly as it did before. */}
          {whichTests === '__pick__' && !oneTest && (
            <div className="rounded-md border">
              <div className="flex items-center justify-between px-3 py-1.5 border-b bg-muted/40">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Choose tests
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {loadingTests
                    ? 'Loading…'
                    : `${chosenTestIds.length} of ${availableTests.length} chosen`}
                </span>
              </div>
              {!loadingTests && testsError ? (
                <p className="px-3 py-3 text-xs text-destructive">
                  Couldn't load this variant's tests. Close and reopen to try again.
                </p>
              ) : !loadingTests && availableTests.length === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">
                  This variant has no tests yet. Choose All tests, or create some first.
                </p>
              ) : (
                <div className="max-h-44 overflow-auto">
                  {availableTests.map(tc => (
                    <Checkbox key={tc.id} labelClassName="flex items-center gap-2 px-3 py-1.5 text-xs border-b last:border-b-0 cursor-pointer"
                        checked={pickedTestIds.has(tc.id)}
                        onCheckedChange={() => togglePickedTest(tc.id)}>
                      <span className="truncate">{tc.name}</span>
                    </Checkbox>
                  ))}
                </div>
              )}
              {pickedNothing && !loadingTests && !testsError && availableTests.length > 0 && (
                <p className="px-3 py-2 text-xs text-muted-foreground border-t">
                  Select at least one test, or choose All tests.
                </p>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-4">
            {/* No browser action limit here: these runs only run finished
                tests, so no browser actions are taken for them. */}
            <TestTimeLimitRow value={playwrightTimeout} onChange={setPlaywrightTimeout} className="space-y-2" />
            <CheckWaitRow value={assertionTimeout} onChange={setAssertionTimeout} align="end" className="space-y-2" />
            {/* Pacing controls grouped on their own row between the
                timeouts and capture settings; tooltips open inward (tests
                left→start, steps right→end) so they don't clip the dialog. */}
            <BetweenTestsPauseRow value={interTestDelaySec} onChange={setInterTestDelaySec} align="start" />
            <BetweenStepsPauseRow value={slowMotionMs} onChange={setSlowMotionMs} align="end" />
            <div className="space-y-2">
              <Select
                label="Trace capture"
                labelClassName="text-xs"
                options={[{ value: 'off', label: 'Off' }, { value: 'on-failure', label: 'On failure' }, { value: 'always', label: 'Always' }]}
                value={captureTrace} onChange={v => setCaptureTrace(v as any)} />
            </div>
            <div className="space-y-2">
              {/* Mirrors Trace capture row exactly. */}
              <Select
                label="Screenshot capture"
                labelClassName="text-xs"
                options={[{ value: 'off', label: 'Off' }, { value: 'on-failure', label: 'On failure' }, { value: 'always', label: 'Always' }]}
                value={captureScreenshot} onChange={v => setCaptureScreenshot(v as any)} />
            </div>
            <div className="space-y-2">
              <Select
                label="Video capture"
                labelClassName="text-xs"
                id="replay-capture-video"
                options={[{ value: 'off', label: 'Off' }, { value: 'on-failure', label: 'On failure' }, { value: 'always', label: 'Always' }]}
                value={captureVideo} onChange={v => setCaptureVideo(v as any)} />
            </div>
          </div>
          <div className="space-y-1">
            <Select
              label="Log verbosity"
              labelClassName="mb-1 text-xs"
              options={[{ value: 'info', label: 'Info' }, { value: 'debug', label: 'Debug' }, { value: 'trace', label: 'Trace' }]}
              value={logLevel} onChange={v => setLogLevel(v as any)} />
          </div>
          <div className="space-y-2">
            <Checkbox labelClassName="flex items-center gap-2"
                checked={healOnFailure}
                onCheckedChange={setHealOnFailure}>
              <span className="text-sm">Heal on failure</span>
            </Checkbox>
            <Checkbox labelClassName="flex items-center gap-2"
                checked={createIssueOnFailure}
                onCheckedChange={setCreateIssueOnFailure}
                disabled={!issueTrackingConfigured}>
              <span className={`text-sm ${!issueTrackingConfigured ? 'text-muted-foreground' : ''}`}>Create issue on failure</span>
              {issueTrackingConfigured && (
                <Badge variant="statusOk" className="ml-1">
                  ● GitHub{failedTestRepoName ? <> &middot; {failedTestRepoName}</> : null}
                </Badge>
              )}
            </Checkbox>
            {!issueTrackingConfigured && (
              <p className="text-xs text-muted-foreground pl-6">
                Pick a repository in the app's settings first, under "When a test fails, open a GitHub issue in".
              </p>
            )}
            {/* GitHub Check Run reporter. Enabled unconditionally;
                the runtime dispatch guards on the workspace having a
                connected GitHub integration + buildMetadata carrying a
                commitSha. The Tooltip explains what's required so the
                operator knows what to set up.
                Label shortened to plain English (was
                "Post Check Run on failure to linked GitHub
                integration", which read as dev-jargon to the testers
                actually using the dialog); tooltip align flipped to
                `start` so the popover extends INTO the dialog body
                instead of toward the dialog's edge — combined with
                the shorter label this keeps the tooltip inside the
                viewport on small screens. The Tooltip primitive has
                no flip-on-collision today; if a second use site needs
                one, promote at that time. */}
            <Checkbox labelClassName="flex items-center gap-2"
                checked={postCheckRunOnFailure}
                onCheckedChange={setPostCheckRunOnFailure}>
              <span className="text-sm">Notify GitHub on failure (Check Run)</span>
              <Tooltip
                content="Posts a Check Run result to your workspace's GitHub connection whenever this template's runs fail. Requires a GitHub connection in Workspace Settings → Integrations, plus a trigger that carries the commit SHA and repo."
                triggerLabel="What is a GitHub Check Run?"
                align="start"
              >
                <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              </Tooltip>
            </Checkbox>
          </div>

          {/* Issue reporting section. Twin
              toggles gating the run-health UI surfaces per-source.
              Both default ON. Same field names + same shape as the
              authoring template editor so the operator's mental
              model is symmetric across both template surfaces. */}
          <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
            <span className="text-xs font-semibold uppercase leading-none tracking-wide text-muted-foreground">Issue reporting</span>
            <Checkbox labelClassName="flex items-start gap-2" checked={reportConsoleErrors} onCheckedChange={setReportConsoleErrors}>
              <span className="text-sm leading-snug">
                Report console errors
                <span className="block text-xs text-muted-foreground">
                  Surface uncaught <code>pageError</code>, <code>console.error</code>, and <code>console.warn</code> captured during runs from this template.
                </span>
              </span>
            </Checkbox>
            <Checkbox labelClassName="flex items-start gap-2" checked={reportNetworkErrors} onCheckedChange={setReportNetworkErrors}>
              <span className="text-sm leading-snug">
                Report network errors
                <span className="block text-xs text-muted-foreground">
                  Surface HTTP 4xx / 5xx and failed network requests captured during runs from this template.
                </span>
              </span>
            </Checkbox>
          </div>
          {/* Triggers section.
              Only Replay templates get this section (Q7, ADR 0018).
              Not rendered when `template` is null (new template being
              created) — the rule must point at an existing templateId. */}
          {template && !oneTest && (
            <TriggersSection templateId={template.id} templateName={template.name} />
          )}
          </div>
          ))}
          {schedulable && activeTab === 'when' && inTab('when', (
            <div className="space-y-3">
              {/* Editing an existing schedule is always a schedule — no
                  run-now choice; just its timetable, seeded. */}
              {!editingSchedule && (
                <>
                  {/* Two ways to run: radio cards, one picked at a time. */}
                  <RadioGroup
                    aria-label="When to run"
                    value={whenMode}
                    onChange={(v) => setWhenMode(v as typeof whenMode)}
                  >
                    <Radio
                      value="now"
                      hideCircle
                      className="block w-full text-left rounded-md border p-3 transition-colors border-border hover:bg-muted/20 data-[selected]:border-primary data-[selected]:bg-muted/40"
                    >
                      <div className="font-medium text-sm">Run now</div>
                      <div className="text-xs text-muted-foreground mt-0.5">Run once, right now, with the settings on the Settings tab. Nothing is saved.</div>
                    </Radio>
                    <Radio
                      value="schedule"
                      hideCircle
                      className="block w-full text-left rounded-md border p-3 transition-colors border-border hover:bg-muted/20 data-[selected]:border-primary data-[selected]:bg-muted/40"
                    >
                      <div className="font-medium text-sm">Schedule for later</div>
                      <div className="text-xs text-muted-foreground mt-0.5">Run on a repeating timetable. Saves these settings as the schedule's own copy.</div>
                    </Radio>
                  </RadioGroup>
                </>
              )}
              {/* The timetable is always mounted so the popup keeps ONE height
                  whether Run now or Schedule is highlighted:
                  dimmed under Run now, active when Schedule (or when editing an
                  existing schedule). `inert` (not just pointer-events) takes it
                  out of the tab order and the a11y tree while it's inactive, so
                  keyboard users can't focus or edit it under Run now. */}
              <div
                className={`pt-1 ${(!editingSchedule && whenMode === 'now') ? 'opacity-50' : ''}`}
                inert={!editingSchedule && whenMode === 'now'}
              >
                <ScheduleFields
                  initial={editingSchedule ? {
                    frequency: editingSchedule.frequency as any,
                    cronExpression: editingSchedule.cronExpression,
                    timezone: editingSchedule.timezone,
                    startDate: editingSchedule.startDate,
                    endDate: editingSchedule.endDate,
                    daysOfWeek: editingSchedule.daysOfWeek,
                  } : undefined}
                  onChange={setSchedulePayload}
                />
              </div>
            </div>
          ))}
          </TabsWhenSchedulable>
        </DialogBody>
        {schedulable ? (
          // Run now shows the launch footer, with no Save settings box (see
          // the header); only the Schedule mode swaps in a Create Schedule
          // button.
          whenMode === 'now' ? (
            <RunTemplateLaunchFooter
              busy={saving || launcher.busy}
              canRun={!!name.trim() && !pickedNothing}
              onCancel={onClose}
              onRun={() => { void launcher.run(false) }}
            />
          ) : (
            <DialogFooter>
              <Button variant="outline" onPress={onClose}>Cancel</Button>
              <Button
                onPress={() => { void (editingSchedule ? handleUpdateSchedule() : handleCreateSchedule()) }}
                disabled={saving || !name.trim() || pickedNothing || !schedulePayload}
              >
                {saving ? 'Saving…' : editingSchedule ? 'Update Schedule' : 'Create Schedule'}
              </Button>
            </DialogFooter>
          )
        ) : launch ? (
          <RunTemplateLaunchFooter
            busy={saving || launcher.busy}
            // One test's run is that test whatever Which tests or the name
            // say, and both are hidden.
            canRun={oneTest ? true : !!name.trim() && !pickedNothing}
            onCancel={onClose}
            onRun={(save) => { void launcher.run(save) }}
            offerSave={!oneTest && launcher.changed}
          />
        ) : (
          <DialogFooter>
            <Button variant="outline" onPress={onClose}>Cancel</Button>
            <Button onPress={handleSave} disabled={!name.trim() || saving || pickedNothing}>
              {saving ? 'Saving...' : template ? 'Update' : 'Create'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** The picked repository's current name, for the badge beside "Create
 * issue on failure". Best effort: the badge shows "GitHub" alone until
 * this loads, or if it can't. */
/**
 * The Settings and Schedule tabs, only when the dialog has a Schedule tab.
 * Without one, the fields sit in a plain block: tabs with no panel would
 * build a tab row from the fields themselves, as React Aria builds it from
 * everything inside the tabs that is not in a panel.
 */
function TabsWhenSchedulable({ schedulable, value, onValueChange, children }: {
  schedulable: boolean
  value: string
  onValueChange: (value: string) => void
  children: ReactNode
}) {
  if (!schedulable) return <div className="space-y-4">{children}</div>
  return (
    <Tabs defaultValue="settings" value={value} onValueChange={onValueChange} className="space-y-4">
      {children}
    </Tabs>
  )
}

function useRepositoryName(applicationId: string, repositoryId: string | null): string | null {
  const [name, setName] = useState<string | null>(null)
  useEffect(() => {
    setName(null)
    if (!repositoryId) return
    let cancelled = false
    void (async () => {
      try {
        const options = await applicationsAPI.getFailedTestRepositoryOptions(applicationId)
        if (!cancelled) setName(options?.repos.find((r) => r.key === repositoryId)?.name ?? null)
      } catch {
        // The badge falls back to "GitHub".
      }
    })()
    return () => { cancelled = true }
  }, [applicationId, repositoryId])
  return name
}
