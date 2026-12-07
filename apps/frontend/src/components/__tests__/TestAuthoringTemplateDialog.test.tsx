/**
 * TestAuthoringTemplateDialog — covers:
 *   - Plan phase is mandatory
 *   - Heal on by default, the Feature Status radio, and the
 *     removal of the client-side AI-Hints primer (the Agent Prompt
 *     textarea now starts empty; the Test Type selector is gone).
 *   - The Categories section, Headed Mode toggle, and
 *     Capture Screenshots toggle were removed from the dialog; the
 *     Agent Prompt is the sole user-authored steering channel.
 */
import { cleanup, fireEvent, render as rtlRender, screen, waitFor, within, type RenderOptions } from '@testing-library/react'
import type { TestDataSetSummary } from '@/lib/api'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach } from 'vitest'

const runLimitsMock = vi.hoisted(() => vi.fn())

import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from '@ottotester/shared-types'
import { chooseOptionAsUser, selectedValue, optionLabels } from '@/__tests__/chooseOption'
// `listCandidates` is called by the dialog's useEffect to fetch
// the app's candidate tests for the inheritance callout (it replaces
// the earlier ref-doc-filename callout that
// previously used `getById`). Default mock returns an empty list
// so the empty-state callout renders; individual tests can
// override via mockResolvedValueOnce.
vi.mock('@/lib/api', () => ({
  applicationsAPI: {
    update: vi.fn().mockResolvedValue({}),
    listCandidates: vi.fn().mockResolvedValue([]),
    // The dialog fetches per-candidate scripted status to badge/
    // disable candidates that already have a test. Default to "none scripted"
    // so every candidate stays pickable unless a test overrides.
    scriptedStatus: vi.fn().mockResolvedValue({ variantId: 'test-variant-1', byCandidate: {}, linksByCandidate: {}, summary: { total: 0, proposed: 0, planned: 0, scripted: 0, ready: 0 } }),
    // The dialog fetches the app (for the domain label) + variant (for
    // discovered pages) to flavor the no-candidates prompt hints. Default to
    // empty so hints render generic.
    getById: vi.fn().mockResolvedValue(null),
  },
  variantsAPI: {
    getById: vi.fn().mockResolvedValue(null),
  },
  replayTemplatesAPI: {},
  // The dialog's write path was rewired from
  // applicationsAPI.update(appId, {templates}) to runTemplatesAPI.create/update.
  // The mock must export this surface so the dialog's import resolves.
  runTemplatesAPI: {
    create: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
  testSuitesAPI: {},
  runLimitsAPI: { get: (...a: unknown[]) => runLimitsMock(...a) },
  // The "Test Data Sets to use" field lists the variant's Sets. Empty by
  // default; the field's own tests set a list.
  testDataSetsAPI: { list: vi.fn().mockResolvedValue({ sets: [] }) },
}))

// The dialog calls useToast() to surface save failures (the save-error
// fix). Mock it to a stable spy so the bare render() helpers don't need a
// ToastProvider and the error-path test can assert the toast fired.
const mockToast = vi.fn()
// The signed-in tester is user-1, so their Sets are "Made by you".
vi.mock('@/hooks/useIdentity', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useSignedInUserId: () => 'user-1',
}))

vi.mock('@/hooks/useToast', () => ({
  useToast: () => mockToast,
}))

const { TestAuthoringTemplateDialog } = await import('../TestAuthoringTemplateDialog.js')
const { applicationsAPI, runTemplatesAPI, testDataSetsAPI } = await import('@/lib/api')
const { invalidateRunLimits } = await import('@/hooks/useRunLimits')

beforeEach(() => {
  invalidateRunLimits()
  runLimitsMock.mockReset().mockResolvedValue({ maxTestCasesPerRun: 5 })
})
// The dialog's Save handler is now wrapped in `useAsyncAction`,
// which composes `useConfirm` — the ConfirmProvider must be mounted in
// the test tree even though Save itself does NOT show a confirm dialog
// (no `confirm` config on the action).
const { ConfirmProvider } = await import('@/hooks/useConfirm')

/** Drop-in for testing-library's `render` that mounts a fresh
 * ConfirmProvider around the supplied UI. Every existing render() call
 * in this file flows through here so they pick up the provider without
 * a per-call wrapper diff. */
function render(ui: React.ReactElement, options?: RenderOptions) {
  return rtlRender(<ConfirmProvider>{ui}</ConfirmProvider>, options)
}

function pill(name: 'Plan' | 'Generate' | 'Execute' | 'Heal') {
  // The Phases group is the only pill row on a fresh (discover-mode)
  // template; resolve by row identity (aria-pressed present) anyway so
  // the helper stays correct if a resume-mode row is ever in scope.
  return screen.getAllByRole('button', { name }).find(el => el.getAttribute('aria-pressed') !== null)!
}

function planPill() {
  return screen.getByRole('button', { name: 'Plan' })
}

function freshDialog() {
  render(
    <TestAuthoringTemplateDialog
      template={null}
      allTemplates={[]}
      appId="app-1"
      variantId="test-variant-1"
      onClose={() => {}}
      onSaved={() => {}}
    />,
  )
}

/** Minimal RunTemplate-shaped object for tests that open an existing
 * template. Spread + override the fields a given test cares about. */
function existingTemplate(overrides: Record<string, unknown> = {}) {
  return {
    id: 't-1',
    name: 'existing',
    phases: ['plan', 'generate', 'execute', 'heal'],
    maxTestCases: 3,
    playwrightTimeout: 10000,
    aiInstructions: '',
    logLevel: 'info',
    testDataMode: 'off',
    isDefault: false,
    captureTrace: 'on-failure',
    ...overrides,
  }
}

