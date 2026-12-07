/**
 * TestAuthoringTemplateDialog — create / edit a Test Authoring Template
 * (app-scoped). Both the Start (TestRunner) page and any future
 * configuration surface render the same editor.
 *
 * History — this lived in `pages/Templates.tsx` until the
 * Templates page was retired in favor of inline CRUD on the Start
 * page. Renamed from `GenerationTemplateDialog`: the
 * template drives plan → generate → execute → heal (in discover or
 * resume mode), so "generation" undersold it.
 *
 * The rename also removed the client-side AI-Hints primer (`composePrimer` /
 * `HINT_PRIMERS` / the APP CONTEXT block): the variant's application
 * context is already injected server-side into every agent's system
 * prompt (`applicationContext.ts`), so stitching it into the Agent
 * Prompt textarea here was a duplicate — added earlier, then
 * superseded when the server-side block landed. The Agent Prompt
 * textarea is now a clean user-authored field, and the Test Type
 * selector (which only ever drove the primer) was dropped with it.
 */
import { useEffect, useId, useMemo, useState } from 'react'
import { Info, Table as TableIcon } from 'lucide-react'
import {
  Badge,
  Button,
  Label,
  Input,
  Select,
  SearchableSelect,
  Textarea,
  Checkbox,
  Tooltip,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  type SearchableSelectOption,
} from '@/components/ui'

import { applicationsAPI, runTemplatesAPI, testDataSetsAPI, type TestDataSetSummary } from '@/lib/api'
import { MaxTestCasesRow, trimToCeiling, useMaxTestCases } from '@/components/MaxTestCasesRow'
import { useToast } from '@/hooks/useToast'
import { useSignedInUserId } from '@/hooks/useIdentity'
import { toUserMessage, extractRawDetails } from '@/lib/userMessage'
import { useAsyncAction } from '@/hooks/useAsyncAction'
import { useRunTemplateLaunch } from '@/hooks/useRunTemplateLaunch'
import { RunTemplateLaunchFooter } from '@/components/RunTemplateLaunchFooter'
import type { RunTemplate, RunTemplateSettings, UpdateRunTemplateInput, UnifiedRunTemplate, PipelinePhase, LogLevel, StabilityExpectation, CandidateTest, CandidateScriptedTier } from '@/types'
import { CandidatePickerPanel } from '@/components/CandidatePickerPanel'
import { BetweenTestsPauseRow } from '@/components/BetweenTestsPauseRow'
import { BetweenStepsPauseRow } from '@/components/BetweenStepsPauseRow'
import { TestDataRow, toTestDataChoice } from '@/components/TestDataRow'
import { TestTimeLimitRow } from '@/components/TestTimeLimitRow'
import { CheckWaitRow } from '@/components/CheckWaitRow'
import { BrowserStepLimitRow, browserStepLimitError, browserStepMsToSave, openingBrowserStepSeconds } from '@/components/BrowserStepLimitRow'
import { PromptHints } from '@/components/PromptHints'
import { PromptExamples } from '@/components/PromptExamples'
import {
  DEFAULT_INTER_TEST_DELAY_MS,
  DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
  DEFAULT_SLOW_MOTION_MS,
} from '@ottotester/shared-types'

/** The "Automatically replace weak checks" tooltip, in the maintainer's
 * words. */
const REPLACE_WEAK_CHECKS_TIP =
  'When this is on, OttoTester replaces any check in your Agent Prompt that would pass on any page, like "the page loads", with checks that prove the feature works. When it\'s off, your checks are kept as you wrote them.'

/** Feature Status options — the two `stabilityExpectation`
 * values, their radio labels, and the hover-tooltip copy. The tooltip
 * text is user-facing, so it uses the `OttoTester` brand spelling. */
const FEATURE_STATUS_OPTIONS: ReadonlyArray<{
  value: StabilityExpectation
  label: string
  tip: string
}> = [
  {
    value: 'established',
    label: 'Existing feature (already working in production)',
    tip: 'Already working in production. OttoTester will repair brittle tests aggressively.',
  },
  {
    value: 'volatile',
    label: 'New or recently changed feature',
    tip: 'Product behavior may still be evolving. OttoTester will stay conservative as a failure might be a genuine behavior change.',
  },
]

