/**
 * ResumeTemplateDialog — create / edit a Resume RunTemplate (variant-scoped).
 *
 * Resume templates are a first-class
 * RunTemplate kind (kind='resume') stored alongside replay and generation
 * templates in the unified `runtemplates` collection. This dialog manages
 * the resume-specific fields:
 *   - phaseFilter — which phases to run (generate / execute / heal);
 *     defaults to all three (broadest resume)
 *   - Browser + timing — playwrightTimeout, browserStepTimeout (shown only
 *     while Generate is selected), assertionTimeout, captureTrace, captureVideo
 *   - Diagnostics — logLevel, testDataMode, reportConsoleErrors, reportNetworkErrors
 *
 * Mirrors the shape of `ReplayTemplateDialog` (same field density, same
 * import set) so the two editors stay symmetric as the dialog surface
 * grows. Does NOT contain the generate-mode-specific fields
 * (aiInstructions, phases, stabilityExpectation) — those live only on
 * generation templates.
 *
 * `maxTestCases` is NOT generate-only: resume batches its generate pass to
 * that slice size too. This dialog offers it through the same field the
 * Create dialog uses (`MaxTestCasesRow`). An existing template shows what
 * it stores, or 1 when it stores nothing, which is how the server reads
 * it. A new template starts empty and takes the per-run ceiling once the
 * server says what it is; saved while still empty, it leaves the number
 * out and the server stores the ceiling.
 *
 * **One test.** Write this Test and Run and Fix open this dialog for a
 * single test (`oneTest`), so the run's settings are on screen before it
 * starts. Then the values start from what that button sends, the title is
 * the button's name, and there is no Save settings box: saving would write
 * one test's run, such as Run and Fix's longer timeouts, into the settings
 * every Resume shares. Name, description, default and the test count are
 * hidden, since nothing is saved and the run is one test.
 *
 * Architecture: this is a UI component; the RunTemplate write path goes
 * through `runTemplatesAPI.create/update`, not through the old
 * `applicationsAPI.update(appId, { templates })` pattern.
 */