describe('TestAuthoringTemplateDialog — Plan phase is mandatory', () => {
  it('Plan is pre-selected on a fresh template', () => {
    freshDialog()
    const plan = planPill()
    expect(plan).toHaveAttribute('aria-pressed', 'true')
    expect(plan).toHaveAttribute('aria-disabled', 'true')
  })

  it('clicking the Plan pill does NOT toggle it off', async () => {
    const user = userEvent.setup()
    freshDialog()
    const plan = planPill()
    expect(plan).toHaveAttribute('aria-pressed', 'true')
    await user.click(plan)
    await user.click(plan)  // double-click: should still be on
    expect(plan).toHaveAttribute('aria-pressed', 'true')
  })

  it('other phases (Generate / Execute) remain togglable', async () => {
    const user = userEvent.setup()
    freshDialog()
    const generate = pill('Generate')
    expect(generate).toHaveAttribute('aria-pressed', 'true')
    await user.click(generate)
    expect(generate).toHaveAttribute('aria-pressed', 'false')
    await user.click(generate)
    expect(generate).toHaveAttribute('aria-pressed', 'true')
  })

  it('Categories section is no longer rendered', () => {
    freshDialog()
    // The Categories section + Headed mode + Capture screenshots
    // toggles were removed. No checkboxes for
    // category names or for the retired booleans should appear.
    expect(screen.queryByRole('checkbox', { name: /create.*edit.*delete/i })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: /^search$/i })).toBeNull()
    expect(screen.queryByText(/headed mode/i)).toBeNull()
    expect(screen.queryByText(/capture screenshots/i)).toBeNull()
  })

  // Resolve a number input by walking up from its visible label text
  // to the containing div and querying the input from there. The
  // dialog renders Labels above their inputs without explicit `htmlFor`
  // wiring (and the Tooltip icon between label and input makes label
  // queries by accessibility name awkward), so traversal is the most
  // robust way to pin "the spinbutton next to label X". This is also
  // resilient to a third spinbutton — Assertion timeout — being present
  // in both the discover-mode and resume-mode grids.
  function inputByLabel(labelText: string): HTMLInputElement {
    // The shared time-limit rows tie their label to the field.
    const tied = screen.queryAllByLabelText(labelText).find(el => el instanceof HTMLInputElement)
    if (tied) return tied as HTMLInputElement
    const label = screen.getByText(labelText)
    const container = label.closest('div')
    const input = container?.querySelector('input[type="number"]')
    if (!input) throw new Error(`No number input found near label "${labelText}"`)
    return input as HTMLInputElement
  }

  it('defaults: max test cases is 1 and the time limit per test matches the shared default', () => {
    freshDialog()
    // maxTestCases dropped from 3→1 so the first-run loop is the
    // smallest one that exercises the basics. The page timeout moved to the
    // shared constant — it had been 10s, which could not complete
    // a federated sign-in.
    expect(inputByLabel('Max test cases')).toHaveValue(1)
    expect(inputByLabel('Time limit per test (sec)')).toHaveValue(DEFAULT_PLAYWRIGHT_TIMEOUT_MS / 1000)
  })

  it('editing an existing template preserves its persisted maxTestCases (does NOT reset to the default)', () => {
    // Defense for the acceptance criterion "Editing an existing
    // template does NOT reset its values to the new defaults." If a
    // template was saved with maxTestCases=4, opening it surfaces 4,
    // not the new fresh-form default of 1.
    const tpl = existingTemplate({ name: 'persisted', maxTestCases: 4 })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(inputByLabel('Max test cases')).toHaveValue(4)
  })

  it('a "Clear" button wipes the Agent Prompt in one click (only shown when non-empty)', async () => {
    const user = userEvent.setup()
    const tpl = existingTemplate({ name: 'has prompt', aiInstructions: 'Old carried-over prompt' })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    const prompt = await screen.findByLabelText(/^Agent Prompt/)
    expect(prompt).toHaveValue('Old carried-over prompt')
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(prompt).toHaveValue('')
    // The Clear button hides once there's nothing to clear.
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  })

  it('clearing the Agent Prompt on an edit sends an empty string (so the clear persists, not undefined)', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    const tpl = existingTemplate({ name: 'has prompt', aiInstructions: 'Test the checkout flow' })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    const prompt = await screen.findByLabelText(/^Agent Prompt/)
    expect(prompt).toHaveValue('Test the checkout flow')
    await user.clear(prompt)
    await user.click(screen.getByRole('button', { name: /save/i }))
    // Empty string, NOT undefined — undefined would be dropped by the Mongoose
    // update and the old prompt would persist.
    expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ aiInstructions: '' }),
    )
  })

  it('normalizes a legacy template whose phases array is missing "plan"', () => {
    const legacyTemplate = existingTemplate({ name: 'legacy', phases: ['generate', 'execute'], maxTestCases: 10, playwrightTimeout: 5000 })
    render(
      <TestAuthoringTemplateDialog
        template={legacyTemplate as any}
        allTemplates={[legacyTemplate as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(planPill()).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('TestAuthoringTemplateDialog — heal on by default', () => {
  it('Heal phase is pre-selected on a fresh template', () => {
    freshDialog()
    expect(pill('Heal')).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('TestAuthoringTemplateDialog — Feature Status', () => {
  function existingRadio() {
    return screen.getByRole('radio', { name: /Existing feature/i })
  }
  function volatileRadio() {
    return screen.getByRole('radio', { name: /New or recently changed feature/i })
  }

  it('defaults to "Existing feature" (established) on a fresh template', () => {
    freshDialog()
    expect(existingRadio()).toBeChecked()
    expect(volatileRadio()).not.toBeChecked()
  })

  it('selecting "New or recently changed feature" switches the choice', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.click(volatileRadio())
    expect(volatileRadio()).toBeChecked()
    expect(existingRadio()).not.toBeChecked()
  })

  it("arrow keys on a choice's ⓘ button stay on the button and don't change the answer", async () => {
    const user = userEvent.setup()
    freshDialog()
    const tip = screen.getByRole('button', { name: /What "Existing feature/ })
    tip.focus()
    await user.keyboard('{ArrowDown}')
    expect(tip).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(tip).toHaveFocus()
    expect(existingRadio()).toBeChecked()
    expect(volatileRadio()).not.toBeChecked()
  })

  it('reflects a saved volatile template', () => {
    const tpl = existingTemplate({ name: 'vol', stabilityExpectation: 'volatile' })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(volatileRadio()).toBeChecked()
  })

  it('persists the chosen stabilityExpectation on Save', async () => {
    const user = userEvent.setup()
    ;(applicationsAPI.update as ReturnType<typeof vi.fn>).mockClear()
    render(
      <TestAuthoringTemplateDialog
        template={null}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    // Agent Prompt is required at save time —
    // the Save button is disabled until the field has content.
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    await user.click(volatileRadio())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    // Write path is runTemplatesAPI.create for new
    // templates; the dialog passes the template fields directly. We assert
    // on the field of interest with objectContaining since the full payload
    // also carries kind/variantId/name/etc. that aren't relevant to this test.
    expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ stabilityExpectation: 'volatile' }),
    )
  })
})

describe('TestAuthoringTemplateDialog — Add input variations', () => {
  const inputVariationsCheckbox = () =>
    screen.getByRole('checkbox', { name: /add input variations/i })

  it('defaults off on a fresh template', () => {
    freshDialog()
    expect(inputVariationsCheckbox()).not.toBeChecked()
  })

  it('reflects a saved template that had it on', () => {
    const tpl = existingTemplate({ name: 'iv', addInputVariations: true })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(inputVariationsCheckbox()).toBeChecked()
  })

  it('persists addInputVariations on Save when toggled on', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    render(
      <TestAuthoringTemplateDialog
        template={null}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    await user.click(inputVariationsCheckbox())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ addInputVariations: true }),
    )
  })
})

describe('TestAuthoringTemplateDialog — AI-Hints primer removed', () => {
  it('Agent Prompt textarea starts empty on a fresh template', () => {
    freshDialog()
    // Label dropped its "(optional)" suffix —
    // the prompt is required for discover-mode templates now.
    expect(screen.getByLabelText('Agent Prompt')).toHaveValue('')
  })

  it('no Test Type selector is rendered', () => {
    freshDialog()
    expect(screen.queryByLabelText('Test Type')).toBeNull()
  })

  it('preserves a user-authored Agent Prompt on an existing template', () => {
    const existingHints = 'manually-typed hints that the user wrote'
    render(
      <TestAuthoringTemplateDialog
        template={existingTemplate({ aiInstructions: existingHints }) as any}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(screen.getByLabelText('Agent Prompt')).toHaveValue(existingHints)
  })
})

/** A candidate test as `listCandidates` returns it. Shared by the picker
 * tests and the prompt-hint tests. */
function makeCandidate(over: Partial<{ _id: string; name: string; description: string }> = {}) {
  return {
    _id: over._id ?? 'c1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    name: over.name ?? 'Candidate',
    description: over.description ?? 'desc',
    tags: [] as never[],
    source: 'proposed' as const,
    active: true,
    userEdited: false,
    wasOrphaned: false,
    contentHash: 'h',
    proposerVersion: 'propose-candidates@1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

describe('TestAuthoringTemplateDialog — interactive candidate picker', () => {
  // The Slice-2 version of this callout listed reference-doc
  // filenames; Slice 3C swapped to candidate-test names because
  // candidates are what the planner actually matches against at
  // run time. The empty-state hint accordingly points the user at
  // "upload reference documents" (the upstream source) rather
  // than at Application Settings generically.

  it('separates chip-inserted text from existing prompt content', async () => {
    const user = userEvent.setup()
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([])
    freshDialog()
    const box = (await screen.findByLabelText('Agent Prompt')) as HTMLTextAreaElement
    await user.type(box, 'hello')
    await user.click(screen.getByRole('button', { name: 'Happy path' }))
    // A space is inserted so the chip text doesn't run into "hello".
    expect(box.value).toBe('hello Create happy-path test cases for ')
  })

  it('shows prompt-writing hints when the app has no candidates', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([])
    freshDialog()
    // No candidates → the examples block + the tap-to-build chips (not
    // the picker). Wait for the examples block to land.
    await screen.findByText(/here are good examples/i)
    // Tap-to-build chips still render below the examples (PromptHints).
    expect(screen.getByRole('button', { name: 'Happy path' })).toBeInTheDocument()
    // Three worked examples, each with its own "Use this".
    expect(screen.getAllByRole('button', { name: 'Use this' })).toHaveLength(3)
    // The upload-docs nudge is still there.
    expect(screen.getByText(/upload reference documents/i)).toBeInTheDocument()
  })

  it('renders inherited candidates as tickable rows', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'User logs in with MFA' }),
      makeCandidate({ _id: 'c2', name: 'Failed login locks account after 3 tries' }),
    ])
    freshDialog()
    await screen.findByRole('checkbox', { name: 'User logs in with MFA' })
    expect(screen.getByRole('checkbox', { name: 'Failed login locks account after 3 tries' })).toBeInTheDocument()
    // Panel header reflects the count; no more "inherited" read-only callout.
    expect(screen.getByText(/2 found, highest priority first/i)).toBeInTheDocument()
  })

  it('renders all candidates with no truncation (replaces the 5-name cap)', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n, i) => makeCandidate({ _id: `c${i}`, name: n })),
    )
    freshDialog()
    await screen.findByRole('checkbox', { name: 'A' })
    // Every name renders — including F and G, which the old 5-name cap dropped.
    for (const n of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) {
      expect(screen.getByRole('checkbox', { name: n })).toBeInTheDocument()
    }
  })

  it('clears stale candidates when appId changes', async () => {
    // First mount shows one inherited candidate; rerender with a
    // different appId whose fetch rejects. The callout must NOT
    // continue to show the stale candidate — it should reset to
    // the empty-state hint. Same regression-guard pattern Copilot
    // flagged on the Slice-2 version of this callout.
    const mock = applicationsAPI.listCandidates as ReturnType<typeof vi.fn>
    mock.mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'AppA candidate' })])
    const { rerender } = render(
      <TestAuthoringTemplateDialog
        template={null}
        allTemplates={[]}
        appId="app-A"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    await screen.findByRole('checkbox', { name: 'AppA candidate' })
    mock.mockRejectedValueOnce(new Error('boom'))
    // The initial render wrapped the dialog in a ConfirmProvider; the
    // rerender must keep the same wrapper (else useConfirm in the
    // remounted tree errors).
    rerender(
      <ConfirmProvider>
        <TestAuthoringTemplateDialog
          template={null}
          allTemplates={[]}
          appId="app-B"
          variantId="test-variant-1"
          onClose={() => {}}
          onSaved={() => {}}
        />
      </ConfirmProvider>,
    )
    // App B has no candidates → the empty state is the prompt hints, and the
    // stale App A candidate is gone.
    await screen.findByText(/not sure what to write/i)
    expect(screen.queryByRole('checkbox', { name: 'AppA candidate' })).not.toBeInTheDocument()
  })

  it('renders a single candidate as one tickable row', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Only one' }),
    ])
    freshDialog()
    await screen.findByRole('checkbox', { name: 'Only one' })
    expect(screen.getByText(/1 found, highest priority first/i)).toBeInTheDocument()
  })

  it('ticking candidates does NOT write the Agent Prompt and shows the "will be planned" summary', async () => {
    const user = userEvent.setup()
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Checkout', description: 'card order' }),
      makeCandidate({ _id: 'c2', name: 'Refund' }),
    ])
    freshDialog()
    await screen.findByRole('checkbox', { name: 'Checkout' })
    await user.click(screen.getByRole('checkbox', { name: 'Checkout' }))
    await user.click(screen.getByRole('checkbox', { name: 'Refund' }))

    // The picks no longer touch the prompt box (the planner would reword
    // and orphan them); they're a tracked selection instead. With picks, the
    // label gains "(optional)" so match on the prefix.
    const prompt = screen.getByLabelText(/^Agent Prompt/) as HTMLTextAreaElement
    expect(prompt.value).toBe('')
    expect(screen.queryByRole('button', { name: /write prompt/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('will-create-summary')).toHaveTextContent('2 selected tests will be planned')
    // Picks present ⇒ the prompt reads as optional, and the button
    // is "Save" (runnable), not "Save draft".
    expect(screen.getByText(/this prompt is optional/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  it('picks made here hide the nothing-to-run warning and mark the prompt optional', async () => {
    const user = userEvent.setup()
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Checkout' }),
    ])
    freshDialog()
    expect(screen.getByText(/Nothing to run yet/)).toBeInTheDocument()
    await user.click(await screen.findByRole('checkbox', { name: 'Checkout' }))
    expect(screen.queryByText(/Nothing to run yet/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Agent Prompt (optional)')).toBeInTheDocument()
  })

  it('Save sends the ticked candidates as pickedCandidateIds', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Checkout' }),
      makeCandidate({ _id: 'c2', name: 'Refund' }),
    ])
    freshDialog()
    await screen.findByRole('checkbox', { name: 'Checkout' })
    await user.type(screen.getByPlaceholderText('Default'), 'Picks template')
    await user.click(screen.getByRole('checkbox', { name: 'Checkout' }))
    // Pick-and-go: no prompt typed; the picks make it saveable + runnable.
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ pickedCandidateIds: ['c1'] }),
    )
  })

  it('with NO candidates, the placeholder leads with a concrete example (nothing to "tick below")', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([])
    freshDialog()
    const prompt = await screen.findByLabelText(/^Agent Prompt/)
    expect(prompt.getAttribute('placeholder')).toMatch(/e\.g\./i)
    expect(prompt.getAttribute('placeholder')).toMatch(/happy-path/i)
    // No "ones you tick below" wording when there's nothing to tick.
    expect(prompt.getAttribute('placeholder')).not.toMatch(/tick below/i)
  })

  it('with candidates, the placeholder asks for a description or a selection', async () => {
    // Not "optional": nothing is selected on a fresh dialog, a run needs a
    // prompt or a selection, and the list can sit below the examples, out
    // of view.
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Checkout' }),
    ])
    freshDialog()
    await screen.findByRole('checkbox', { name: 'Checkout' })
    const prompt = screen.getByLabelText(/^Agent Prompt/)
    expect(prompt).toHaveAttribute('placeholder', 'Describe the tests you want, or select proposed tests below.')
  })

  it('the Agent Prompt defaults to 2 rows (compact)', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([])
    freshDialog()
    const prompt = await screen.findByLabelText(/^Agent Prompt/)
    expect(prompt).toHaveAttribute('rows', '2')
  })

  it('the examples block shows while empty; "Use this" fills the prompt and the block then hides', async () => {
    const user = userEvent.setup()
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      makeCandidate({ _id: 'c1', name: 'Checkout' }),
    ])
    freshDialog()
    await screen.findByRole('checkbox', { name: 'Checkout' })
    expect(screen.getByText(/here are good examples/i)).toBeInTheDocument()
    // Three worked examples, each with its own "Use this".
    const useButtons = screen.getAllByRole('button', { name: 'Use this' })
    expect(useButtons).toHaveLength(3)
    await user.click(useButtons[0]) // happy path
    const prompt = screen.getByLabelText(/^Agent Prompt/) as HTMLTextAreaElement
    expect(prompt.value).toMatch(/start on the home page/i)
    // The block only shows while the box is empty — gone once it's filled.
    expect(screen.queryByText(/here are good examples/i)).not.toBeInTheDocument()
  })

  it('with NO candidates, the examples block shows above the tap-to-build chips', async () => {
    ;(applicationsAPI.listCandidates as ReturnType<typeof vi.fn>).mockResolvedValueOnce([])
    freshDialog()
    expect(await screen.findByText(/here are good examples/i)).toBeInTheDocument()
    // The PromptHints chips still render; its single worked example is
    // suppressed (hideExample) so it doesn't duplicate the block.
    expect(screen.getByRole('button', { name: 'Happy path' })).toBeInTheDocument()
    expect(screen.queryByText(/^Example:/)).not.toBeInTheDocument()
  })
})