export function TestAuthoringTemplateDialog({ template, allTemplates: _allTemplates, appId, variantId, onClose, onSaved, launch, pickedFromCandidates, title }: {
  /** Existing template to edit, or null to create a new one.
   *
   * Accepts either shape: `RunTemplate` is the older per-kind
   * type, `UnifiedRunTemplate` is what `/run-templates` actually returns
   * and what every caller now hands over. Both carry the generation
   * fields this dialog reads, so the union is honest where the previous
   * `as unknown as` cast at each call site was not — a cast hides shape
   * drift between the two rather than reporting it. */
  template: RunTemplate | UnifiedRunTemplate | null
  /** All existing generation templates for this app (used only for the
   * legacy `isDefault` de-dup logic; callers still pass the app-level
   * list while the migration to variant-scoped templates is in progress). */
  allTemplates: RunTemplate[]
  appId: string
  /** Variant the new RunTemplate will be bound to. Required because
   * generation templates are now stored as RunTemplate documents scoped
   * to the variant, not as embedded objects on the Application. */
  variantId: string
  onClose: () => void
  onSaved: () => void
  /** Present when the dialog was opened by the Create Tests button rather than
   * from a list. Swaps the footer for Run and the Save
   * settings box. Passing `settings` runs with what is on screen without
   * saving it. */
  launch?: (settings?: Record<string, unknown>) => Promise<void> | void
  /** Present when the dialog was opened from a selection on the Proposed
   * tab, carrying how many suggestions were ticked.
   *
   * Two effects, both scoped to that entry point:
   *
   *   - `count` prefills Max test cases, so picking six does not run
   *     against a saved ceiling of one. Prefill only — the operator can
   *     change it before starting.
   *   - saving stops writing `pickedCandidateIds`. Those picks belong to
   *     this run and ride the trigger; writing them would change what
   *     every future trigger of a shared template does, including
   *     scheduled ones.
   *
   * Deliberately narrower than `launch`. New Test opens this dialog with
   * `launch` too, and there the candidate picker inside the dialog IS
   * template state that Save settings should persist. */
  pickedFromCandidates?: { count: number }
  /** The dialog's title, named for the button that opened it ("New Test",
   * "Create tests"). Without it the title names the settings themselves,
   * which is right only when they were opened from the settings list. The
   * Run Tests and Resume Tests dialogs take theirs the same way, from
   * `oneTest.title`. */
  title?: string
}) {
  const toast = useToast()
  const [name, setName] = useState(template?.name || '')
  const [description, setDescription] = useState(template?.description || '')

  // Agent Prompt — user-authored, app-specific instructions only. As of
  // the rename nothing is auto-stitched here (the old category / APP CONTEXT
  // primer was removed); the field starts empty on a fresh template.
  const [aiInstructions, setAiInstructions] = useState(template?.aiInstructions || '')

  // Defaults for a fresh template:
  //   - Max test cases: 1 (operators creating their first
  //     Generation/Resume template should hit the fastest smoke-the-flow
  //     loop; multi-test runs obscure whether the basics work. They can
  //     dial up explicitly when they want more.)
  //   - Time limit per test: the shared default, 3 minutes
  //
  // Categories / Headed mode / Capture screenshots were retired.
  // The Agent Prompt is now the sole user-authored
  // steering channel; generation runs are always headless (no Xvfb in
  // the container); trace capture handles diagnostic screenshots.
  //
  // Floor at 1: legacy resume templates may have been saved with
  // maxTestCases=0 (the old zero sentinel, since retired).
  // Default of 1 lands on a usable value and the route validator (which
  // now requires >=1 on every run) never trips.
  // Prefilled from the selection when opened from the Proposed tab,
  // else the template's own value. Clamped the same way either
  // way, so a selection larger than the hard cap lands on the cap rather
  // than being sent as-is.
  // Seeded without an upper clamp, because the ceiling is not known at
  // first render. The shared hook trims it once the ceiling
  // arrives, so a prefill above it does not sit on screen as a number the
  // run will not honor, and the server clamps whatever it is sent.
  const maxTestCases = useMaxTestCases(
    Math.max(pickedFromCandidates?.count ?? template?.maxTestCases ?? 1, 1),
  )
  const [playwrightTimeout, setPlaywrightTimeout] = useState((template?.playwrightTimeout ?? DEFAULT_PLAYWRIGHT_TIMEOUT_MS) / 1000)
  // "Time limit per browser action", in seconds. Opens on the value a run
  // would use, so settings saved before it existed open on one they can
  // save: the default, never above the time limit per test.
  const [browserStepSec, setBrowserStepSec] = useState(() =>
    openingBrowserStepSeconds(template?.browserStepTimeout, playwrightTimeout),
  )
  const browserStepError = browserStepLimitError(browserStepSec, playwrightTimeout)
  const browserStepToSave = browserStepMsToSave(browserStepSec, playwrightTimeout, true)
  // Per-assertion polling timeout (`await expect(...)`).
  // Same shape + UI unit (ms) as the matching field on the replay
  // template editor so the two surfaces stay symmetric. The UI
  // surfaces this knob in milliseconds (not seconds) — Playwright's
  // docs, the trace report, and operator-facing surfacing all use
  // ms for assertion timeouts. Default 5000 matches Playwright's
  // built-in; legacy templates without the field coalesce to 5000.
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
  const [captureTrace, setCaptureTrace] = useState<'off' | 'on-failure' | 'always'>(template?.captureTrace || 'on-failure')
  // Absent on a template saved before Video capture existed: the run
  // keeps failures only, so the dialog opens on On failure too.
  const [captureVideo, setCaptureVideo] = useState<'off' | 'on-failure' | 'always'>(template?.captureVideo || 'on-failure')
  // Run-health reporting flags. Coalesce-`?? false` to match the
  // opt-in schema default: a template fetched without the field — or a
  // brand-new one — starts OFF. Turning a flag on forces full traces
  // (storage), so it's deliberately opt-in. Existing templates that stored
  // `true` keep it.
  const [reportConsoleErrors, setReportConsoleErrors] = useState(template?.reportConsoleErrors ?? false)
  const [reportNetworkErrors, setReportNetworkErrors] = useState(template?.reportNetworkErrors ?? false)
  // Plan is mandatory — generate/execute/heal all assume a plan was
  // already produced. Defend against a stored template whose phases
  // were saved before this rule landed by force-prepending 'plan'.
  // Heal is on by default for a fresh template.
  const [phases, setPhases] = useState<PipelinePhase[]>(() => {
    const initial = template?.phases || ['plan', 'generate', 'execute', 'heal']
    return initial.includes('plan') ? initial : ['plan', ...initial]
  })
  const [logLevel, setLogLevel] = useState<LogLevel>(template?.logLevel || 'info')
  const [testDataMode, setTestDataMode] = useState(toTestDataChoice(template?.testDataMode))
  // "Add input variations": have the planner derive each fill field's
  // valid input classes and seed one Test Data row per class. Opt-in, off by
  // default (extra rows cost run time under All rows).
  const [addInputVariations, setAddInputVariations] = useState(template?.addInputVariations ?? false)
  // "Test Data Sets to use (optional)": the ids of the Sets the tester
  // picked, in the order they were added. Held here rather than in the
  // field because `buildSettings` sends them on both Save and Run.
  const [testDataSetIds, setTestDataSetIds] = useState<string[]>(template?.testDataSetIds ?? [])
  // "Automatically plan prerequisite tests". A template saved before the
  // setting existed has no value and runs with it on, so it opens selected.
  const [planPrerequisiteTests, setPlanPrerequisiteTests] = useState(template?.planPrerequisiteTests ?? true)
  // "Automatically replace weak checks". Off by default, and a template
  // saved before the setting existed opens cleared, as it runs.
  const [replaceWeakChecks, setReplaceWeakChecks] = useState(template?.replaceWeakChecks === true)
  // Feature Status — biases healer aggressiveness. Defaults to
  // 'established' so a fresh template (and any legacy template with no
  // stored value) keeps the baseline aggressive-heal behavior.
  const [stabilityExpectation, setStabilityExpectation] = useState<StabilityExpectation>(template?.stabilityExpectation ?? 'established')
  const [isDefault, setIsDefault] = useState(template?.isDefault ?? false)

  // Candidate tests inherited from this app (replaces
  // the ref-doc-filename callout). Fetched on
  // mount so the read-only callout under the Agent Prompt textarea
  // can show the user what scaffolds the planner has available for
  // matching against their typed prompt at run time. Read-only
  // here — candidate management happens on the Application page's
  // Candidates tab (we link there). Reset to [] on every appId
  // change AND on fetch failure so a stale list from a previous
  // app can't leak into the current one.
  const [candidates, setCandidates] = useState<CandidateTest[]>([])
  // Ticked candidates in the picker. SAVED on the template as
  // `pickedCandidateIds`: each pick becomes a test linked back to its candidate
  // at run time. Seeded from the edited template so the selection round-trips;
  // reset when the app/variant changes.
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<string>>(
    new Set(template?.pickedCandidateIds ?? []),
  )
  // For the no-candidates prompt hints: the app's domain label flavors
  // the worked example. Best-effort; absent it, the hints fall back to
  // generic copy.
  const [appDomain, setAppDomain] = useState<string | undefined>(undefined)
  // Per-candidate scripted tier in THIS variant, so the picker can
  // badge candidates that already have a test and stop offering them as fresh
  // picks. Keyed by candidate `_id`; absent key → treat as not-yet-scripted.
  // Best-effort: a failed fetch leaves the map empty (every candidate pickable).
  const [scriptedTierById, setScriptedTierById] = useState<Record<string, CandidateScriptedTier>>({})
  // Per-candidate "already covered by an existing test" (cosine ≥ the
  // duplicate threshold), fetched in the SAME scripted-status round-trip.
  // Best-effort: a failed fetch leaves it empty (no coverage badges).
  const [coverageByCandidate, setCoverageByCandidate] = useState<Record<string, { name: string; score: number }>>({})
  // Gate the picker-vs-hints choice on the candidates fetch having
  // resolved, so an app that HAS candidates doesn't briefly flash the hints
  // panel (candidates starts `[]`) before the picker swaps in (Copilot review).
  const [candidatesLoaded, setCandidatesLoaded] = useState(false)
  useEffect(() => {
    let cancelled = false
    setCandidates([])
    // Re-seed from the edited template (not blank) so a saved selection
    // survives an app/variant-driven refetch; a fresh template seeds empty.
    setSelectedCandidateIds(new Set(template?.pickedCandidateIds ?? []))
    setAppDomain(undefined)
    setScriptedTierById({})
    setCoverageByCandidate({})
    setCandidatesLoaded(false)
    applicationsAPI.listCandidates(appId).then(
      (list) => { if (!cancelled) { setCandidates(list); setCandidatesLoaded(true) } },
      () => { if (!cancelled) setCandidatesLoaded(true) /* empty → hints */ },
    )
    applicationsAPI.scriptedStatus(appId, variantId).then(
      (res) => {
        if (!cancelled) {
          setScriptedTierById(res.byCandidate ?? {})
          setCoverageByCandidate(res.coverageByCandidate ?? {})
        }
      },
      () => { /* swallow — without it every candidate stays pickable */ },
    )
    applicationsAPI.getById(appId).then(
      (app) => { if (!cancelled) setAppDomain(app?.applicationDomain) },
      () => { /* swallow — generic example without a domain */ },
    )
    return () => { cancelled = true }
  }, [appId, variantId])

  // Append a hint fragment/example into the prompt without running it
  // onto existing text. Shared by the no-candidate PromptHints chips and the
  // compact "Need ideas?" example shown when candidates exist.
  const insertPromptText = (text: string) =>
    setAiInstructions(prev => (!prev ? text : (/\s$/.test(prev) ? prev + text : `${prev} ${text}`)))

  // Wrapped in useAsyncAction so the Save button auto-disables
  // while the create/update POST is in-flight. The previous gate was
  // only `!name.trim()`, which let an operator double-click and fire
  // two POSTs (the second one usually rejected by a server-side
  // uniqueness constraint but the toast noise was ugly).
  /** Everything on screen that describes how the run behaves.
   *
   * Split out of the save action so the Run button can
   * send the same object without writing it — one builder means a field
   * added to the form reaches both paths. `isDefault` stays out: it says
   * which template this is, not how the run goes, and a per-run override
   * may not carry it. */
  function buildSettings(): RunTemplateSettings {
    return {
      name: name.trim(),
      description: description.trim() || undefined,
      phases,
      // Send the trimmed string (possibly empty), NOT `undefined`,
      // so clearing the prompt on an edit actually persists. `undefined`
      // would be dropped by the Mongoose update and the old prompt would
      // stick (same trap as `pickedCandidateIds`). The run-trigger guard
      // already treats an empty string as "no prompt".
      aiInstructions: aiInstructions.trim(),
      // Persist the picked candidates so each is created as a
      // linked test at run time. ALWAYS send an array (empty when nothing
      // is ticked): on an edit that deselects everything, sending
      // `undefined` would be ignored by the update (Mongoose drops
      // undefined paths) and the old picks would silently persist. An
      // explicit `[]` clears them. Downstream treats `[]` as "no picks".
      //
      // EXCEPT when opened from a selection on the Proposed tab,
      // where the key is omitted entirely. Both of the above branches are
      // wrong there: this dialog's picker is empty on that path, so
      // sending `[]` would silently clear whatever the template had
      // saved, and seeding it would write this afternoon's picks onto a
      // template scheduled runs share. Omitting leaves the saved picks
      // untouched, which is the only outcome that does neither. The run's
      // own picks travel on the trigger instead.
      ...(pickedFromCandidates ? {} : { pickedCandidateIds: [...selectedCandidateIds] }),
      captureTrace,
      captureVideo,
      // Never null here: this dialog always starts from a number.
      maxTestCases: maxTestCases.value ?? 1,
      playwrightTimeout: playwrightTimeout * 1000,
      // Always shown here. Above the per-test limit, Save and Run are off.
      // Left out when it is to be cleared (a per-test limit under its
      // minimum): a run refuses an empty number, and the save adds the
      // clear itself (`handleSave`).
      ...(browserStepToSave !== null ? { browserStepTimeout: browserStepToSave } : {}),
      // Both timeouts surface in seconds in the UI
      // and are converted to ms here for the schema. The round-then-
      // clamp normalizes out-of-range typed values that may not have
      // been blurred before Save was clicked (CheckWaitRow's onChange
      // accepts any non-negative integer to keep the
      // "clear-then-type-larger" flow usable; final guard belongs here).
      assertionTimeout: Math.min(Math.max(Math.round(assertionTimeout) || 5, 1), 60) * 1000,
      // s→ms, clamped to [0, 30] seconds (0 = no pause).
      interTestDelayMs: Math.min(Math.max(Math.round(interTestDelaySec) || 0, 0), 30) * 1000,
      // Per-action slow-motion (ms), already in ms.
      slowMotionMs: Math.max(Math.round(slowMotionMs) || 0, 0),
      logLevel,
      testDataMode,
      // Always a list, empty when no Set is picked, for the reason
      // `pickedCandidateIds` above gives: removing the last Set on an edit
      // must clear the saved list, and `undefined` would leave it. Unlike
      // the picks, it is sent on the Proposed-tab path too, because the
      // field is shown and seeded from the template there.
      testDataSetIds: [...testDataSetIds],
      addInputVariations,
      planPrerequisiteTests,
      replaceWeakChecks,
      stabilityExpectation,
      reportConsoleErrors,
      reportNetworkErrors,
    }
  }

  // Wrapped in useAsyncAction so the Save button auto-disables
  // while the create/update POST is in-flight. The previous gate was
  // only `!name.trim()`, which let an operator double-click and fire
  // two POSTs (the second one usually rejected by a server-side
  // uniqueness constraint but the toast noise was ugly).
  /** Tell the operator a save failed. Shared by the Save button's error
   * handler and Save and run, which needs the same message on the same
   * failure — two wordings for one failure is how they drift. */
  const reportSaveFailure = (err: unknown) =>
    toast({
      title: 'Failed to save template',
      description: toUserMessage(
        err,
        "Couldn't save the template. Try again — if the problem continues, check your connection.",
      ),
      rawDetails: extractRawDetails(err) ?? undefined,
      variant: 'error',
    })

  /** Write the form. Throws on failure so both callers can react —
   * `useAsyncAction` turns the throw into its error state, and Save and
   * run turns it into "do not start". */
  async function persistTemplate(): Promise<void> {
    if (!name.trim()) return
    // Generation templates may be saved WITHOUT a prompt (drafts).
    // The non-empty-prompt requirement is enforced at run-trigger time, not
    // save — so there's NO aiInstructions block here. The empty state is
    // surfaced non-blockingly (the note below + a "Needs prompt" badge in
    // the runner list).

    // Generation templates are now first-class RunTemplate documents
    // stored via the `/run-templates` endpoint, not embedded in Application.
    // Build the patch payload — kind and variantId are fixed at creation and
    // never sent on update.
    const payload: UpdateRunTemplateInput = {
      ...buildSettings(),
      // Clears a saved limit no value could replace (see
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
        kind: 'generation',
        variantId,
        applicationId: appId,
      })
    }
  }

  const saveAction = useAsyncAction({
    run: persistTemplate,
    onSuccess: () => onSaved(),
    // Surface failures rather than swallowing them — a silent catch here
    // is what made the discriminator-strip bug read as "Save does nothing"
    // to the operator. Mirrors the error handling on the replay/resume
    // dialogs.
    onError: reportSaveFailure,
  })

  // Only meaningful when opened by Create Tests; the stand-in keeps
  // the hook call unconditional.
  const launcher = useRunTemplateLaunch({
    buildSettings,
    // NOT `saveAction.trigger` — that swallows the failure into its own
    // error state and resolves either way, so a run that saves first would
    // start against the old values after a save that did not land.
    save: async () => {
      try {
        await persistTemplate()
        onSaved()
        return true
      } catch (err) {
        reportSaveFailure(err)
        return false
      }
    },
    launch: launch ?? (() => {}),
    normalize: settings => trimToCeiling(settings, maxTestCases.ceiling),
    savedOnly: isDefault,
  })

  // A generation run needs something to work from — a prompt or picks —
  // and the server rejects one that has neither. Gating the launch buttons
  // says so before the run starts rather than after it fails.
  //
  // Picks made on the Proposed tab count, even though this
  // dialog's own picker is empty on that path. They reach the run on the
  // trigger rather than through these settings, so reading only the
  // picker would disable both launch buttons for a run that has six
  // suggestions waiting and no prompt, which is the ordinary case there.
  // The prompt label and the nothing-to-run warning read the same two
  // values, so the dialog never says nothing will run while Run starts one.
  const hasPicks = selectedCandidateIds.size > 0 || (pickedFromCandidates?.count ?? 0) > 0
  const hasSomethingToRun = !!aiInstructions.trim() || hasPicks

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title ?? (template ? 'Edit Test Authoring Template' : 'New Test Authoring Template')}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="space-y-2">
            <Label>Name</Label>
            <Input value={name} onChange={e => setName(e.target.value)} placeholder="Default" />
          </div>
          <div className="space-y-2">
            <Label>Description (optional)</Label>
            <Input value={description} onChange={e => setDescription(e.target.value)} placeholder="Brief description" />
          </div>

            <div className="space-y-2">
              <Label>Phases</Label>
              <div className="flex gap-1">
                {(['plan', 'generate', 'execute', 'heal'] as const).map(p => {
                  // Plan is a prerequisite for every other phase, so the
                  // pill is rendered as always-on and non-interactive.
                  // Other phases stay toggle-able.
                  //
                  // Note: aria-disabled (not the HTML `disabled` attr) is
                  // intentional — `disabled` suppresses pointer + focus
                  // events on native buttons, which would also suppress
                  // the title-tooltip on hover. aria-disabled keeps the
                  // element interactive enough to surface the tooltip
                  // and keyboard-focus while we no-op the click.
                  const isPlan = p === 'plan'
                  const active = phases.includes(p)
                  return (
                    <button
                      key={p}
                      type="button"
                      aria-disabled={isPlan}
                      aria-pressed={active}
                      title={isPlan ? 'Plan is required — every other phase depends on it' : undefined}
                      onClick={isPlan ? undefined : () => setPhases(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])}
                      className={`px-3 py-1.5 rounded text-sm font-medium transition-colors ${active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'} ${isPlan ? 'cursor-default opacity-90' : ''}`}
                    >
                      {p.charAt(0).toUpperCase() + p.slice(1)}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Label htmlFor="aiHints">
                  Agent Prompt{hasPicks ? ' (optional)' : ''}
                </Label>
                {/* One-click clear so the operator doesn't have to
                    select-all + delete to wipe a prompt carried over from a
                    saved template. Shown only when there's something to clear. */}
                {aiInstructions.trim().length > 0 && (
                  <button
                    type="button"
                    // Prevent the button from taking focus on click so a
                    // keyboard user stays in the textarea and can keep typing
                    // after clearing (matches SearchInput's clear affordance).
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => setAiInstructions('')}
                    className="ml-auto text-xs font-medium text-primary hover:underline"
                  >
                    Clear
                  </button>
                )}
              </div>
              {/* No aria-required: saving is allowed with an empty
                  prompt (draft), so marking it required would mislead AT.
                  Default to 2 lines (resizable) so the box doesn't
                  dominate the dialog and the hints below stay in view. The
                  placeholder says what is true on this screen:
                    - Opened with tests already selected on the Proposed tab:
                      the prompt is only for more tests. Checked first,
                      because the list is still fetched on that path and is
                      hidden, so neither its loading state nor a failed
                      fetch (which ends as an empty list) says anything
                      useful here.
                    - Still loading: a neutral hint, so an app that HAS
                      candidates doesn't flash the no-candidate example
                      before the fetch resolves (Copilot review).
                    - Candidates listed: describe tests or select some. Not
                      "optional": a run needs one or the other, and the list
                      can sit below the examples, out of view.
                    - No candidates: there's nothing to select, so it leads
                      with a concrete example. */}
              <Textarea id="aiHints" value={aiInstructions} onChange={e => setAiInstructions(e.target.value)}
                rows={2}
                placeholder={
                  pickedFromCandidates
                    ? 'Optional: describe more tests to write along with the ones you selected.'
                    : !candidatesLoaded
                      ? 'Describe the tests you want…'
                      : candidates.length > 0
                        ? 'Describe the tests you want, or select proposed tests below.'
                        : 'Describe the tests you want. e.g. “Create happy-path tests for sign-in and search, plus a negative test for a wrong password.”'}
              />
              {/* Worked-example block teaching what a good prompt
                  looks like (where to start / what to do / what should pass).
                  Shown only while the box is EMPTY (gone once the user types),
                  in both the candidate and no-candidate cases; gated on
                  `candidatesLoaded` so it doesn't appear before we know which
                  branch renders below. "Use this" sets the sentence. */}
              {candidatesLoaded && !aiInstructions.trim() && (
                <PromptExamples onUse={insertPromptText} />
              )}
              {/* When candidates are picked, the prompt is
                  optional. The picks SEED the plan: the planner plans and
                  verifies each one in a live browser (not an instant copy).
                  Say so plainly so the box doesn't read as a mandatory empty
                  stare, and so the operator knows a pick run plans like any
                  other. */}
              {selectedCandidateIds.size > 0 && (
                <p className="text-xs text-muted-foreground">
                  Your {selectedCandidateIds.size} selected {selectedCandidateIds.size === 1 ? 'test' : 'tests'} will
                  seed the plan — the planner plans and checks each one in a live browser. This prompt is optional — add
                  it only to ask for extra tests beyond your picks.
                </p>
              )}
              {/* Non-blocking. A generation template can be
                  saved as a draft. A run needs EITHER a prompt OR at least one
                  ticked test — so only warn when both are empty. Picks
                  made on the Proposed tab count too, as they do for Run. */}
              {!hasSomethingToRun && (
                <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                  <span aria-hidden="true">⚠</span>
                  <span>
                    Nothing to run yet — you can save this as a draft, but a run won’t
                    start until you select at least one test below or describe the tests
                    you want in the box above.
                  </span>
                </p>
              )}

              {/* Candidate tests inherited from this app — tick the ones you
                  want made into tests. Candidates are
                  priority-ordered; each ticked test is SAVED on the
                  template and created as its own test, linked back to the
                  candidate. The Agent Prompt box above is only for extra tests
                  beyond the ticked ones. */}
              {/* Hidden when the dialog was opened from a selection
                  on the Proposed tab. The picks for that run were already
                  made there and ride the trigger, and this panel's changes
                  are deliberately not saved, so leaving it interactive
                  would let an operator re-tick rows and watch it change
                  nothing. */}
              {pickedFromCandidates ? (
                <p className="text-xs text-muted-foreground">
                  Writing the {pickedFromCandidates.count === 1 ? 'proposed test' : `${pickedFromCandidates.count} proposed tests`} you
                  selected. Close this and change your selection to pick different ones.
                </p>
              ) : !candidatesLoaded ? null : candidates.length > 0 ? (
                <CandidatePickerPanel
                  candidates={candidates}
                  selectedIds={selectedCandidateIds}
                  onChange={setSelectedCandidateIds}
                  scriptedTierById={scriptedTierById}
                  coverageByCandidate={coverageByCandidate}
                />
              ) : (
                /* No candidate tests — tap-to-build chips + areas.
                   The worked example is suppressed (`hideExample`) because the
                   PromptExamples block above already shows examples. */
                <PromptHints
                  domain={appDomain}
                  hideExample
                  // Chip taps append (the shared helper handles the space so
                  // fragments don't run together); "Use this" replaces with
                  // the full worked example.
                  onInsert={insertPromptText}
                  onUseExample={text => setAiInstructions(text)}
                />
              )}
            </div>

            {/* Feature Status — biases how aggressively
                OttoTester's healer repairs failing tests. Sits
                directly under the Agent Prompt box. */}
            <div className="space-y-2">
              <Label>Feature Status</Label>
              <div role="radiogroup" aria-label="Feature Status" className="space-y-1.5">
                {FEATURE_STATUS_OPTIONS.map(opt => {
                  const selected = stabilityExpectation === opt.value
                  return (
                    <div key={opt.value} className="flex items-center gap-1.5">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setStabilityExpectation(opt.value)}
                        className="flex items-center gap-2 text-sm rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${selected ? 'border-primary' : 'border-muted-foreground'}`}>
                          {selected && <span className="w-2 h-2 rounded-full bg-primary" />}
                        </span>
                        <span>{opt.label}</span>
                      </button>
                      <Tooltip content={opt.tip} triggerLabel={`What "${opt.label}" means`}>
                        <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                      </Tooltip>
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <MaxTestCasesRow
                value={maxTestCases.value}
                onChange={maxTestCases.setValue}
                ceiling={maxTestCases.ceiling}
              />
              {/* Right column, so its tooltip opens leftward, inward away
                  from the dialog's right edge. */}
              <TestTimeLimitRow value={playwrightTimeout} onChange={setPlaywrightTimeout} align="end" />
              <CheckWaitRow value={assertionTimeout} onChange={setAssertionTimeout} />
              {/* Beside the check wait, in the cell that was empty. It can't
                  be more than the time limit per test; while it is, the row
                  says so and Save and Run are off. */}
              <BrowserStepLimitRow
                value={browserStepSec}
                perTestSeconds={playwrightTimeout}
                onChange={setBrowserStepSec}
              />
            </div>
            {/* "Automatically plan prerequisite tests". Sits under the row
                with Max test cases because it's about which tests a run
                plans. Selected by default. The ⓘ is outside the <label>,
                so clicking it opens the tooltip without toggling the box. */}
            <div className="flex items-center gap-1.5">
              <label className="flex items-center gap-2">
                <Checkbox checked={planPrerequisiteTests} onCheckedChange={v => setPlanPrerequisiteTests(v === true)} />
                <span className="text-sm leading-snug">Automatically plan prerequisite tests</span>
              </label>
              <Tooltip
                content={'Some tests need another test to run first, like "Create an employee" before "Terminate an employee". OttoTester plans those tests and runs them first. Clear this to have each test set up its own data.'}
                triggerLabel="What are prerequisite tests?"
                // Sits on the dialog's left side, so the popover opens
                // rightward, away from the edge.
                align="start"
              >
                <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              </Tooltip>
            </div>
            {/* "Automatically replace weak checks", under the prerequisite
                setting because both are about what a run plans. Cleared by
                default: the tester's own checks are kept as written. */}
            <div className="flex items-center gap-1.5">
              <label className="flex items-center gap-2">
                <Checkbox checked={replaceWeakChecks} onCheckedChange={v => setReplaceWeakChecks(v === true)} />
                <span className="text-sm leading-snug">Automatically replace weak checks</span>
              </label>
              <Tooltip
                content={REPLACE_WEAK_CHECKS_TIP}
                triggerLabel="What are weak checks?"
                align="start"
              >
                <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              </Tooltip>
            </div>
            {/* Pacing pair in its OWN 2-col grid so it's always a
                clean side-by-side row regardless of the timeout grid's cell
                count (this dialog has an extra maxTestCases cell, which would
                otherwise stagger the pair across rows). Tooltips open inward:
                tests (left) → start, steps (right) → end. */}
            <div className="grid grid-cols-2 gap-4">
              <BetweenTestsPauseRow value={interTestDelaySec} onChange={setInterTestDelaySec} align="start" />
              <BetweenStepsPauseRow value={slowMotionMs} onChange={setSlowMotionMs} align="end" />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1">
                <Label className="text-xs">Trace capture</Label>
                <Select aria-label="Trace capture" options={[{ value: 'off', label: 'Off' }, { value: 'on-failure', label: 'On failure (default)' }, { value: 'always', label: 'Always' }]}
                  value={captureTrace} onChange={v => setCaptureTrace(v as any)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="authoring-capture-video" className="text-xs">Video capture</Label>
                <Select id="authoring-capture-video" options={[{ value: 'off', label: 'Off' }, { value: 'on-failure', label: 'On failure (default)' }, { value: 'always', label: 'Always' }]}
                  value={captureVideo} onChange={v => setCaptureVideo(v as any)} />
              </div>
            </div>

          <div className="grid grid-cols-2 gap-4">
            <TestDataRow value={testDataMode} onChange={setTestDataMode} align="start" />
            <div className="space-y-1">
              <Label className="text-xs">Activity log verbosity</Label>
              <Select aria-label="Activity log verbosity" options={[{ value: 'info', label: 'Info (default)' }, { value: 'debug', label: 'Debug' }, { value: 'trace', label: 'Trace' }]}
                value={logLevel} onChange={v => setLogLevel(v as LogLevel)} />
            </div>
          </div>

          {/* Under Test data, beside the settings it works with. */}
          <TestDataSetsField variantId={variantId} value={testDataSetIds} onChange={setTestDataSetIds} />

          {/* "Add input variations". Sits under the Test data control
              because it fills the rows All rows runs. Off by default. */}
          <label className="flex items-start gap-2">
            <Checkbox checked={addInputVariations} onCheckedChange={v => setAddInputVariations(v === true)} />
            <span className="text-sm leading-snug">
              Add input variations
              <span className="block text-xs text-muted-foreground">
                For each field, add test-data rows covering the different kinds of values it accepts — dropdown options, smallest/largest numbers, and formats. Run with &lsquo;All rows&rsquo; to try them all.
              </span>
            </span>
          </label>

          {/* Issue reporting section — twin
              toggles that gate the run-health UI surfaces (row pill,
              Issues tab, run tile, dashboard trend) per-source.
              Both default ON; the same fields exist on the replay
              template editor so authors don't have to remember which
              template type owns the signal. */}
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

          <label className="flex items-center gap-2">
            <Checkbox checked={isDefault} onCheckedChange={setIsDefault} />
            <span className="text-sm">Set as default template</span>
          </label>
        </DialogBody>
        {launch ? (
          <RunTemplateLaunchFooter
            busy={saveAction.isRunning || launcher.busy}
            canRun={!!name.trim() && hasSomethingToRun && !browserStepError}
            onCancel={onClose}
            onRun={(save) => { void launcher.run(save) }}
            offerSave={launcher.changed}
          />
        ) : (
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saveAction.isRunning}>Cancel</Button>
          <Button
            onClick={saveAction.trigger}
            // Save is gated on a non-empty name and the in-flight
            // POST. The prompt is NOT required to save —
            // generation templates can be saved as drafts; the prompt is
            // enforced at run-trigger time. The label softens to
            // "Save draft" ONLY when the template has nothing to run —
            // neither a prompt NOR any picks, Proposed-tab picks
            // included. It reads `hasSomethingToRun`, as Run does, so the
            // dialog never offers "Save draft" beside a Run that starts one.
            // Off too while the browser action limit is above the time
            // limit per test: the row says why, and the server would
            // refuse the save anyway.
            disabled={!name.trim() || saveAction.isRunning || !!browserStepError}
          >
            {saveAction.isRunning
              ? 'Saving…'
              : !hasSomethingToRun
                ? 'Save draft'
                : 'Save'}
          </Button>
        </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Picker groups, by who made the Set. People's Sets come first: picking
 * one is the reason the field exists. "Made by you" holds only the signed-in
 * tester's own; a teammate's Set in a shared workspace goes under "Made by
 * teammates". A group with no Sets shows no heading. */
const SET_GROUPS = [
  { key: 'mine', label: 'Made by you' },
  { key: 'teammates', label: 'Made by teammates' },
  { key: 'ottotester', label: 'Made by OttoTester' },
] as const

/** Which picker group a Set belongs to. */
function setGroup(set: TestDataSetSummary, signedInUserId: string | null): (typeof SET_GROUPS)[number]['key'] {
  if (set.createdBy === 'system') return 'ottotester'
  return signedInUserId && set.createdBy === signedInUserId ? 'mine' : 'teammates'
}

/** "1 row", "41 columns". */
function countOf(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`
}

/** A Set's size as the tester sees it: rows, then the columns they can
 * edit. System columns are left out, the way the catalog and the editor
 * count them. */
function setSize(set: TestDataSetSummary): string {
  return `${countOf(set.rowCount, 'row')} · ${countOf(set.columns.filter(c => !c.system).length, 'column')}`
}

/**
 * "Test Data Sets to use (optional)" on the Create Tests template.
 *
 * The picked Sets sit above the picker, each with its size and a × that
 * stops using it. The picker offers the variant's other Sets, grouped by
 * who made them, so a picked Set is never offered twice.
 *
 * A picked id the list no longer returns was deleted after it was picked.
 * It shows as Deleted, with a × to remove it, and stays saved until the
 * tester does: dropping it quietly would change the template behind their
 * back. Runs skip it and say so in their log. Its name is gone with it,
 * since the template keeps ids only.
 *
 * A failed fetch is kept apart from an empty list. Read as empty, it would
 * show every picked Set as Deleted.
 *
 * Kept in this file rather than its own: the dialog is its only caller,
 * and the dialog owns the picked ids because `buildSettings` sends them.
 */
function TestDataSetsField({ variantId, value, onChange }: {
  variantId: string
  value: string[]
  onChange: (next: string[]) => void
}) {
  const id = useId()
  // null until the list arrives.
  const [sets, setSets] = useState<TestDataSetSummary[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  useEffect(() => {
    let cancelled = false
    setSets(null)
    setLoadFailed(false)
    testDataSetsAPI.list({ variantId }).then(
      (res) => { if (!cancelled) setSets(res.sets) },
      () => { if (!cancelled) setLoadFailed(true) },
    )
    return () => { cancelled = true }
  }, [variantId])

  const signedInUserId = useSignedInUserId()
  const byId = useMemo(() => new Map((sets ?? []).map(s => [s._id, s])), [sets])
  const options = useMemo<SearchableSelectOption[]>(
    () =>
      (sets ?? [])
        .filter(s => !value.includes(s._id))
        .map(s => ({
          value: s._id,
          label: s.name,
          group: setGroup(s, signedInUserId),
          trailing: (
            <span className="text-[11px] text-muted-foreground">
              {setSize(s)} · used by {countOf(s.usedByCount, 'test')}
            </span>
          ),
        })),
    [sets, value, signedInUserId],
  )

  const placeholder =
    sets === null
      ? loadFailed ? 'Sets could not be loaded' : 'Loading Sets…'
      : sets.length === 0
        ? 'This variant has no Test Data Sets yet'
        : options.length === 0
          ? 'Every Set is already added'
          : 'Add a Set…'

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs">Test Data Sets to use (optional)</Label>
      {/* Only once the list is in: before then a picked Set can't be told
          apart from a deleted one. */}
      {sets !== null && value.length > 0 && (
        <ul className="space-y-1.5" aria-label="Test Data Sets this template uses">
          {value.map(setId => {
            const set = byId.get(setId)
            return (
              <li
                key={setId}
                className="flex min-w-0 items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm"
              >
                <TableIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                {set ? (
                  <>
                    <span className="truncate font-semibold">{set.name}</span>
                    <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground">{setSize(set)}</span>
                  </>
                ) : (
                  <>
                    <span className="truncate text-muted-foreground">Name not available</span>
                    <Badge variant="statusOff" className="ml-auto shrink-0">Deleted</Badge>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => onChange(value.filter(x => x !== setId))}
                  aria-label={set ? `Stop using ${set.name}` : 'Remove the deleted Set from this template'}
                  title={set ? 'Stop using this Set' : 'Remove from this template'}
                  className="shrink-0 px-0.5 text-base leading-none text-muted-foreground hover:text-foreground"
                >
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <SearchableSelect
        id={id}
        // Always empty: picking adds the Set to the list above, and the
        // trigger goes back to inviting another.
        value=""
        onChange={next => { if (next && !value.includes(next)) onChange([...value, next]) }}
        options={options}
        groups={SET_GROUPS}
        placeholder={placeholder}
        searchPlaceholder="Search Sets…"
        // Set names are not machine output.
        optionClassName="font-sans"
        disabled={options.length === 0}
      />
      {loadFailed && (
        <p className="text-xs text-destructive" role="alert">
          We couldn't load this variant's Test Data Sets. Close this and open it again to try again.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        OttoTester fills fields with these values while it explores, and each new test keeps reading its Set when
        it runs. Leave this empty to have OttoTester make a Set for each test, as it does today. To say which test
        uses which Set, name them in the Agent Prompt. Keep a Set's rows on the same path through the form:
        OttoTester explores with the first row.
      </p>
    </div>
  )
}