import { useState } from 'react'
import {
  Button,
  Label,
  Input,
  Select,
  Checkbox,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from '@/components/ui'
import { runTemplatesAPI } from '@/lib/api'
import { BetweenTestsPauseRow } from '@/components/BetweenTestsPauseRow'
import { BetweenStepsPauseRow } from '@/components/BetweenStepsPauseRow'
import { TestDataRow, toTestDataChoice } from '@/components/TestDataRow'
import { TestTimeLimitRow } from '@/components/TestTimeLimitRow'
import { CheckWaitRow } from '@/components/CheckWaitRow'
import { BrowserStepLimitRow, browserStepLimitError, browserStepMsToSave, openingBrowserStepSeconds } from '@/components/BrowserStepLimitRow'
import { useToast } from '@/hooks/useToast'
import { toUserMessage, extractRawDetails } from '@/lib/userMessage'
import { useRunTemplateLaunch } from '@/hooks/useRunTemplateLaunch'
import { RunTemplateLaunchFooter } from '@/components/RunTemplateLaunchFooter'
import { MaxTestCasesRow, trimToCeiling, useMaxTestCases } from '@/components/MaxTestCasesRow'
import type { RunTemplateSettings, UpdateRunTemplateInput, UnifiedRunTemplate, PipelinePhase, LogLevel } from '@/types'
import {
  DEFAULT_INTER_TEST_DELAY_MS,
  DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
  DEFAULT_SLOW_MOTION_MS,
} from '@ottotester/shared-types'

/** The three phases a resume run can execute. Plan is handled by the
 * orchestrator's resume logic (it re-uses the existing plan, never
 * re-plans from scratch), so it is not surfaced as a user toggle here. */
const RESUME_PHASE_OPTIONS: ReadonlyArray<{ value: PipelinePhase; label: string }> = [
  { value: 'generate', label: 'Generate' },
  { value: 'execute', label: 'Execute' },
  { value: 'heal', label: 'Heal' },
]

export function ResumeTemplateDialog({
  template,
  variantId,
  applicationId,
  onClose,
  onSaved,
  launch,
  oneTest,
}: {
  /** Existing resume template to edit, or null to create a new one. */
  template: UnifiedRunTemplate | null
  variantId: string
  /** Application id of the variant. Required at CREATE time so the
   * cascade on application delete (`runTemplateRepo.cascadeApplicationDelete`)
   * can find resume templates to drop. The backend schema does not
   * auto-derive this, so the UI must pass it explicitly. */
  applicationId: string
  /** Present when the dialog was opened by the Resume button rather than
   * from a list. Swaps the footer for Run and the Save
   * settings box. Passing `settings` runs with what is on screen without
   * saving it. */
  launch?: (settings?: Record<string, unknown>) => Promise<void> | void
  /** Present when the dialog was opened for one test (Write this Test, Run
   * and Fix). `title` is the button's name, `testName` the test, and
   * `initial` what that button sends, laid over the saved values. Needs
   * `launch`: the run starts from Run, and nothing is saved. */
  oneTest?: {
    title: string
    testName: string
    initial?: Partial<RunTemplateSettings>
  }
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const [name, setName] = useState(template?.name || '')
  const [description, setDescription] = useState(template?.description || '')

  /** Where the run's values start: the saved template, with a one-test
   * button's own values on top. */
  const start: Partial<UnifiedRunTemplate> | null = oneTest?.initial
    ? { ...template, ...oneTest.initial }
    : template

  // phaseFilter — which phases resume runs execute. Empty / absent means
  // "all three" (the orchestrator's broadest resume). Default to all three
  // so new templates run the full resume pipeline out of the box.
  const [phaseFilter, setPhaseFilter] = useState<PipelinePhase[]>(
    () => start?.phaseFilter?.length ? start.phaseFilter : ['generate', 'execute', 'heal'],
  )

  // How many unfinished tests one run takes. An existing template shows
  // what it stores, or 1 when it stores nothing, which is how the server
  // reads it. A new template starts empty and takes the ceiling once it is
  // known. Not used for one test.
  const maxTestCases = useMaxTestCases(template ? Math.max(template.maxTestCases ?? 1, 1) : null)

  // Timing — same unit conventions as ReplayTemplateDialog and
  // TestAuthoringTemplateDialog: UI surfaces in seconds, schema in ms.
  const [playwrightTimeout, setPlaywrightTimeout] = useState(
    (start?.playwrightTimeout ?? DEFAULT_PLAYWRIGHT_TIMEOUT_MS) / 1000,
  )
  // "Time limit per browser action", in seconds. It matters only when
  // the run writes (Generate is selected): only then is the row shown and
  // its rule enforced. Opens on the value a run would use.
  const [browserStepSec, setBrowserStepSec] = useState(() =>
    openingBrowserStepSeconds(start?.browserStepTimeout, playwrightTimeout),
  )
  const writes = phaseFilter.includes('generate')
  const browserStepError = writes ? browserStepLimitError(browserStepSec, playwrightTimeout) : null
  const browserStepToSave = browserStepMsToSave(browserStepSec, playwrightTimeout, writes)
  // Coerce assertionTimeout from ms→s. Math.round handles legacy rows
  // saved under the old 500ms step (5500ms → 6s), matching the pattern
  // in the other two dialog files.
  const [assertionTimeout, setAssertionTimeout] = useState(
    Math.round((start?.assertionTimeout ?? 5000) / 1000),
  )
  // Pacing, stored in ms; between tests is shown in seconds.
  // 0 = no pause. A new template starts with the shared defaults; an
  // existing one shows what it stores, and a row without the field reads 0.
  const [interTestDelaySec, setInterTestDelaySec] = useState(
    Math.round((start ? start.interTestDelayMs ?? 0 : DEFAULT_INTER_TEST_DELAY_MS) / 1000),
  )
  const [slowMotionMs, setSlowMotionMs] = useState(
    start ? start.slowMotionMs ?? 0 : DEFAULT_SLOW_MOTION_MS,
  )
  const [captureTrace, setCaptureTrace] = useState<'off' | 'on-failure' | 'always'>(
    start?.captureTrace || 'on-failure',
  )
  // Absent on a template saved before Video capture existed: the run
  // keeps failures only, so the dialog opens on On failure too.
  const [captureVideo, setCaptureVideo] = useState<'off' | 'on-failure' | 'always'>(
    start?.captureVideo || 'on-failure',
  )
  const [logLevel, setLogLevel] = useState<LogLevel>(start?.logLevel || 'info')
  const [testDataMode, setTestDataMode] = useState(toTestDataChoice(start?.testDataMode))
  // Run-health reporting flags. Same shape + defaults as the
  // matching fields on the other two template editors so the operator's
  // mental model is symmetric across all three.
  const [reportConsoleErrors, setReportConsoleErrors] = useState(
    start?.reportConsoleErrors ?? false,
  )
  const [reportNetworkErrors, setReportNetworkErrors] = useState(
    start?.reportNetworkErrors ?? false,
  )
  const [isDefault, setIsDefault] = useState(template?.isDefault ?? false)
  const [saving, setSaving] = useState(false)

  function togglePhase(phase: PipelinePhase) {
    setPhaseFilter(prev =>
      prev.includes(phase) ? prev.filter(p => p !== phase) : [...prev, phase],
    )
  }

  /** Everything on screen that describes how the run behaves.
   *
   * Split out of `handleSave` so the Run button sends the
   * same object without writing it. `isDefault` is deliberately NOT here:
   * it says which template this is, not how the run goes, and it is one of
   * the fields a per-run override may not carry. */
  function buildSettings(): RunTemplateSettings {
    return {
      name: name.trim(),
      description: description.trim() || undefined,
      // Empty phaseFilter means "all phases" to the orchestrator. Send
      // the explicit list so the template accurately reflects intent.
      phaseFilter: phaseFilter.length ? phaseFilter : ['generate', 'execute', 'heal'],
      playwrightTimeout: playwrightTimeout * 1000,
      // Left out when it is to be cleared (hidden, with a limit per test
      // under its minimum): a run refuses an empty number, and the save
      // adds the clear itself (`handleSave`).
      ...(browserStepToSave !== null ? { browserStepTimeout: browserStepToSave } : {}),
      // s→ms, clamped to [1, 60] seconds — same guard as the other dialogs.
      assertionTimeout: Math.min(Math.max(Math.round(assertionTimeout) || 5, 1), 60) * 1000,
      // s→ms, clamped to [0, 30] seconds (0 = no pause).
      interTestDelayMs: Math.min(Math.max(Math.round(interTestDelaySec) || 0, 0), 30) * 1000,
      // Per-action slow-motion (ms), already in ms.
      slowMotionMs: Math.max(Math.round(slowMotionMs) || 0, 0),
      captureTrace,
      captureVideo,
      logLevel,
      testDataMode,
      reportConsoleErrors,
      reportNetworkErrors,
      // Left out while the field is empty, never sent as null: a run
      // refuses a null number, and a new template saved empty is given the
      // ceiling by the server. Left out for one test too, where the run's
      // scope is that test whatever the number says.
      ...(!oneTest && maxTestCases.value !== null ? { maxTestCases: maxTestCases.value } : {}),
    }
  }

  /** Returns true when the write landed — see the replay dialog for why
   * a run that saves first needs to know. */
  async function handleSave(): Promise<boolean> {
    if (!name.trim()) return false
    setSaving(true)
    try {
      const payload: UpdateRunTemplateInput = {
        ...buildSettings(),
        // Clears a saved limit the hidden field could not hold (see
        // `browserStepMsToSave`); left out, the saved one would stay and
        // the save would be refused for it.
        ...(browserStepToSave === null ? { browserStepTimeout: null } : {}),
        isDefault,
      }
      if (template?.id) {
        await runTemplatesAPI.update(template.id, payload)
      } else {
        await runTemplatesAPI.create({
          ...payload,
          kind: 'resume',
          variantId,
          // applicationId is REQUIRED at create time. The
          // application-deletion cascade on the backend
          // (cascadeApplicationDelete) uses applicationId to find
          // resume/generation templates to drop; missing it leaves
          // orphan resume rows behind after the parent app is deleted.
          applicationId,
        })
      }
      onSaved()
      return true
    } catch (err) {
      toast({
        title: 'Failed to save resume template',
        description: toUserMessage(
          err,
          "Couldn't save the resume template. Try again — if the problem continues, check your connection.",
        ),
        rawDetails: extractRawDetails(err) ?? undefined,
        variant: 'error',
      })
      return false
    } finally {
      setSaving(false)
    }
  }

  // Only meaningful when opened by the Resume button; the stand-in keeps
  // the hook call unconditional.
  const launcher = useRunTemplateLaunch({
    buildSettings,
    save: handleSave,
    launch: launch ?? (() => {}),
    normalize: settings => trimToCeiling(settings, maxTestCases.ceiling),
    savedOnly: isDefault,
  })

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{oneTest ? oneTest.title : template ? 'Edit Resume Template' : 'New Resume Template'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {oneTest ? (
            <p className="text-xs text-muted-foreground">
              Only this test: <span className="font-medium text-foreground">{oneTest.testName}</span>
            </p>
          ) : (
            <>
              <div className="space-y-2">
                <Label>Name</Label>
                <Input value={name} onChange={e => setName(e.target.value)} placeholder="Default Resume Incomplete Work" />
              </div>
              <div className="space-y-2">
                <Label>Description (optional)</Label>
                <Input value={description} onChange={e => setDescription(e.target.value)} placeholder="Brief description" />
              </div>
            </>
          )}

          {/* Phase filter — which phases to run on resume. All three
              default-selected for the broadest resume behavior. The user
              can narrow to e.g. "execute + heal" to skip regeneration of
              already-scripted tests. */}
          <div className="space-y-2">
            <Label className="text-xs">Resume phases</Label>
            <div className="flex gap-1">
              {RESUME_PHASE_OPTIONS.map(({ value, label }) => {
                const active = phaseFilter.includes(value)
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => togglePhase(value)}
                    className={`px-3 py-1.5 rounded text-sm font-medium transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground hover:bg-muted/80'
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
            {!oneTest && (
              <p className="text-[10px] text-muted-foreground">
                Only processes test cases that were not completed in a previous run.
              </p>
            )}
          </div>

          {!oneTest && (
            <MaxTestCasesRow
              value={maxTestCases.value}
              onChange={maxTestCases.setValue}
              ceiling={maxTestCases.ceiling}
              hint="Each run writes up to this many unfinished tests."
            />
          )}

          <div className="grid grid-cols-2 gap-4">
            <TestTimeLimitRow value={playwrightTimeout} onChange={setPlaywrightTimeout} className="space-y-2" />
            <CheckWaitRow value={assertionTimeout} onChange={setAssertionTimeout} align="end" className="space-y-2" />
            {/* Only while Generate is selected: only writing a test takes
                browser actions. On its own line, with an empty cell beside
                it, so the pause pair below keeps its row. */}
            {writes && (
              <>
                <BrowserStepLimitRow
                  value={browserStepSec}
                  perTestSeconds={playwrightTimeout}
                  onChange={setBrowserStepSec}
                  align="start"
                />
                <div />
              </>
            )}
            {/* Pacing pair on its own row; tooltips open inward
                (tests left→start, steps right→end) so they don't clip. */}
            <BetweenTestsPauseRow value={interTestDelaySec} onChange={setInterTestDelaySec} align="start" />
            <BetweenStepsPauseRow value={slowMotionMs} onChange={setSlowMotionMs} align="end" />
            <div className="space-y-2">
              <Label className="text-xs">Trace capture</Label>
              <Select
                aria-label="Trace capture"
                options={[
                  { value: 'off', label: 'Off' },
                  { value: 'on-failure', label: 'On failure (default)' },
                  { value: 'always', label: 'Always' },
                ]}
                value={captureTrace}
                onChange={v => setCaptureTrace(v as 'off' | 'on-failure' | 'always')}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="resume-capture-video" className="text-xs">Video capture</Label>
              <Select
                id="resume-capture-video"
                options={[
                  { value: 'off', label: 'Off' },
                  { value: 'on-failure', label: 'On failure (default)' },
                  { value: 'always', label: 'Always' },
                ]}
                value={captureVideo}
                onChange={v => setCaptureVideo(v as 'off' | 'on-failure' | 'always')}
              />
            </div>
            <TestDataRow value={testDataMode} onChange={setTestDataMode} align="start" className="space-y-2" />
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Activity log verbosity</Label>
            <Select
              aria-label="Activity log verbosity"
              options={[
                { value: 'info', label: 'Info (default)' },
                { value: 'debug', label: 'Debug' },
                { value: 'trace', label: 'Trace' },
              ]}
              value={logLevel}
              onChange={v => setLogLevel(v as LogLevel)}
            />
          </div>

          {/* Issue reporting section. Same shape as the other
              two editors for symmetric operator mental model. */}
          <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
            <Label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Issue reporting</Label>
            <label className="flex items-start gap-2">
              <Checkbox checked={reportConsoleErrors} onCheckedChange={setReportConsoleErrors} />
              <span className="text-sm leading-snug">
                Report console errors
                <span className="block text-xs text-muted-foreground">
                  Surface uncaught <code>pageError</code>, <code>console.error</code>, and <code>console.warn</code> captured during runs from this template.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2">
              <Checkbox checked={reportNetworkErrors} onCheckedChange={setReportNetworkErrors} />
              <span className="text-sm leading-snug">
                Report network errors
                <span className="block text-xs text-muted-foreground">
                  Surface HTTP 4xx / 5xx and failed network requests captured during runs from this template.
                </span>
              </span>
            </label>
          </div>

          {!oneTest && (
            <label className="flex items-center gap-2">
              <Checkbox checked={isDefault} onCheckedChange={setIsDefault} />
              <span className="text-sm">Set as default template</span>
            </label>
          )}
        </DialogBody>
        {launch ? (
          <RunTemplateLaunchFooter
            busy={saving || launcher.busy}
            canRun={(oneTest ? true : !!name.trim()) && !browserStepError}
            onCancel={onClose}
            onRun={(save) => { void launcher.run(save) }}
            offerSave={!oneTest && launcher.changed}
          />
        ) : (
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button onClick={handleSave} disabled={!name.trim() || saving || !!browserStepError}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