describe('TestAuthoringTemplateDialog — Agent Prompt is a non-blocking draft', () => {
  // Re-scoped: the prompt is NO LONGER required to save — generation
  // templates can be saved as drafts; the prompt is enforced at run-trigger
  // time. Save is gated only on a non-empty name. An empty prompt softens
  // the label to "Save draft" and shows a non-blocking note.
  it('Save is disabled on a fresh template only because the NAME is empty', () => {
    freshDialog()
    // Empty prompt → label is "Save draft"; still disabled (name empty).
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled()
  })

  it('Save (draft) ENABLES once the name has content, even with an empty prompt', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    // No prompt → saveable as a draft (the run-trigger guard handles the rest).
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled()
    // ...and the non-blocking draft note is shown (no prompt AND no picks).
    expect(screen.getByText(/won.t\s+start until you select at least one test/i)).toBeInTheDocument()
  })

  it('label becomes "Save" (not "Save draft") once a prompt is present', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('treats a whitespace-only prompt as a draft (trim semantics)', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    await user.type(screen.getByLabelText('Agent Prompt'), '   \n  ')
    // Whitespace trims to empty → still "Save draft", still enabled.
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled()
  })

  it.each([
    ['empty', ''],
    ['only spaces', '   '],
  ])('warns that nothing will run when there are no picks and the prompt is %s', async (_label, prompt) => {
    const user = userEvent.setup()
    freshDialog()
    if (prompt) await user.type(screen.getByLabelText('Agent Prompt'), prompt)
    expect(screen.getByText(/Nothing to run yet/)).toBeInTheDocument()
    // Exact match: the label has no "(optional)".
    expect(screen.getByLabelText('Agent Prompt')).toBeInTheDocument()
  })

  it('does not warn once a prompt is typed, and the prompt is not marked optional', async () => {
    // A prompt alone is something to run, but the prompt is then the
    // only thing to run, so it is not optional.
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    expect(screen.queryByText(/Nothing to run yet/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Agent Prompt')).toBeInTheDocument()
    expect(screen.queryByLabelText('Agent Prompt (optional)')).not.toBeInTheDocument()
  })

  it('offers no way to make this a resume template', () => {
    // The form used to open on a two-way choice, Discover or Resume.
    // Resuming has its own button and its own settings, and this copy
    // never reached storage OR the run — the run is built from the
    // template's kind, which is always generation here.
    freshDialog()
    expect(screen.queryByRole('button', { name: /Resume Incomplete Work/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Discover & Generate Tests/i })).toBeNull()
    expect(screen.queryByText(/Resume Phases/i)).toBeNull()
  })

  it('writes nothing resume-shaped when it saves', async () => {
    // The real defect was not the control, it was the silent drop: both
    // fields were sent on every save and thrown away without an error.
    // Assert on what leaves the dialog, which is the layer that was
    // lying.
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Default'), 'Create Tests')
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.create).toHaveBeenCalled())
    const sent = (runTemplatesAPI.create as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(sent).not.toHaveProperty('resumeMode')
    expect(sent).not.toHaveProperty('resumePhases')
    expect(sent.kind).toBe('generation')
  })
})

describe('TestAuthoringTemplateDialog — Issue reporting toggles', () => {
  it('renders both toggles in the Issue reporting section', () => {
    freshDialog()
    expect(screen.getByText(/Issue reporting/i)).toBeInTheDocument()
    expect(screen.getByText(/Report console errors/i)).toBeInTheDocument()
    expect(screen.getByText(/Report network errors/i)).toBeInTheDocument()
  })

  it('defaults both flags to OFF for a fresh template (opt-in)', () => {
    freshDialog()
    const consoleCb = screen.getByRole('checkbox', { name: /Report console errors/i })
    const networkCb = screen.getByRole('checkbox', { name: /Report network errors/i })
    // Opt-in now — turning a flag on forces full traces (storage), so a
    // fresh template starts with both unchecked.
    expect(consoleCb).not.toBeChecked()
    expect(networkCb).not.toBeChecked()
  })

  it('hydrates from existing template values — both flags on', () => {
    const tpl = existingTemplate({ reportConsoleErrors: true, reportNetworkErrors: true })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(screen.getByRole('checkbox', { name: /Report console errors/i }))
      .toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Report network errors/i }))
      .toBeChecked()
  })

  it('hydrates from existing template values — one flag explicitly off, the other on (independence)', () => {
    const tpl = existingTemplate({ reportConsoleErrors: false, reportNetworkErrors: true })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(screen.getByRole('checkbox', { name: /Report console errors/i }))
      .not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Report network errors/i }))
      .toBeChecked()
  })

  it('coalesces undefined values to OFF on a legacy template (opt-in default)', () => {
    // A template loaded from the server without the fields reads as OFF —
    // the opt-in default. (Existing templates that DID store `true` keep
    // it; the dialog only coalesces a genuinely-absent value.)
    const legacy = existingTemplate({})
    delete (legacy as Record<string, unknown>).reportConsoleErrors
    delete (legacy as Record<string, unknown>).reportNetworkErrors
    render(
      <TestAuthoringTemplateDialog
        template={legacy as any}
        allTemplates={[legacy as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(screen.getByRole('checkbox', { name: /Report console errors/i }))
      .not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Report network errors/i }))
      .not.toBeChecked()
  })
})

describe('TestAuthoringTemplateDialog — Assertion timeout', () => {
  // Per-assertion polling timeout exposed in the editor UI in SECONDS
  // (to match the sibling Page timeout row — operators reading
  // "Assertion timeout: 5000" next to "Page timeout: 10" couldn't tell
  // whether the units were mismatched or mistyped). The field is
  // rendered in both the discover-mode and resume-mode branches via
  // the shared `AssertionTimeoutRow` helper so both surfaces stay in
  // lockstep. The schema and Playwright API still use ms; the editor
  // converts s→ms at save time and ms→s at init.
  function findAssertionInput(): HTMLInputElement {
    return screen.getByLabelText('Wait for each check (sec)') as HTMLInputElement
  }

  it('renders the check wait row (formerly "Assertion timeout") with its tooltip on a fresh template', () => {
    freshDialog()
    expect(screen.getByText('Wait for each check (sec)')).toBeInTheDocument()
    expect(screen.getByLabelText('What is the wait for each check?')).toBeInTheDocument()
  })

  it('defaults to 5 seconds on a fresh template (matches Playwright built-in 5000ms)', () => {
    freshDialog()
    expect(findAssertionInput().value).toBe('5')
  })

  it('reflects the saved assertionTimeout when editing an existing template', () => {
    const tpl = existingTemplate({ assertionTimeout: 8000, aiInstructions: 'plan tests' })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(findAssertionInput().value).toBe('8')
  })

  it('coalesces to 5 seconds when an existing template lacks the field (legacy doc)', () => {
    // An older RunTemplate fetched from the server won't carry the
    // field; the dialog must surface 5 (=5000ms, Playwright's default)
    // so the operator's experience matches the older behavior.
    const legacy = existingTemplate({ aiInstructions: 'x' })
    delete (legacy as Record<string, unknown>).assertionTimeout
    render(
      <TestAuthoringTemplateDialog
        template={legacy as any}
        allTemplates={[legacy as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(findAssertionInput().value).toBe('5')
  })

  it('converts seconds back to ms when persisting via runTemplatesAPI.create', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    const input = findAssertionInput()
    await user.clear(input)
    await user.type(input, '20')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    // Dialog now writes via runTemplatesAPI.create.
    // The seconds→ms conversion at the dialog's I/O boundary still applies.
    expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ assertionTimeout: 20000 }),
    )
  })
})

describe('TestAuthoringTemplateDialog — save failure surfaces a toast (not silent)', () => {
  it('toasts the error and does not call onSaved when the save API rejects', async () => {
    const user = userEvent.setup()
    mockToast.mockClear()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Network down'),
    )
    const onSaved = vi.fn()
    render(
      <TestAuthoringTemplateDialog
        template={null}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={onSaved}
      />,
    )
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    // No prompt typed → discover-mode label is "Save draft".
    await user.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Failed to save template', variant: 'error' }),
      )
    })
    expect(onSaved).not.toHaveBeenCalled()
  })
})

/**
 * Opened from a selection on the Proposed tab.
 *
 * Two behaviors, and the second is the one that fails silently.
 *
 * The count prefills Max test cases, because a saved ceiling of 1 turned
 * six picked suggestions into one test with nothing on screen saying so.
 *
 * Saving must not write `pickedCandidateIds`. This dialog's own picker is
 * empty on that path, so the always-send rule the field carries would
 * send `[]` and clear whatever the template had saved, while seeding it
 * would write this run's picks onto a template scheduled runs share.
 * Omitting the key is the only outcome that does neither.
 */
describe('opened from picked candidates', () => {
  function openedFromPicks(count: number, template = existingTemplate({ maxTestCases: 1 })) {
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={[template as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        pickedFromCandidates={{ count }}
        launch={() => {}}
      />,
    )
  }

  function inputByLabel(labelText: string): HTMLInputElement {
    const label = screen.getByText(labelText)
    const container = label.closest('div')
    const input = container?.querySelector('input[type="number"]')
    if (!input) throw new Error(`No number input found near label "${labelText}"`)
    return input as HTMLInputElement
  }

  it('does not warn that nothing will run, though the prompt is empty', () => {
    // The dialog's own picker is hidden on this path, so it holds no
    // picks. The picks made on the Proposed tab are what will run.
    openedFromPicks(3)
    expect(screen.getByText(/Writing the 3 proposed tests you\s+selected/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing to run yet/)).not.toBeInTheDocument()
  })

  it('offers Save, not Save draft, in the plain footer when picks will run', () => {
    // The label reads the same rule as Run, so it never calls a runnable
    // template a draft. Without `launch` the dialog shows its plain footer.
    const template = existingTemplate({ maxTestCases: 1 })
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={[template as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        pickedFromCandidates={{ count: 2 }}
      />,
    )
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull()
  })

  it('marks the prompt optional', () => {
    openedFromPicks(3)
    expect(screen.getByLabelText('Agent Prompt (optional)')).toBeInTheDocument()
  })

  it('prefills Max test cases from the number picked, over the saved value', () => {
    // The template says 1. Four were picked. Four wins.
    openedFromPicks(4)
    expect(inputByLabel('Max test cases')).toHaveValue(4)
  })

  it('trims a selection larger than the ceiling once the server says what it is', async () => {
    // Nine picked, but the run will not plan more than the ceiling
    // whatever the field says. The ceiling is fetched, so it
    // is not known at first render and the trim happens when it lands.
    // The number under the box stays hidden until then, so nothing on
    // screen ever states a limit that later changes.
    openedFromPicks(9)
    await waitFor(() => expect(inputByLabel('Max test cases')).toHaveValue(5))
    expect(screen.getByText('Capped at 5.')).toBeInTheDocument()
  })

  it('still lets the operator change it before starting', () => {
    // Prefill, not a fixed value. Set directly rather than clear-and-type:
    // the field clamps on every keystroke, so typing into a cleared field
    // reads the intermediate value and lands somewhere else.
    openedFromPicks(4)
    const field = inputByLabel('Max test cases')
    fireEvent.change(field, { target: { value: '2' } })
    expect(field).toHaveValue(2)
  })

  it('uses the template value when not opened from picks', () => {
    // The prefill is scoped to this entry point; every other caller is
    // unaffected.
    const tpl = existingTemplate({ maxTestCases: 4 })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(inputByLabel('Max test cases')).toHaveValue(4)
  })

  it('does not write pickedCandidateIds when saving', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    openedFromPicks(4)

    // Save settings shows once something is changed.
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
    fireEvent.change(inputByLabel('Max test cases'), { target: { value: '3' } })
    await user.click(screen.getByRole('checkbox', { name: 'Save settings' }))
    await user.click(screen.getByRole('button', { name: /^Run$/ }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalled())

    const payload = (runTemplatesAPI.update as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(payload).not.toHaveProperty('pickedCandidateIds')
    // The rest of the form still saves — this is a carve-out for one
    // field, not a suppressed save.
    expect(payload).toHaveProperty('maxTestCases', 3)
  })
})

/**
 * What the box shows before the server names the ceiling.
 *
 * "Capped at 5." used to be a constant, so it was always true. Now it
 * is whatever the server says, and until that lands the honest thing is
 * to state no ceiling at all — a line that says 5 and then says 10 is
 * the flicker this change exists to avoid.
 */
describe('before the ceiling is known', () => {
  function inputByLabel(labelText: string): HTMLInputElement {
    const label = screen.getByText(labelText)
    const input = label.closest('div')?.querySelector('input[type="number"]')
    if (!input) throw new Error(`No number input near "${labelText}"`)
    return input as HTMLInputElement
  }

  it('shows no cap line and sets no ceiling on the box while in flight', () => {
    runLimitsMock.mockReturnValue(new Promise(() => {}))  // never settles
    freshDialog()

    expect(screen.queryByText(/^Capped at/)).toBeNull()
    expect(inputByLabel('Max test cases')).not.toHaveAttribute('max')
  })

  it('shows no cap line when the request fails', async () => {
    runLimitsMock.mockRejectedValue(new Error('offline'))
    freshDialog()

    await waitFor(() => expect(runLimitsMock).toHaveBeenCalled())
    expect(screen.queryByText(/^Capped at/)).toBeNull()
  })

  it('states the ceiling once it arrives, and applies it to the box', async () => {
    runLimitsMock.mockResolvedValue({ maxTestCasesPerRun: 9 })
    freshDialog()

    await waitFor(() => expect(screen.getByText('Capped at 9.')).toBeInTheDocument())
    expect(inputByLabel('Max test cases')).toHaveAttribute('max', '9')
  })
})

describe('TestAuthoringTemplateDialog — starting pauses', () => {
  function inputNear(label: string): HTMLInputElement {
    const input = screen.getByText(label).closest('div')?.querySelector('input')
    if (!input) throw new Error(`No input near "${label}"`)
    return input as HTMLInputElement
  }

  it('starts a fresh template at 1000 ms between steps and 2 seconds between tests', () => {
    freshDialog()
    expect(inputNear('Pause between test steps (ms)').value).toBe('1000')
    expect(inputNear('Pause between tests (sec)').value).toBe('2')
  })

  it('shows 0 for an existing template that stores no pauses', () => {
    const tpl = existingTemplate()
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    expect(inputNear('Pause between test steps (ms)').value).toBe('0')
    expect(inputNear('Pause between tests (sec)').value).toBe('0')
  })

  it('creates a fresh template with both pauses', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Default'), 'My Template')
    await user.type(screen.getByLabelText('Agent Prompt'), 'Plan smoke tests')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ slowMotionMs: 1000, interTestDelayMs: 2000 }),
    )
  })

  it('keeps explicit zeros when an existing template is saved', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    const tpl = existingTemplate({ slowMotionMs: 0, interTestDelayMs: 0 })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ slowMotionMs: 0, interTestDelayMs: 0 }),
    )
  })
})

describe('TestAuthoringTemplateDialog — Automatically plan prerequisite tests', () => {
  const TIP = 'Some tests need another test to run first, like "Create an employee" before "Terminate an employee". OttoTester plans those tests and runs them first. Clear this to have each test set up its own data.'
  const box = () => screen.getByRole('checkbox', { name: /automatically plan prerequisite tests/i })
  const info = () => screen.getByLabelText('What are prerequisite tests?')
  function dialogFor(template: Record<string, unknown> | null, launch?: (settings?: Record<string, unknown>) => void) {
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={template ? [template as any] : []}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        {...(launch ? { launch } : {})}
      />,
    )
  }

  it('is selected on a new template, with an ⓘ next to it and no help line under it', () => {
    freshDialog()
    expect(box()).toBeChecked()
    expect(info()).toBeInTheDocument()
    // The label's own text is all there is: no help line nested under it.
    expect(screen.getByText('Automatically plan prerequisite tests').textContent).toBe('Automatically plan prerequisite tests')
    expect(screen.queryByText(TIP)).not.toBeInTheDocument()
  })

  it('shows the tooltip on hover and on focus', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.hover(info())
    expect(await screen.findByText(TIP)).toBeInTheDocument()
    await user.unhover(info())
    fireEvent.focus(info())
    expect(await screen.findByText(TIP)).toBeInTheDocument()
  })

  it('does not toggle the checkbox when the ⓘ is clicked', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.click(info())
    expect(box()).toBeChecked()
  })

  it('keeps the ⓘ outside the label, beside it', () => {
    // A click on a button inside a label doesn't toggle the box either, so
    // the click test alone can't tell where the ⓘ sits. The label holds the
    // box and its text, and the ⓘ is its neighbor.
    freshDialog()
    const label = screen.getByText('Automatically plan prerequisite tests').closest('label')!
    expect(label).toContainElement(box())
    expect(label).not.toContainElement(info())
    expect(label.parentElement).toContainElement(info())
  })

  it('opens a template saved before the setting as selected, and one saved cleared as cleared', () => {
    dialogFor(existingTemplate({ name: 'old' }))
    expect(box()).toBeChecked()
  })

  it('reopens a template saved cleared as cleared', () => {
    dialogFor(existingTemplate({ name: 'off', planPrerequisiteTests: false }))
    expect(box()).not.toBeChecked()
  })

  it('saves it cleared', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests' }))
    await user.click(box())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ planPrerequisiteTests: false }),
    )
  })

  it('sends it cleared with Run for this run only, saving nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests' }), launch)
    await user.click(box())
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ planPrerequisiteTests: false }))
    expect(runTemplatesAPI.update).not.toHaveBeenCalled()
  })
})

describe('TestAuthoringTemplateDialog — Automatically replace weak checks', () => {
  const TIP = 'When this is on, OttoTester replaces any check in your Agent Prompt that would pass on any page, like "the page loads", with checks that prove the feature works. When it\'s off, your checks are kept as you wrote them.'
  const box = () => screen.getByRole('checkbox', { name: /automatically replace weak checks/i })
  const info = () => screen.getByLabelText('What are weak checks?')
  function dialogFor(template: Record<string, unknown> | null) {
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={template ? [template as any] : []}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
      />,
    )
  }

  it('is cleared on a new template and on one saved before the setting, and sits under the prerequisite setting', () => {
    freshDialog()
    expect(box()).not.toBeChecked()
    const prerequisite = screen.getByRole('checkbox', { name: /automatically plan prerequisite tests/i })
    expect(prerequisite.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    cleanup()
    dialogFor(existingTemplate({ name: 'old' }))
    expect(box()).not.toBeChecked()
  })

  it('shows the tooltip in the maintainer\'s words', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.hover(info())
    expect(await screen.findByText(TIP)).toBeInTheDocument()
  })

  it('reopens a template saved selected as selected, and saves it cleared', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests', replaceWeakChecks: true }))
    expect(box()).toBeChecked()
    await user.click(box())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ replaceWeakChecks: false }),
    )
  })
})

describe('TestAuthoringTemplateDialog — Test data', () => {
  const testData = () => screen.getByLabelText('Test data')
  const saveBox = () => screen.queryByRole('checkbox', { name: 'Save settings' })
  function dialogFor(launch?: () => void) {
    const tpl = existingTemplate({ testDataMode: 'single-row', aiInstructions: 'Plan smoke tests' })
    render(
      <TestAuthoringTemplateDialog
        template={tpl as any}
        allTemplates={[tpl as any]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        {...(launch ? { launch } : {})}
      />,
    )
  }

  it('opens a template saved as single-row on One row, the only other choice being All rows', () => {
    dialogFor()
    expect(optionLabels(testData())).toEqual(['One row', 'All rows'])
    expect(selectedValue(testData())).toBe('off')
  })

  it('offers no Save settings box for a saved single-row until the choice is changed', async () => {
    // Kept as single-row in the form, picking One row back would read as a
    // change from how the dialog opened.
    dialogFor(vi.fn())
    await screen.findByText('Capped at 5.')
    expect(saveBox()).toBeNull()

    await chooseOptionAsUser(userEvent, testData(), 'all-rows')
    expect(saveBox()).toBeInTheDocument()

    await chooseOptionAsUser(userEvent, testData(), 'off')
    expect(saveBox()).toBeNull()
  })

  it('saves One row as off', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ testDataMode: 'off' }),
    ))
  })
})

describe('TestAuthoringTemplateDialog — Time limit per browser action', () => {
  const field = () => screen.getByLabelText('Time limit per browser action (sec)') as HTMLInputElement
  const perTest = () => screen.getByLabelText('Time limit per test (sec)') as HTMLInputElement
  const WHY = "Can't be more than the time limit per test, 60 seconds (1 minute)."
  function dialogFor(template: Record<string, unknown> | null, launch?: (settings?: Record<string, unknown>) => void) {
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={template ? [template as any] : []}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        {...(launch ? { launch } : {})}
      />,
    )
  }

  it('starts new settings at 120 seconds, beside a 180-second limit per test', () => {
    freshDialog()
    expect(field().value).toBe('120')
    expect(perTest().value).toBe('180')
  })

  it('opens settings saved before it existed on the default, never above their limit per test', () => {
    dialogFor(existingTemplate({ playwrightTimeout: 60_000 }))
    expect(field().value).toBe('60')
    expect(screen.queryByText(/Can't be more than/)).toBeNull()
  })

  it('turns Save off and says why when the limit per test drops below it, changing neither number', () => {
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests' }))
    fireEvent.change(perTest(), { target: { value: '200' } })
    fireEvent.change(field(), { target: { value: '120' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()

    fireEvent.change(perTest(), { target: { value: '60' } })
    expect(screen.getByText(WHY)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(field().value).toBe('120')
    expect(perTest().value).toBe('60')

    // Fixing either one turns Save back on.
    fireEvent.change(field(), { target: { value: '45' } })
    expect(screen.queryByText(WHY)).toBeNull()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('turns Run off too, when opened to start a run', () => {
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests', playwrightTimeout: 180_000 }), vi.fn())
    expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled()
    fireEvent.change(perTest(), { target: { value: '60' } })
    fireEvent.change(field(), { target: { value: '120' } })
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
  })

  it('saves it in milliseconds', async () => {
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests', playwrightTimeout: 240_000 }))
    fireEvent.change(field(), { target: { value: '200' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ playwrightTimeout: 240_000, browserStepTimeout: 200_000 }),
    ))
  })

  it('saves settings with a limit per test under 10 seconds unchanged, clearing the action limit nothing could fit', async () => {
    // Saved before the action limit existed, with a chosen 7-second limit
    // per test that the startup update keeps.
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests', playwrightTimeout: 7_000 }))
    expect(field().value).toBe('7')
    expect(screen.queryByText(/Can't be more than/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ playwrightTimeout: 7_000, browserStepTimeout: null }),
    ))
  })

  it('offers the Save settings box when it is changed before a run', () => {
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests', playwrightTimeout: 180_000 }), vi.fn())
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
    fireEvent.change(field(), { target: { value: '90' } })
    expect(screen.getByRole('checkbox', { name: 'Save settings' })).toBeInTheDocument()
  })
})

/**
 * The title names the button that opened the dialog, so pressing New Test
 * opens a dialog called New Test rather than one that reads like a settings
 * screen. Opened from the settings list, it still names the settings.
 */
describe('TestAuthoringTemplateDialog — title', () => {
  function opened({ title, template = existingTemplate() as unknown }: { title?: string; template?: unknown } = {}) {
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        launch={title ? () => {} : undefined}
        title={title}
      />,
    )
  }

  it('reads New Test when New Test opened it', () => {
    opened({ title: 'New Test' })
    expect(screen.getByRole('dialog', { name: 'New Test' })).toBeInTheDocument()
    expect(screen.queryByText(/Test Authoring Template/)).toBeNull()
  })

  it('reads Create tests when Create tests on the Proposed tab opened it', () => {
    opened({ title: 'Create tests' })
    expect(screen.getByRole('dialog', { name: 'Create tests' })).toBeInTheDocument()
  })

  it('names the settings when editing them from the settings list, as before', () => {
    opened()
    expect(screen.getByRole('dialog', { name: 'Edit Test Authoring Template' })).toBeInTheDocument()
  })

  it('falls back to New Test Authoring Template with no saved settings and no title, as before', () => {
    opened({ template: null })
    expect(screen.getByRole('dialog', { name: 'New Test Authoring Template' })).toBeInTheDocument()
  })

  it('offers no Save settings box from New Test until something is changed, as before', async () => {
    opened({ title: 'New Test' })
    // Let the proposed-tests fetch settle, since it re-seeds the selection.
    await waitFor(() => expect(applicationsAPI.listCandidates).toHaveBeenCalled())
    await screen.findByText(/here are good examples/i)
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
  })
})

/**
 * The prompt box's hint when the dialog was opened from a selection on the
 * Proposed tab. The two other cases (proposed tests listed, none at all)
 * are covered with the candidate picker above.
 *
 * This case is decided first, because the list is still fetched on this
 * path, but hidden: neither a slow fetch nor a failed one (which ends as
 * an empty list) should swap in a hint meant for another screen.
 */
describe('TestAuthoringTemplateDialog — prompt hint from the Proposed tab', () => {
  const MORE_WITH_PICKS = 'Optional: describe more tests to write along with the ones you selected.'
  const listCandidates = () => applicationsAPI.listCandidates as ReturnType<typeof vi.fn>
  const promptBox = () => screen.getByLabelText(/^Agent Prompt/)

  function fromProposedTab() {
    render(
      <TestAuthoringTemplateDialog
        template={existingTemplate() as any}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        launch={() => {}}
        pickedFromCandidates={{ count: 2 }}
        title="Create tests"
      />,
    )
  }

  it('marks the prompt optional for more tests when opened from the Proposed tab', async () => {
    listCandidates().mockResolvedValueOnce([makeCandidate({ _id: 'c1', name: 'User logs in with MFA' })])
    fromProposedTab()
    await waitFor(() => expect(listCandidates()).toHaveBeenCalled())
    await screen.findByText(/here are good examples/i)
    expect(promptBox()).toHaveAttribute('placeholder', MORE_WITH_PICKS)
  })

  it('says the same from the Proposed tab while the proposed tests are still loading', () => {
    listCandidates().mockReturnValueOnce(new Promise(() => {}))
    fromProposedTab()
    expect(promptBox()).toHaveAttribute('placeholder', MORE_WITH_PICKS)
  })

  it('says the same from the Proposed tab when the proposed tests fail to load', async () => {
    listCandidates().mockRejectedValueOnce(new Error('boom'))
    fromProposedTab()
    // A failed load ends as an empty list, which would otherwise pick the
    // no-proposals example.
    await screen.findByText(/here are good examples/i)
    expect(promptBox()).toHaveAttribute('placeholder', MORE_WITH_PICKS)
  })
})

/**
 * "Test Data Sets to use (optional)": the tester picks Sets from the
 * variant's list, grouped by who made them, and the picks are saved with
 * the template. A picked Set the list no longer has was deleted, and shows
 * as Deleted until the tester removes it.
 */
describe('TestAuthoringTemplateDialog — Test Data Sets to use', () => {
  const FIELD = 'Test Data Sets to use (optional)'
  const listSets = () => testDataSetsAPI.list as ReturnType<typeof vi.fn>

  /** A list entry with `userColumns` columns the tester can edit, plus the
   * system column every Set carries, which the size line leaves out. */
  function setSummary(
    over: Partial<TestDataSetSummary> & { _id: string; name: string },
    userColumns = 1,
  ): TestDataSetSummary {
    return {
      columns: [
        ...Array.from({ length: userColumns }, (_, i) => ({
          name: `col${i}`, type: 'string' as const, sensitive: false, system: false,
        })),
        { name: '$CONSUMED', type: 'boolean' as const, sensitive: false, system: true },
      ],
      rowCount: 1,
      usedByCount: 0,
      lastModifiedBy: null,
      createdBy: 'user-1',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      ...over,
    }
  }

  // Listed with OttoTester's Set first, so the groups are shown to come
  // from who made each Set and not from the order the server sends.
  const SETS = [
    setSummary({ _id: 's-sys', name: 'Search by opportunity number', createdBy: 'system', usedByCount: 1 }, 1),
    setSummary({ _id: 's-424', name: 'SF-424 application', rowCount: 2 }, 41),
    setSummary({ _id: 's-511', name: 'CD-511 lobbying', createdBy: 'user-2' }, 9),
  ]

  function dialogFor(template: Record<string, unknown>, launch?: (settings?: Record<string, unknown>) => void) {
    render(
      <TestAuthoringTemplateDialog
        template={existingTemplate({ aiInstructions: 'Fill in the SF-424', ...template }) as any}
        allTemplates={[]}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        {...(launch ? { launch } : {})}
      />,
    )
  }

  const picker = () => screen.getByRole('combobox', { name: FIELD })
  const pickedList = () => screen.queryByRole('list', { name: 'Test Data Sets this template uses' })
  const closePicker = () => fireEvent.keyDown(screen.getByPlaceholderText('Search Sets…'), { key: 'Escape' })

  /** Open the picker and read the list top to bottom: group headers and
   * options, each option as its name and its detail line. */
  async function openPicker(): Promise<string[]> {
    await waitFor(() => expect(picker()).toBeEnabled())
    fireEvent.click(picker())
    const listbox = await screen.findByRole('listbox')
    // Group headers and options, in the order they show.
    return Array.from(listbox.querySelectorAll('header, [role=option]')).map(el => {
      if (el.tagName === 'HEADER') return `# ${el.textContent}`
      return Array.from(el.querySelectorAll(':scope > span')).map(s => s.textContent).join(' | ')
    })
  }

  async function pick(name: string) {
    await openPicker()
    const option = within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(`^${name}`) })
    fireEvent.click(option)
  }

  beforeEach(() => {
    listSets().mockReset().mockResolvedValue({ sets: SETS })
  })

  it("lists only this variant's Sets, grouped by who made them: you, a teammate, OttoTester, with each one's size", async () => {
    dialogFor({})
    expect(await openPicker()).toEqual([
      '# Made by you',
      'SF-424 application | 2 rows · 41 columns · used by 0 tests',
      '# Made by teammates',
      'CD-511 lobbying | 1 row · 9 columns · used by 0 tests',
      '# Made by OttoTester',
      'Search by opportunity number | 1 row · 1 column · used by 1 test',
    ])
    expect(listSets()).toHaveBeenCalledWith({ variantId: 'test-variant-1' })
  })

  it('shows the help text under the field', () => {
    dialogFor({})
    expect(screen.getByText(
      "OttoTester fills fields with these values while it explores, and each new test keeps reading its Set when it runs. Leave this empty to have OttoTester make a Set for each test, as it does today. To say which test uses which Set, name them in the Agent Prompt. Keep a Set's rows on the same path through the form: OttoTester explores with the first row.",
    )).toBeInTheDocument()
  })

  it('moves a picked Set out of the picker and above it, and saves it with the template', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor({})
    await pick('SF-424 application')

    const row = within(pickedList()!).getByRole('listitem')
    expect(row).toHaveTextContent('SF-424 application')
    expect(row).toHaveTextContent('2 rows · 41 columns')
    expect(await openPicker()).not.toContain('SF-424 application | 2 rows · 41 columns · used by 0 tests')
    closePicker()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ testDataSetIds: ['s-424'] }),
    ))
  })

  it('sends the picked Sets with a run started without saving', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    dialogFor({}, launch)
    await pick('CD-511 lobbying')
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ testDataSetIds: ['s-511'] }))
  })

  it('opens with the saved Sets above the picker, and × stops using one', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor({ testDataSetIds: ['s-424', 's-511'] })
    await waitFor(() => expect(pickedList()).not.toBeNull())
    expect(within(pickedList()!).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      'SF-424 application2 rows · 41 columns×',
      'CD-511 lobbying1 row · 9 columns×',
    ])

    await user.click(screen.getByRole('button', { name: 'Stop using SF-424 application' }))
    expect(within(pickedList()!).getAllByRole('listitem')).toHaveLength(1)
    // Back in the picker, to add again.
    expect(await openPicker()).toContain('SF-424 application | 2 rows · 41 columns · used by 0 tests')
    closePicker()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ testDataSetIds: ['s-511'] }),
    ))
  })

  it('shows a picked Set the list no longer has as Deleted, keeps it saved, and × removes it', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor({ testDataSetIds: ['s-gone', 's-424'] })
    const deleted = await screen.findByText('Deleted')
    expect(deleted.closest('li')).toHaveTextContent('Name not available')

    // Kept until the tester removes it.
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenLastCalledWith(
      't-1',
      expect.objectContaining({ testDataSetIds: ['s-gone', 's-424'] }),
    ))

    await user.click(screen.getByRole('button', { name: 'Remove the deleted Set from this template' }))
    expect(screen.queryByText('Deleted')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenLastCalledWith(
      't-1',
      expect.objectContaining({ testDataSetIds: ['s-424'] }),
    ))
  })

  it('saves an empty list when no Set is picked', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor({})
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ testDataSetIds: [] }),
    ))
  })

  it('does not call saved Sets Deleted when the list fails to load', async () => {
    listSets().mockReset().mockRejectedValue(new Error('network down'))
    dialogFor({ testDataSetIds: ['s-424'] })
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't load this variant's Test Data Sets.")
    expect(screen.queryByText('Deleted')).toBeNull()
    expect(picker()).toBeDisabled()
  })
})

describe('TestAuthoringTemplateDialog — Video capture', () => {
  function videoSelect(): HTMLElement {
    return screen.getByLabelText('Video capture')
  }
  function dialogFor(template: Record<string, unknown> | null, launch?: (settings?: Record<string, unknown>) => void) {
    render(
      <TestAuthoringTemplateDialog
        template={template as any}
        allTemplates={template ? [template as any] : []}
        appId="app-1"
        variantId="test-variant-1"
        onClose={() => {}}
        onSaved={() => {}}
        {...(launch ? { launch } : {})}
      />,
    )
  }

  it('sits beside Trace capture with the same choices, On failure by default', () => {
    freshDialog()
    expect(optionLabels(videoSelect())).toEqual(['Off', 'On failure (default)', 'Always'])
    expect(selectedValue(videoSelect())).toBe('on-failure')
    // Same row as Trace capture.
    const row = videoSelect().closest('div.grid')!
    expect(row.textContent).toContain('Trace capture')
  })

  it('opens a template saved before the setting on On failure, and saves a change', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests' }))
    expect(selectedValue(videoSelect())).toBe('on-failure')
    await chooseOptionAsUser(user, videoSelect(), 'always')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ captureVideo: 'always' }))
  })

  it('sends the choice with Run for this run only, saving nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    dialogFor(existingTemplate({ name: 'tpl', aiInstructions: 'Plan smoke tests', captureVideo: 'always' }), launch)
    expect(selectedValue(videoSelect())).toBe('always')
    await chooseOptionAsUser(user, videoSelect(), 'off')
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ captureVideo: 'off' }))
    expect(runTemplatesAPI.update).not.toHaveBeenCalled()
  })
})
