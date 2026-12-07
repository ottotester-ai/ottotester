/**
 * /admin/agents/models — per-agent provider+model+temperature defaults.
 *
 * Coverage (Models-UI widening pass + searchable dropdown):
 *   - Six agent rows render — planner / generator / healer / analyzer /
 *     auditor / scanner. Pre-widening the surface was four; pinning the
 *     count here means a future regress that drops one of the two new
 *     entries fails loud.
 *   - The dropdown is populated from `adminPricingAPI.list()` rather
 *     than free-text inputs. A pricing row not in the catalog (orphan /
 *     legacy spec) is surfaced as an extra option labeled "(current:
 *     not in the model catalog)" so the operator isn't forced to switch.
 *   - Each row pre-fills the dropdown with the RESOLVED current
 *     `<provider>:<model>` value (so the operator sees what's actually
 *     running, not an empty input).
 *   - Where a value comes from is said in words under More details,
 *     not with an "(inherited)" label or muted styling.
 *   - On save, ONLY operator-edited rows are persisted — the partial
 *     PUT body must not contain pre-filled but untouched entries
 *     (the whole point of the inherited styling is to make "leave it
 *     alone" the no-op default).
 *   - Temperature input round-trips: empty leaves the cascade alone,
 *     a valid in-range number persists, an out-of-range number surfaces
 *     an inline row error and blocks the save.
 *   - Empty temperature on a dirty row doesn't persist as `0` (a
 *     pre-widening trap — string `''` → `Number('')` → `0` would
 *     silently pin the agent's temperature to zero on save).
 *
 *   - SearchableSelect interaction: the per-agent picker is no
 *     longer a native `<select>`; it's a custom combobox. Tests drive
 *     it by clicking the trigger to open the popover and either typing
 *     in the search input + Enter, or clicking the option directly.
 *     The save / pre-fill / orphan / inherited contracts above stay
 *     identical — only the picker UX changes.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { waitForLayerFocus } from '@/__tests__/popupLayer'

const apiState = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  pricingList: vi.fn(),
  verificationList: vi.fn(),
  verify: vi.fn(),
  runAllNow: vi.fn(),
  check: vi.fn(),
  setCapabilityOverride: vi.fn(),
  recommendations: vi.fn(),
  workspaceMe: vi.fn(),
  workspaceById: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminAppSettingsAPI: {
      get: apiState.get,
      update: apiState.update,
    },
    adminPricingAPI: {
      // `list()` now resolves `{ rows, retired }`. Adapted here so the
      // existing array fixtures still read naturally; a test that needs a
      // retired model resolves the full object instead.
      list: async () => {
        const r = await apiState.pricingList()
        return Array.isArray(r) ? { rows: r, retired: [] } : r
      },
      update: vi.fn(),
      setCapabilityOverride: apiState.setCapabilityOverride,
    },
    // Both the sub-nav AND the assignment page fetch the model-
    // verification list on mount (model health is folded
    // INTO the page). Default to a clean empty response so the existing
    // assignment-form tests don't trip over a missing network mock; the
    // model-health tests below override `verificationList` per-case.
    adminModelRecommendationsAPI: {
      get: apiState.recommendations,
    },
    // The organization recommendations are asked for. `/admin` has
    // no workspace provider, so the page looks the workspace up itself.
    workspacesAPI: {
      ...actual.workspacesAPI,
      getMe: apiState.workspaceMe,
      getById: apiState.workspaceById,
    },
    adminModelVerificationAPI: {
      list: apiState.verificationList,
      verify: apiState.verify,
      runAllNow: apiState.runAllNow,
      check: apiState.check,
    },
  }
})

const { AgentModelsPage, effectiveModelState } = await import('../index')

function pricingRow(namePattern: string, caps: Record<string, unknown> = {}): unknown {
  // The Pricing-row shape — only `namePattern` is load-bearing for
  // the dropdown UI; the other fields are stubbed so the type
  // satisfies ModelPricingRow when the dropdown reads it.
  return {
    _id: namePattern,
    namePattern,
    provider: namePattern.includes(':') ? namePattern.split(':')[0] : null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 300,
    effectiveFrom: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    // Capability fields are absent by default, which is the UNKNOWN
    // state. Spreading last so a test can state `toolCalling: false` and get a
    // definitively-unsupported row rather than a silently-defaulted one.
    ...caps,
  }
}

function defaultPricingRows() {
  return [
    pricingRow('openai:gpt-5.4-mini'),
    pricingRow('openai:gpt-4o-mini'),
    pricingRow('anthropic:claude-3-5-sonnet'),
    pricingRow('google:gemini-2.0-flash'),
  ]
}

function defaultResolvedAgent(modelSpec = 'gpt-5.4-mini', tempValue: number | null = null) {
  return {
    spec: null,
    source: 'unset' as const,
    model: { spec: modelSpec, source: 'hardcoded' as const },
    temperature: {
      value: tempValue,
      source: tempValue === null ? ('unset' as const) : ('default-env' as const),
    },
  }
}

function baseResponse(overrides: Partial<Record<string, unknown>> = {}): unknown {
  return {
    _id: 'app',
    agentModels: {},
    defaultRunBudgets: {},
    emailTemplates: {},
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-16T00:00:00Z',
    ...overrides,
    resolved: {
      agentModels: {
        planner: defaultResolvedAgent(),
        generator: defaultResolvedAgent(),
        healer: defaultResolvedAgent(),
        analyzer: defaultResolvedAgent(),
        auditor: defaultResolvedAgent(),
        scanner: defaultResolvedAgent(),
        // proposer joined the per-agent model cascade (Admin UI
        // parity for the candidate-test extractor); the fixture
        // must include it so the component's destructuring +
        // initial-draft-state hydration doesn't blow up.
        proposer: defaultResolvedAgent(),
        // The refiner joined the same cascade; the fixture must list
        // it too, else the new row dereferences an undefined resolved entry.
        refiner: defaultResolvedAgent(),
        // The Deduper became assignable; same fixture requirement.
        dedupJudge: defaultResolvedAgent(),
      },
      defaultRunBudgets: {
        iterationsPerTestCase: { value: null, source: 'unset' },
        iterationsPerScript: { value: null, source: 'unset' },
        iterationsPerHeal: { value: null, source: 'unset' },
      },
      emailTemplates: {
        subjectPrefix: { value: null, source: 'unset' },
        senderName: { value: null, source: 'unset' },
      },
      ...((overrides.resolved as Record<string, unknown>) ?? {}),
    },
  }
}

/** A verification target row (the `/api/admin/model-verification`
 * payload shape). Only the fields a test asserts on are meaningful;
 * the rest carry harmless defaults so the row satisfies ModelTargetRow. */
function verifyTarget(
  targetId: string,
  overrides: Partial<Record<string, unknown>> = {},
): unknown {
  const isEmbedding = targetId === 'embedding'
  return {
    targetId,
    targetKind: isEmbedding ? 'embedding' : 'agent',
    displayName: isEmbedding ? 'Embedding model' : targetId.replace('agent:', ''),
    provider: 'openai',
    model: isEmbedding ? 'text-embedding-3-small' : 'gpt-5.4-mini',
    modelSpec: 'openai:gpt-5.4-mini',
    apiKeyEnvChain: ['OPENAI_API_KEY'],
    baseUrlEnvChain: [],
    modelEnvChain: [],
    apiKeyPreview: 'sk-a…Z9k2',
    apiKeyEnvUsed: 'OPENAI_API_KEY',
    ...(isEmbedding ? { expectedDimensions: 1536 } : {}),
    status: {
      state: 'working',
      errorClass: null,
      errorMessage: null,
      fixMessage: null,
      latencyMs: 12,
      observedDimensions: null,
      lastCheckedAt: '2026-06-09T12:00:00Z',
      lastSuccessAt: '2026-06-09T12:00:00Z',
      // Fixture mirrors the target's provider + model so the
      // pill stays on the cached state (no model-change downgrade).
      // Tests that exercise the stale-cache downgrade override this.
      checkedProvider: 'openai',
      checkedModelId: isEmbedding ? 'text-embedding-3-small' : 'gpt-5.4-mini',
    },
    ...overrides,
  }
}

beforeEach(() => {
  apiState.get.mockReset()
  apiState.update.mockReset()
  apiState.pricingList.mockReset()
  apiState.verificationList.mockReset()
  apiState.verify.mockReset()
  apiState.runAllNow.mockReset()
  apiState.get.mockResolvedValue(baseResponse())
  apiState.update.mockResolvedValue(baseResponse())
  // Recommendations are asked only on a press. Default: OttoCloud
  // did not answer, so a test that presses by accident sees no list.
  apiState.recommendations.mockReset()
  apiState.recommendations.mockResolvedValue({ kind: 'unreachable' })
  apiState.workspaceMe.mockReset()
  apiState.workspaceMe.mockResolvedValue({ _id: 'ws-default', orgId: 'org-default', name: 'Default' })
  apiState.workspaceById.mockReset()
  apiState.workspaceById.mockImplementation(async (id: string) => ({ _id: id, orgId: `org-of-${id}`, name: id }))
  apiState.pricingList.mockResolvedValue(defaultPricingRows())
  // Default: a clean (empty) verification list so the assignment-form
  // tests render without health blocks. Health-specific tests override.
  apiState.verificationList.mockResolvedValue({ targets: [], anyNotWorking: false })
  // Each agent's Save checks the model first. Default: it works.
  apiState.check.mockReset()
  apiState.check.mockImplementation(async (_agent: string, model: string | null) => ({
    outcome: 'works',
    model: model ?? 'openai:gpt-5.4-mini',
  }))
})

function renderPage() {
  return render(
    <MemoryRouter>
      <AgentModelsPage />
    </MemoryRouter>,
  )
}

/** Every agent the page renders, in order — for the tests that assert across
 * all of them rather than picking one. */
const ALL_AGENTS = [
  'planner', 'generator', 'healer', 'analyzer', 'auditor', 'scanner', 'proposer',
] as const

/** The header button that opens one agent's settings. Its accessible
 * name starts with the agent, then the summary of what it is set to. */
function agentHeader(agent: string): HTMLElement {
  // The model picker is a button too ("planner model"); it opens a list.
  const headers = screen
    .getAllByRole('button', { name: new RegExp(`^${agent}\\b`, 'i') })
    .filter((b) => !b.hasAttribute('aria-haspopup'))
  expect(headers).toHaveLength(1)
  return headers[0]!
}

/** Expand one agent so its controls are mounted (every row starts
 * closed, and a closed row renders no body at all). A no-op when it is already
 * open, so callers never have to track which tests opened what. */
function expandAgent(agent: string): void {
  const header = agentHeader(agent)
  if (header.getAttribute('aria-expanded') === 'true') return
  fireEvent.click(header)
}

/** Open a per-agent SearchableSelect by clicking its trigger button.
 * Returns the live listbox element after assertion-waiting for it to
 * appear so callers don't have to redo the lookup. */
async function openModelPicker(agent: string): Promise<HTMLElement> {
  expandAgent(agent)
  const trigger = screen.getByLabelText(new RegExp(`${agent} model`, 'i'))
  fireEvent.click(trigger)
  return await screen.findByRole('listbox')
}

/** Pick an option by its visible label inside the currently-open
 * picker, with a click on the option. */
function pickOption(listbox: HTMLElement, labelMatch: RegExp | string): void {
  const option = within(listbox)
    .getAllByRole('option')
    .find((o) => {
      const txt = o.textContent ?? ''
      return typeof labelMatch === 'string' ? txt.includes(labelMatch) : labelMatch.test(txt)
    })
  if (!option) throw new Error(`No option matching ${labelMatch} inside listbox`)
  fireEvent.click(option)
}

describe('AgentModelsPage', () => {
  it('shows the advanced-settings caution note', async () => {
    renderPage()
    await screen.findByRole('heading', { name: /Per-agent model assignment/i, level: 1 })
    expect(screen.getByText(/These are advanced settings/i)).toBeInTheDocument()
  })

  it('shows the Deduper agent row by its label, not the raw key', async () => {
    renderPage()
    await screen.findByRole('heading', { name: /Per-agent model assignment/i, level: 1 })
    expect(screen.getByText('Deduper')).toBeInTheDocument()
  })

  it('renders the heading + form after the initial GET resolves', async () => {
    renderPage()
    // Page H1 is "Per-agent model assignment" reads
    // the sub-tab purpose more clearly now that the parent tab is
    // "Models".
    expect(
      await screen.findByRole('heading', { name: /Per-agent model assignment/i, level: 1 }),
    ).toBeInTheDocument()
    // The CardTitle inside the form still reads "Agent models" — the
    // form's section label hasn't been renamed (only the page H1).
    expect(screen.getAllByText(/Agent models/i).length).toBeGreaterThan(0)
  })

  it('renders every agent as a closed row, with no settings mounted', async () => {
    // The seven rows start closed. This is the structural half of
    // "all seven visible together": jsdom has no layout, so it can prove the
    // headers exist and that no agent's controls are mounted, but not that
    // they fit on a screen. That is checked by hand at 768px.
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) {
      expect(agentHeader(a)).toHaveAttribute('aria-expanded', 'false')
    }
    expect(screen.queryByLabelText(/planner model/i)).toBeNull()
    expect(document.getElementById('planner-temperature')).toBeNull()
  })

  it('a closed row names the model, and leaves temperature to More details', async () => {
    renderPage()
    await screen.findByText('Agent models')
    const header = agentHeader('planner')
    // Enough to answer "what is this agent set to?" without opening it,
    // read off the SAME values the open row shows.
    expect(header).toHaveTextContent(/gpt-5\.4-mini/)
    expect(header).not.toHaveTextContent(/Temperature/i)
  })

  it('opens one agent without closing another, and closes it again', async () => {
    renderPage()
    await screen.findByText('Agent models')
    // Closed: the header still names its body, which stays in the page,
    // empty, so `aria-controls` always points at a real id.
    // React Aria links the header to the body's id after it renders.
    await waitFor(() => {
      const closedControls = agentHeader('planner').getAttribute('aria-controls')
      expect(document.getElementById(closedControls as string)).toBeEmptyDOMElement()
    })

    expandAgent('planner')
    expect(screen.getByLabelText(/planner model/i)).toBeInTheDocument()
    const controls = agentHeader('planner').getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    expect(document.getElementById(controls as string)).toBeInTheDocument()

    expandAgent('healer')
    // Independent: opening the second must not collapse the first.
    expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText(/healer model/i)).toBeInTheDocument()

    fireEvent.click(agentHeader('planner'))
    expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText(/planner model/i)).toBeNull()
    // …and the other stays open.
    expect(screen.getByLabelText(/healer model/i)).toBeInTheDocument()
  })

  it('opens and closes from the keyboard', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    const header = agentHeader('planner')
    header.focus()
    await user.keyboard('{Enter}')
    expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'true')
    agentHeader('planner').focus()
    await user.keyboard(' ')
    expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'false')
  })

  it('says Not saved yet on a closed row that has been edited', async () => {
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.4' } })
    // Close it again — an edit must not be able to hide inside a shut row.
    fireEvent.click(agentHeader('planner'))
    expect(agentHeader('planner')).toHaveTextContent(/Not saved yet/i)
    // And only that row.
    expect(agentHeader('healer')).not.toHaveTextContent(/Not saved yet/i)
    // No page-wide Save any more, so no list of unsaved agents.
    expect(screen.queryByRole('button', { name: /Save agent models/i })).toBeNull()
  })

  it('drops Not saved yet once the save succeeds', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.4' } })
    expect(agentHeader('planner')).toHaveTextContent(/Not saved yet/i)

    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))

    // The section is never unmounted by the reload, so nothing re-runs the
    // initial-draft hydration. Only an explicit reset can clear the flag, and
    // without one the operator sees "Saved." and "Not saved yet" together.
    await waitFor(() => expect(agentHeader('planner')).not.toHaveTextContent(/Not saved yet/i))
    // A temperature-only change is saved without checking the model.
    expect(screen.getByTestId('planner-save-result')).toHaveTextContent(
      "Saved. The model wasn't changed, so it wasn't checked again.",
    )
    expect(apiState.check).not.toHaveBeenCalled()
  })

  /** The same response with one agent removed from `resolved.agentModels` —
   * a newer bundle talking to an older backend, which is what a deployment
   * window looks like from the browser. */
  function responseWithoutRefiner(): unknown {
    const full = baseResponse() as { resolved: { agentModels: Record<string, unknown> } }
    const { refiner: _dropped, ...withoutRefiner } = full.resolved.agentModels
    return baseResponse({ resolved: { ...full.resolved, agentModels: withoutRefiner } })
  }

  it('still renders when the server has never heard of one of the agents', async () => {
    // Before the guard this threw "Cannot read properties of undefined
    // (reading 'model')" out of the draft initializer and blanked the page.
    apiState.get.mockResolvedValue(responseWithoutRefiner())

    renderPage()
    await screen.findByText('Agent models')

    // Every agent the server does know about is still editable.
    for (const agent of ALL_AGENTS) {
      expect(agentHeader(agent)).toBeInTheDocument()
    }
    // And the one it does not is shown as not-ready rather than dropped, so it
    // cannot read as an agent that was deleted. Not a button — nothing opens.
    expect(screen.queryByRole('button', { name: /^refiner\b/i })).not.toBeInTheDocument()
    expect(screen.getByText(/^refiner$/i)).toBeInTheDocument()
    expect(screen.getByText(/Not available yet/i)).toBeInTheDocument()
  })

  it('makes a late-arriving agent editable once the backend catches up', async () => {
    // The recovery half of the deployment window: mount against the old
    // backend, then a save reloads against the new one. `presentAgents` grows
    // but the draft was seeded once and has no row for the newcomer, so the
    // render used to blow up on `row.namePattern`.
    const user = userEvent.setup()
    apiState.get.mockResolvedValueOnce(responseWithoutRefiner())
    // The reload after the save returns what was saved.
    apiState.get.mockResolvedValue(baseResponse({ agentModels: { planner: { temperature: 0.4 } } }))

    renderPage()
    await screen.findByText('Agent models')
    expect(screen.queryByRole('button', { name: /^refiner\b/i })).not.toBeInTheDocument()

    // Edit an unrelated row so the save has something to send, and so we can
    // prove the hydration did not clobber work in progress.
    expandAgent('planner')
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.4' } })
    await user.click(screen.getByTestId('planner-save'))

    await waitFor(() => expect(agentHeader('refiner')).toBeInTheDocument())
    expect(screen.queryByText(/Not available yet/i)).not.toBeInTheDocument()
    // The newcomer is seeded like any other row, not left blank.
    expect(agentHeader('refiner')).toHaveTextContent(/gpt-5\.4-mini/i)
    // And the edited row shows what was saved.
    expect((document.getElementById('planner-temperature') as HTMLInputElement).value).toBe('0.4')
  })

  it('keeps an edit through closing and reopening the row, and saves it', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.4' } })
    fireEvent.click(agentHeader('planner'))
    expandAgent('planner')
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    const body = apiState.update.mock.calls[0][0] as { agentModels: Record<string, Record<string, unknown>> }
    // The draft lives in the section, not in the DOM, so closing the row
    // cannot drop the edit.
    expect(body.agentModels.planner.temperature).toBe(0.4)
  })

  it('dropdown options come from the pricing catalog', async () => {
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    const optionTexts = within(listbox)
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
    // First option drops the model picked here, back to the install's default.
    expect(optionTexts[0]).toMatch(/Use this install's default/)
    // The pricing rows we mocked should all appear.
    expect(optionTexts.some((t) => t.includes('openai:gpt-5.4-mini'))).toBe(true)
    expect(optionTexts.some((t) => t.includes('openai:gpt-4o-mini'))).toBe(true)
    expect(optionTexts.some((t) => t.includes('anthropic:claude-3-5-sonnet'))).toBe(true)
    expect(optionTexts.some((t) => t.includes('google:gemini-2.0-flash'))).toBe(true)
  })

  it('pre-fills the dropdown with the resolved value when no doc override', async () => {
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
              agentModels: {
            planner: {
              spec: null,
              source: 'unset',
              model: { spec: 'openai:gpt-5.4-mini', source: 'per-agent-env' },
              temperature: { value: null, source: 'unset' },
            },
            generator: defaultResolvedAgent(),
            healer: defaultResolvedAgent(),
            analyzer: defaultResolvedAgent(),
            auditor: defaultResolvedAgent(),
            scanner: defaultResolvedAgent(),
            proposer: defaultResolvedAgent(),
            refiner: defaultResolvedAgent(),
          },
          defaultRunBudgets: {
            iterationsPerTestCase: { value: null, source: 'unset' },
            iterationsPerScript: { value: null, source: 'unset' },
            iterationsPerHeal: { value: null, source: 'unset' },
          },
          emailTemplates: {
            subjectPrefix: { value: null, source: 'unset' },
            senderName: { value: null, source: 'unset' },
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const trigger = screen.getByLabelText(/planner model/i)
    // The trigger renders the currently-selected option's label.
    expect(trigger.textContent ?? '').toMatch(/openai:gpt-5\.4-mini/)
    // Plainly labeled, with where it comes from said in words under More
    // details rather than an "(inherited)" tag on the label.
    const plannerLabel = document.querySelector('label[for="planner-namePattern"]')
    expect(plannerLabel?.textContent).toBe('Model')
    expect(screen.getByTestId('planner-set-where')).toHaveTextContent(
      "Model: from the install's settings file. Temperature: the supplier's default.",
    )
  })

  it('a picked model waits for the save before it is checked', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner')],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    await screen.findByRole('button', { name: /^Check now$/i })
    const listbox = await openModelPicker('planner')
    pickOption(listbox, 'anthropic:claude-3-5-sonnet')
    // Health and Check now describe the SAVED model, so they wait.
    const pending = screen.getByTestId('health-unsaved')
    expect(pending).toHaveTextContent(/The new model is checked when you press Save/)
    expect(within(pending).getByRole('button', { name: /Check now/i })).toBeDisabled()
    // The summary line leaves the saved model's pill off.
    expect(agentHeader('planner')).toHaveTextContent(/Not saved yet/)
    expect(agentHeader('planner')).not.toHaveTextContent(/Verified/)
  })

  it('a temperature-only edit leaves the health and Check now alone', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner')],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    fireEvent.change(document.getElementById('planner-temperature') as HTMLInputElement, { target: { value: '0.4' } })
    expect(screen.queryByTestId('health-unsaved')).toBeNull()
    expect(await screen.findByRole('button', { name: /^Check now$/i })).toBeEnabled()
  })

  it('includes an orphan option when the resolved model is not in the pricing catalog', async () => {
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
              agentModels: {
            planner: {
              spec: null,
              source: 'unset',
              model: { spec: 'custom:my-private-model-v1', source: 'per-agent-env' },
              temperature: { value: null, source: 'unset' },
            },
            generator: defaultResolvedAgent(),
            healer: defaultResolvedAgent(),
            analyzer: defaultResolvedAgent(),
            auditor: defaultResolvedAgent(),
            scanner: defaultResolvedAgent(),
            proposer: defaultResolvedAgent(),
            refiner: defaultResolvedAgent(),
          },
          defaultRunBudgets: {
            iterationsPerTestCase: { value: null, source: 'unset' },
            iterationsPerScript: { value: null, source: 'unset' },
            iterationsPerHeal: { value: null, source: 'unset' },
          },
          emailTemplates: {
            subjectPrefix: { value: null, source: 'unset' },
            senderName: { value: null, source: 'unset' },
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const trigger = screen.getByLabelText(/planner model/i)
    expect(trigger.textContent ?? '').toMatch(/custom:my-private-model-v1/)
    // Orphan option labeled so the operator knows it's not in the catalog.
    const listbox = await openModelPicker('planner')
    const orphanOption = within(listbox)
      .getAllByRole('option')
      .find((o) => (o.textContent ?? '').includes('custom:my-private-model-v1'))
    expect(orphanOption).toBeDefined()
    expect(orphanOption!.textContent).toMatch(/not in the model catalog/i)
  })

  it('save sends only the dirty rows; pre-filled untouched rows are not persisted', async () => {
    // Pre-fill planner with a resolved-but-no-doc value. Edit only the
    // generator row — the PUT body must contain ONLY generator, not
    // planner.
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
              agentModels: {
            planner: {
              spec: null,
              source: 'unset',
              model: { spec: 'openai:gpt-5.4-mini', source: 'per-agent-env' },
              temperature: { value: null, source: 'unset' },
            },
            generator: defaultResolvedAgent(),
            healer: defaultResolvedAgent(),
            analyzer: defaultResolvedAgent(),
            auditor: defaultResolvedAgent(),
            scanner: defaultResolvedAgent(),
            proposer: defaultResolvedAgent(),
            refiner: defaultResolvedAgent(),
          },
          defaultRunBudgets: {
            iterationsPerTestCase: { value: null, source: 'unset' },
            iterationsPerScript: { value: null, source: 'unset' },
            iterationsPerHeal: { value: null, source: 'unset' },
          },
          emailTemplates: {
            subjectPrefix: { value: null, source: 'unset' },
            senderName: { value: null, source: 'unset' },
          },
        },
      }),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('generator')
    pickOption(listbox, 'anthropic:claude-3-5-sonnet')
    await user.click(screen.getByTestId('generator-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({
      agentModels: {
        generator: { provider: 'anthropic', model: 'claude-3-5-sonnet' },
      },
    })
  })

  it('save splits a selected namePattern on the first colon into provider+model', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    pickOption(listbox, 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({
      agentModels: {
        planner: { provider: 'openai', model: 'gpt-4o-mini' },
      },
    })
  })

  it('temperature input persists a valid value', async () => {
    // Setting temperature dirties the row — the row's pre-filled
    // namePattern also persists at that point (a dirty row means the
    // operator explicitly accepted the visible values). When the
    // pre-filled namePattern has no colon (bare model id, e.g. the
    // hardcoded floor `'gpt-5.4-mini'`), provider is undefined and
    // only `model` lands in the override.
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.3' } })
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    const body = apiState.update.mock.calls[0][0] as { agentModels: Record<string, Record<string, unknown>> }
    expect(body.agentModels.planner.temperature).toBe(0.3)
  })

  it('empty temperature on a dirty row does NOT persist as 0', async () => {
    // Trap: `Number('')` === 0. Without the explicit empty-check the
    // resolver would silently pin every "cleared" temperature to zero.
    // Dirty the row by changing the dropdown, leave temperature empty,
    // and assert the PUT body contains the model selection but NO
    // `temperature` key.
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('auditor')
    pickOption(listbox, 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('auditor-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    const body = apiState.update.mock.calls[0][0] as { agentModels: Record<string, Record<string, unknown>> }
    expect(body.agentModels.auditor.temperature).toBeUndefined()
    expect(body.agentModels.auditor.provider).toBe('openai')
    expect(body.agentModels.auditor.model).toBe('gpt-4o-mini')
  })

  it('rejects an out-of-range temperature inline without sending the PUT', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '2.5' } })
    await user.click(screen.getByTestId('planner-save'))
    // Inline row error, no PUT.
    expect(await screen.findByRole('alert')).toHaveTextContent(/temperature/i)
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('rejects negative temperature inline', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('healer')
    const tempInput = document.getElementById('healer-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '-0.1' } })
    await user.click(screen.getByTestId('healer-save'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/temperature/i)
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('surfaces a PUT failure in-section instead of "Saved"', async () => {
    apiState.update.mockRejectedValueOnce(new Error('forbidden'))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    // Make the row dirty so submit actually issues a PUT.
    const listbox = await openModelPicker('planner')
    pickOption(listbox, 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('planner-save'))
    expect(await screen.findByRole('alert')).toHaveTextContent('forbidden')
    expect(screen.queryByText('Saved.')).toBeNull()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.get.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('AgentModelsPage — searchable dropdown', () => {
  it('opens the popover with a search input focused when the trigger is clicked', async () => {
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const trigger = screen.getByLabelText(/planner model/i)
    // Trigger is collapsed initially.
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    // Popover appears with a focused search input (focus moves via
    // requestAnimationFrame so wait for it to settle).
    const search = await screen.findByPlaceholderText(/search models/i)
    await waitFor(() => expect(search).toBe(document.activeElement))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
  })

  it('nothing around the open list trims it, so it can open past its row', async () => {
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    // jsdom does no layout, so this reads the trim off the class names. A
    // row that trimmed its overflow hid the whole list, which opens below
    // the field and is taller than the rest of the row.
    for (let el = listbox.parentElement; el && el !== document.body; el = el.parentElement) {
      expect(el.classList.contains('overflow-hidden')).toBe(false)
    }
  })

  it('search input filters the visible options case-insensitively', async () => {
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    const search = screen.getByPlaceholderText(/search models/i) as HTMLInputElement
    fireEvent.change(search, { target: { value: 'SONnet' } })
    await waitFor(() => {
      const optionTexts = within(listbox)
        .getAllByRole('option')
        .map((o) => o.textContent ?? '')
      // The sonnet model survives; the others (gpt-*, gemini-*) do not.
      expect(optionTexts.some((t) => t.includes('claude-3-5-sonnet'))).toBe(true)
      expect(optionTexts.some((t) => t.includes('gpt-5.4-mini'))).toBe(false)
      expect(optionTexts.some((t) => t.includes('gemini-2.0-flash'))).toBe(false)
    })
  })

  it('arrow keys move the cursor and Enter selects the active option', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await openModelPicker('planner')
    // Keys go where focus is: the search box, once the picker has opened.
    await waitForLayerFocus(() => screen.queryByRole('dialog'))
    // Only the anthropic option survives the filter; ↓ lands on it.
    await user.keyboard('claude')
    await user.keyboard('{ArrowDown}{Enter}')
    // Enter commits → popover closes, trigger reflects the new value.
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).toBeNull()
    })
    const trigger = screen.getByLabelText(/planner model/i)
    expect(trigger.textContent ?? '').toMatch(/anthropic:claude-3-5-sonnet/)
  })

  it('Escape closes the popover without committing a change', async () => {
    renderPage()
    await screen.findByText('Agent models')
    await openModelPicker('planner')
    const search = screen.getByPlaceholderText(/search models/i)
    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    // The trigger value didn't change — still the resolved default
    // (bare 'gpt-5.4-mini' from defaultResolvedAgent).
    const trigger = screen.getByLabelText(/planner model/i)
    expect(trigger.textContent ?? '').toMatch(/gpt-5\.4-mini/)
  })

  it('renders provider group headers above their options', async () => {
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    // Group headers carry role="presentation" — they're listbox
    // children with the provider key as text content.
    const headers = Array.from(listbox.querySelectorAll('[role="presentation"]'))
      .map((el) => el.textContent?.toLowerCase() ?? '')
      .filter((t) => t.length > 0)
    expect(headers).toContain('openai')
    expect(headers).toContain('anthropic')
    expect(headers).toContain('google')
  })

  it('full picker flow still drives the save body via the new picker', async () => {
    // Smoke: open → search → arrow + Enter → save → PUT body is what
    // we expect. Same contract as the legacy <select>-based test
    // immediately above; covers the path keyboard-only operators take.
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await openModelPicker('healer')
    const search = screen.getByPlaceholderText(/search models/i) as HTMLInputElement
    fireEvent.change(search, { target: { value: 'gpt-4o' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'Enter' })
    await user.click(screen.getByTestId('healer-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({
      agentModels: {
        healer: { provider: 'openai', model: 'gpt-4o-mini' },
      },
    })
  })
})

describe('AgentModelsPage — price-assigned badge', () => {
  it('shows ✓ priced when the agent\'s resolved model has a real rate card', async () => {
    // Pricing catalog contains a properly priced row for the planner's
    // resolved model. Other rows from defaultPricingRows() are also
    // priced (rates > 0, no _unpriced flag).
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
          agentModels: {
            planner: defaultResolvedAgent('openai:gpt-5.4-mini'),
            generator: defaultResolvedAgent('openai:gpt-5.4-mini'),
            healer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            analyzer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            auditor: defaultResolvedAgent('openai:gpt-5.4-mini'),
            scanner: defaultResolvedAgent('openai:gpt-5.4-mini'),
            proposer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            refiner: defaultResolvedAgent('openai:gpt-5.4-mini'),
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) expandAgent(a)
    // Seven agents → seven badges, all priced (proposer joined the
    // cascade alongside planner/generator/healer/analyzer/auditor/scanner).
    expect(screen.getAllByText(/✓ priced/).length).toBe(7)
  })

  it('shows ⚠ unpriced when the resolved model is a discovered placeholder', async () => {
    // Two rows in the catalog — one real, one _unpriced placeholder.
    // Pin planner to the unpriced one; the others stay on the real one.
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:gpt-5.4-mini'),
      { ...(pricingRow('anthropic:claude-3-7-sonnet') as Record<string, unknown>), _unpriced: true, _source: 'discovery' },
    ])
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
          agentModels: {
            planner: defaultResolvedAgent('anthropic:claude-3-7-sonnet'),
            generator: defaultResolvedAgent('openai:gpt-5.4-mini'),
            healer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            analyzer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            auditor: defaultResolvedAgent('openai:gpt-5.4-mini'),
            scanner: defaultResolvedAgent('openai:gpt-5.4-mini'),
            proposer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            refiner: defaultResolvedAgent('openai:gpt-5.4-mini'),
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) expandAgent(a)
    expect(screen.getByText(/⚠ unpriced/)).toBeInTheDocument()
    // Planner pinned to the unpriced model; the other six agents
    // (generator/healer/analyzer/auditor/scanner/proposer) share
    // the priced one.
    expect(screen.getAllByText(/✓ priced/).length).toBe(6)
  })
})

describe('AgentModelsPage — vision-enabled badge', () => {
  it('shows the badge only for a model the catalog marks image-capable', async () => {
    // Catalog: one image-capable model (imageInput true), one
    // text-only. The badge reads the flag off the matched pricing row.
    apiState.pricingList.mockResolvedValue([
      { ...(pricingRow('openai:gpt-5.4-mini') as Record<string, unknown>), imageInput: false },
      { ...(pricingRow('anthropic:claude-haiku-4.5') as Record<string, unknown>), imageInput: true },
    ])
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
          agentModels: {
            planner: defaultResolvedAgent('anthropic:claude-haiku-4.5'),
            generator: defaultResolvedAgent('openai:gpt-5.4-mini'),
            healer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            analyzer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            auditor: defaultResolvedAgent('openai:gpt-5.4-mini'),
            scanner: defaultResolvedAgent('openai:gpt-5.4-mini'),
            proposer: defaultResolvedAgent('openai:gpt-5.4-mini'),
            refiner: defaultResolvedAgent('openai:gpt-5.4-mini'),
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) expandAgent(a)
    // Only the planner (pinned to the image-capable model) shows the
    // badge; the six text-only agents show nothing.
    expect(screen.getAllByText(/vision enabled/).length).toBe(1)
  })

  it('shows no badge when the catalog marks nothing image-capable', async () => {
    // A legacy catalog where the imageInput flag is absent on every row
    // must never render the badge (fail-safe default).
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) expandAgent(a)
    expect(screen.queryByText(/vision enabled/)).not.toBeInTheDocument()
  })
})

describe('AgentModelsPage — curated facet picker', () => {
  it('opens on the Otto Curated shortlist with facet chips; All Models reveals the rest', async () => {
    apiState.pricingList.mockResolvedValue([
      { ...(pricingRow('anthropic:claude-opus-4-7') as Record<string, unknown>), collections: ['otto-curated', 'frontier'] },
      { ...(pricingRow('anthropic:claude-haiku-4-5') as Record<string, unknown>), collections: ['otto-curated'] },
      pricingRow('openrouter:some/obscure-model'), // no collections → not curated
    ])
    // Every agent resolves to a curated model. `resolved.agentModels` from
    // the override replaces baseResponse's default block (spread at ~L149).
    const opus = 'anthropic:claude-opus-4-7'
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
          agentModels: {
            planner: defaultResolvedAgent(opus),
            generator: defaultResolvedAgent(opus),
            healer: defaultResolvedAgent(opus),
            analyzer: defaultResolvedAgent(opus),
            auditor: defaultResolvedAgent(opus),
            scanner: defaultResolvedAgent(opus),
            proposer: defaultResolvedAgent(opus),
            refiner: defaultResolvedAgent(opus),
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')

    // Facet chips present (SearchableSelect appends "All Models"). There is
    // no Vision chip: the agent bar decides whether vision matters.
    expect(screen.getByRole('button', { name: /Otto Curated/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Frontier/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Vision/ })).toBeNull()
    const allModels = screen.getByRole('button', { name: /All Models/ })

    // Curated shortlist on open: curated rows show, the obscure one is
    // hidden, and the "use this install's default" option stays visible.
    const curated = within(listbox).getAllByRole('option').map((o) => o.textContent ?? '')
    expect(curated.some((t) => t.includes('claude-opus-4-7'))).toBe(true)
    expect(curated.some((t) => t.includes('claude-haiku-4-5'))).toBe(true)
    expect(curated.some((t) => t.includes('obscure-model'))).toBe(false)
    expect(curated.some((t) => t.includes("Use this install's default"))).toBe(true)

    // All Models reveals the non-curated model.
    fireEvent.click(allModels)
    await waitFor(() => {
      const all = within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .map((o) => o.textContent ?? '')
      expect(all.some((t) => t.includes('obscure-model'))).toBe(true)
    })
  })
})

describe('AgentModelsPage — cost category chip', () => {
  it('shows the cost-category pill on the picker, not a dollar rate', async () => {
    const opus = 'anthropic:claude-opus-4-7'
    apiState.pricingList.mockResolvedValue([
      { ...(pricingRow(opus) as Record<string, unknown>), costCategory: 'premium' },
    ])
    apiState.get.mockResolvedValue(
      baseResponse({
        resolved: {
          agentModels: {
            planner: defaultResolvedAgent(opus),
            generator: defaultResolvedAgent(opus),
            healer: defaultResolvedAgent(opus),
            analyzer: defaultResolvedAgent(opus),
            auditor: defaultResolvedAgent(opus),
            scanner: defaultResolvedAgent(opus),
            proposer: defaultResolvedAgent(opus),
            refiner: defaultResolvedAgent(opus),
          },
        },
      }),
    )
    renderPage()
    await screen.findByText('Agent models')
    // The relative cost category shows for the resolved model (the word is its
    // own screen-reader text node next to the $ signs)...
    expect(screen.getAllByText('Premium').length).toBeGreaterThan(0)
    // ...and no dollar-per-million rate leaks onto this selection surface.
    expect(screen.queryByText(/\/M/)).not.toBeInTheDocument()
  })

  it('shows each option\'s cost pill inside the dropdown, before any selection', async () => {
    apiState.pricingList.mockResolvedValue([
      { ...(pricingRow('openai:gpt-5.4-mini') as Record<string, unknown>), costCategory: 'low' },
      { ...(pricingRow('anthropic:claude-opus-4-7') as Record<string, unknown>), costCategory: 'premium' },
    ])
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    // The pill rides along as each option's trailing adornment, so the operator
    // compares cost WHILE browsing — no selection required (the regression this
    // fixes: cost used to appear only on the selected-model chip).
    expect(within(listbox).getByText('Low')).toBeInTheDocument()
    expect(within(listbox).getByText('Premium')).toBeInTheDocument()
    // Still no dollar rate in the option rows.
    expect(within(listbox).queryByText(/\/M/)).not.toBeInTheDocument()
  })
})

describe('AgentModelsPage — one suggestion, no slider', () => {
  it('shows no cost-versus-quality slider or second suggestion on any agent', async () => {
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) expandAgent(a)
    expect(screen.queryByLabelText(/cost versus performance/i)).toBeNull()
    expect(screen.queryByText(/Help me choose/i)).toBeNull()
    expect(screen.queryByText(/^Suggested$/i)).toBeNull()
  })
})

describe('AgentModelsPage — what an open agent shows', () => {
  const failing = () =>
    verifyTarget('agent:planner', {
      status: {
        state: 'notWorking', errorClass: 'modelNotFound', errorMessage: 'model not found',
        fixMessage: 'OpenAI doesn\'t offer "gpt-5.4-mini", so the planner won\'t run. Pick another model under Global Admin > AI Models > Assignments.',
        latencyMs: null, observedDimensions: null,
        lastCheckedAt: '2026-06-09T12:00:00Z', lastSuccessAt: null,
        checkedProvider: 'openai', checkedModelId: 'gpt-5.4-mini',
      },
    })

  it('puts the problem first: status, reason and Check now', async () => {
    apiState.verificationList.mockResolvedValue({ anyNotWorking: true, targets: [failing()] })
    renderPage()
    await screen.findByText('Agent models')
    // A failing agent opens itself once its health loads, so wait for that
    // rather than clicking: a click landing just after would close it again.
    const body = await waitFor(() => {
      const el = document.getElementById('planner-settings')
      expect(el).not.toBeNull()
      expect(within(el as HTMLElement).getByTestId('health-problem')).toBeInTheDocument()
      return el as HTMLElement
    })
    // The panel holds one box while open; its first child comes first.
    const first = (body.firstElementChild as HTMLElement).firstElementChild as HTMLElement
    expect(first).toHaveAttribute('data-testid', 'health-problem')
    expect(first).toHaveTextContent(/Not working/)
    expect(first).toHaveTextContent(/Pick another model under Global Admin > AI Models > Assignments/)
    expect(first).toHaveTextContent(/The supplier said: model not found/)
    expect(within(first).getByRole('button', { name: /Check now/i })).toBeInTheDocument()
  })

  it('keeps temperature, where things are set, the key and the model\'s tags under a closed More details', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner', { apiKeyPreview: 'sk-a…Z9k2' })],
    })
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:gpt-5.4-mini', { toolCalling: true }),
      ...defaultPricingRows().slice(1),
    ])
    apiState.get.mockResolvedValue(baseResponse({
      resolved: {
        agentModels: {
          ...(baseResponse() as { resolved: { agentModels: Record<string, unknown> } }).resolved.agentModels,
          planner: defaultResolvedAgent('openai:gpt-5.4-mini'),
        },
      },
    }))
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const more = screen.getByTestId('planner-more-details')
    expect(within(more).getByRole('button', { name: 'More details' })).toHaveAttribute('aria-expanded', 'false')
    expect(within(more).getByLabelText('Temperature')).toBeInTheDocument()
    expect(within(more).getByTestId('planner-set-where')).toBeInTheDocument()
    expect(await within(more).findByText('sk-a…Z9k2')).toBeInTheDocument()
    expect(within(more).getByText(/tool calling/)).toBeInTheDocument()
    // And none of today's jargon anywhere in the open row.
    const body = document.getElementById('planner-settings') as HTMLElement
    expect(body.textContent).not.toMatch(/Resolved|\[DOC\]|\[UNSET\]|\(inherited\)|Provider:model/)
  })

  it('says a model the Deduper inherits is the same as the Planner\'s', async () => {
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('deduper')
    expect(screen.getByTestId('dedupJudge-set-where')).toHaveTextContent("Model: the same as the Planner's.")
  })

  it("doesn't call a Deduper with its own settings-file line inherited, even on the Planner's model", async () => {
    const base = baseResponse() as { resolved: { agentModels: Record<string, unknown> } }
    apiState.get.mockResolvedValue(baseResponse({
      resolved: {
        agentModels: {
          ...base.resolved.agentModels,
          dedupJudge: { ...defaultResolvedAgent(), model: { spec: 'gpt-5.4-mini', source: 'per-agent-env' } },
        },
      },
    }))
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('deduper')
    expect(screen.getByTestId('dedupJudge-set-where')).toHaveTextContent("Model: from the install's settings file.")
  })

  it('says what to do in the intros, without settings jargon', async () => {
    renderPage()
    await screen.findByText('Agent models')
    expect(screen.getByText(/Pick each agent's model and press its Save\. Save checks the model first\./)).toBeInTheDocument()
    expect(screen.getByText(/Open an agent, pick its model, and press/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/env cascade|doc override/)
  })
})

describe('AgentModelsPage — after a save, inheriting agents follow', () => {
  /** The settings read after saving the Planner and the Proposer onto
   * openai:gpt-4o-mini: the Deduper and the Refiner, which have no model of
   * their own, now run that model too. */
  function afterParentsSaved(): unknown {
    const base = baseResponse() as { resolved: { agentModels: Record<string, unknown> } }
    const own = { ...defaultResolvedAgent('openai:gpt-4o-mini'), model: { spec: 'openai:gpt-4o-mini', source: 'app-settings' } }
    return baseResponse({
      agentModels: { planner: { provider: 'openai', model: 'gpt-4o-mini' }, proposer: { provider: 'openai', model: 'gpt-4o-mini' } },
      resolved: { agentModels: { ...base.resolved.agentModels, planner: own, proposer: own, dedupJudge: own, refiner: own } },
    })
  }

  it('shows each inheriting agent on its parent\'s new model, and saves that one later', async () => {
    const user = userEvent.setup()
    apiState.get.mockResolvedValueOnce(baseResponse())
    apiState.get.mockResolvedValue(afterParentsSaved())
    apiState.verify.mockImplementation((id: string) => Promise.resolve({ target: verifyTarget(id) }))
    renderPage()
    await screen.findByText('Agent models')
    pickOption(await openModelPicker('planner'), 'openai:gpt-4o-mini')
    pickOption(await openModelPicker('proposer'), 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('proposer-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))

    // Both inheriting agents now show the model they actually run.
    await waitFor(() => expect(agentHeader('deduper')).toHaveTextContent('openai:gpt-4o-mini'))
    expect(agentHeader('refiner')).toHaveTextContent('openai:gpt-4o-mini')

    // A later edit to one of them writes the model it runs, not the old one.
    expandAgent('deduper')
    fireEvent.change(document.getElementById('dedupJudge-temperature') as HTMLInputElement, { target: { value: '0.2' } })
    await user.click(screen.getByTestId('dedupJudge-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(2))
    const body = apiState.update.mock.calls[1][0] as { agentModels: Record<string, Record<string, unknown>> }
    expect(body.agentModels.dedupJudge).toEqual({ provider: 'openai', model: 'gpt-4o-mini', temperature: 0.2 })
  })
})

describe('AgentModelsPage — clearing the picker', () => {
  function withPlannerPickedHere(): unknown {
    const base = baseResponse() as { resolved: { agentModels: Record<string, unknown> } }
    return baseResponse({
      agentModels: { planner: { provider: 'openai', model: 'gpt-4o-mini' } },
      resolved: {
        agentModels: {
          ...base.resolved.agentModels,
          planner: { ...defaultResolvedAgent('openai:gpt-4o-mini'), model: { spec: 'openai:gpt-4o-mini', source: 'app-settings' } },
        },
      },
    })
  }

  it('is a pending change: health waits, and the save drops the model picked here', async () => {
    const user = userEvent.setup()
    apiState.get.mockResolvedValue(withPlannerPickedHere())
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner', {
        model: 'gpt-4o-mini',
        modelSpec: 'openai:gpt-4o-mini',
        status: { ...(verifyTarget('agent:planner') as { status: Record<string, unknown> }).status, checkedModelId: 'gpt-4o-mini' },
      })],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    await screen.findByRole('button', { name: /^Check now$/i })

    pickOption(await openModelPicker('planner'), "Use this install's default")
    const pending = screen.getByTestId('health-unsaved')
    expect(within(pending).getByRole('button', { name: /Check now/i })).toBeDisabled()
    expect(agentHeader('planner')).toHaveTextContent(/Not saved yet/)
    expect(agentHeader('planner')).toHaveTextContent("this install's default")
    expect(agentHeader('planner')).not.toHaveTextContent('openai:gpt-4o-mini')

    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    // The default it falls back to is checked first.
    expect(apiState.check).toHaveBeenCalledWith('planner', null)
    const body = apiState.update.mock.calls[0][0] as { agentModels: Record<string, unknown> }
    // An entry with no model: the server drops the planner's page setting.
    expect(body.agentModels.planner).toEqual({})
    expect(screen.getByTestId('planner-save-result')).toHaveTextContent(
      "Saved. The planner now uses this install's default model.",
    )
  })

  it('changes nothing for an agent with no model picked here', async () => {
    renderPage()
    await screen.findByText('Agent models')
    pickOption(await openModelPicker('planner'), "Use this install's default")
    expect(screen.queryByTestId('health-unsaved')).toBeNull()
  })
})

describe('AgentModelsPage — checking after a save', () => {
  /** The settings read after the save: the planner moved to another model,
   * and the Deduper, which runs the planner's, moved with it. */
  function afterSave(): unknown {
    const base = baseResponse() as { resolved: { agentModels: Record<string, unknown> } }
    const moved = { ...defaultResolvedAgent('openai:gpt-4o-mini'), model: { spec: 'openai:gpt-4o-mini', source: 'app-settings' } }
    return baseResponse({ resolved: { agentModels: { ...base.resolved.agentModels, planner: moved, dedupJudge: moved } } })
  }

  async function pickAndSave(): Promise<void> {
    renderPage()
    await screen.findByText('Agent models')
    const listbox = await openModelPicker('planner')
    pickOption(listbox, 'openai:gpt-4o-mini')
    fireEvent.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    // A temperature-only edit on another agent, saved on its own, which
    // must check nothing.
    expandAgent('healer')
    fireEvent.change(document.getElementById('healer-temperature') as HTMLInputElement, { target: { value: '0.3' } })
    await waitFor(() => expect(screen.getByTestId('healer-save')).toBeEnabled())
    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(2))
  }

  beforeEach(() => {
    apiState.get.mockResolvedValueOnce(baseResponse())
    apiState.get.mockResolvedValue(afterSave())
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner'), verifyTarget('agent:dedupJudge'), verifyTarget('agent:healer')],
    })
  })

  it('checks each agent whose model changed, inherited ones too, one at a time, and not a temperature-only edit', async () => {
    let finishPlanner: () => void = () => {}
    apiState.verify.mockImplementation((id: string) =>
      id === 'agent:planner'
        ? new Promise((resolve) => { finishPlanner = () => resolve({ target: verifyTarget(id) }) })
        : Promise.resolve({ target: verifyTarget(id) }),
    )
    await pickAndSave()
    await waitFor(() => expect(apiState.verify).toHaveBeenCalledWith('agent:planner'))
    // One at a time: the Deduper waits for the planner's check.
    expect(apiState.verify).toHaveBeenCalledTimes(1)
    finishPlanner()
    await waitFor(() => expect(apiState.verify).toHaveBeenCalledWith('agent:dedupJudge'))
    expect(apiState.verify.mock.calls.map((c) => c[0])).toEqual(['agent:planner', 'agent:dedupJudge'])
  })

  it('a second save while checks run waits its turn, in one queue', async () => {
    const user = userEvent.setup()
    const base = baseResponse() as { resolved: { agentModels: Record<string, unknown> } }
    const moved = { ...defaultResolvedAgent('openai:gpt-4o-mini'), model: { spec: 'openai:gpt-4o-mini', source: 'app-settings' } }
    // First save: the planner (and the Deduper with it). Second: the generator.
    apiState.get.mockReset()
    apiState.get.mockResolvedValueOnce(baseResponse())
    apiState.get.mockResolvedValueOnce(afterSave())
    apiState.get.mockResolvedValue(baseResponse({
      resolved: { agentModels: { ...base.resolved.agentModels, planner: moved, dedupJudge: moved, generator: moved } },
    }))
    let finishPlanner: () => void = () => {}
    apiState.verify.mockImplementation((id: string) =>
      id === 'agent:planner'
        ? new Promise((resolve) => { finishPlanner = () => resolve({ target: verifyTarget(id) }) })
        : Promise.resolve({ target: verifyTarget(id) }),
    )
    renderPage()
    await screen.findByText('Agent models')
    pickOption(await openModelPicker('planner'), 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.verify).toHaveBeenCalledWith('agent:planner'))

    pickOption(await openModelPicker('generator'), 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('generator-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(2))
    // Give a second, unqueued round time to start, then check it didn't.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(apiState.verify).toHaveBeenCalledTimes(1)

    finishPlanner()
    await waitFor(() => expect(apiState.verify).toHaveBeenCalledWith('agent:generator'))
    expect(apiState.verify.mock.calls.map((c) => c[0])).toEqual(['agent:planner', 'agent:dedupJudge', 'agent:generator'])
  })

  it('keeps the save and goes on when one check fails to run', async () => {
    apiState.verify.mockImplementation((id: string) =>
      id === 'agent:planner'
        ? Promise.reject(new Error('The check could not reach the server'))
        : Promise.resolve({ target: verifyTarget(id) }),
    )
    await pickAndSave()
    await waitFor(() => expect(apiState.verify).toHaveBeenCalledWith('agent:dedupJudge'))
    expect(screen.getByTestId('planner-save-result')).toHaveTextContent(/^Saved\./)
    expandAgent('planner')
    expect(await screen.findByText('The check could not reach the server')).toBeInTheDocument()
  })
})

describe('AgentModelsPage — folded-in model health', () => {
  it('joins each agent row to its verification status and shows a Check now button', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner'), verifyTarget('agent:generator')],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    expandAgent('generator')
    // The joined health renders a "Verified" pill + a per-row "Check
    // now" button for each agent that has a verification target.
    // (Working was renamed Verified to match the operator mental
    // model: the pill reports that THIS exact configuration verified.)
    await waitFor(() => {
      expect(screen.getAllByText(/Verified/).length).toBeGreaterThan(0)
    })
    expect(screen.getAllByRole('button', { name: /Check now/i }).length).toBeGreaterThanOrEqual(2)
  })

  it('renders the embedding model as a read-only health row at the bottom', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner'), verifyTarget('embedding')],
    })
    renderPage()
    await screen.findByText('Agent models')
    expect(await screen.findByText(/Embedding model/i)).toBeInTheDocument()
    // Read-only: the embedding row carries no model picker (no combobox
    // labeled "embedding model").
    expect(screen.queryByLabelText(/embedding model/i)).toBeNull()
    expect(screen.getByText(/read-only/i)).toBeInTheDocument()
  })

  it('per-row Check now hits verify() with that target id and splices the result', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner')],
    })
    apiState.verify.mockResolvedValue({
      target: verifyTarget('agent:planner', {
        status: { state: 'notWorking', errorClass: 'auth', errorMessage: 'bad key', fixMessage: 'Check OPENAI_API_KEY — current value rejected by openai.', latencyMs: null, observedDimensions: null, lastCheckedAt: '2026-06-09T13:00:00Z', lastSuccessAt: null, checkedProvider: 'openai', checkedModelId: 'gpt-5.4-mini' },
      }),
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    const checkBtn = await screen.findByRole('button', { name: /Check now/i })
    await user.click(checkBtn)
    await waitFor(() => expect(apiState.verify).toHaveBeenCalledWith('agent:planner'))
    // The spliced-in notWorking status surfaces the plain-language fix.
    expect(await screen.findByText(/Check OPENAI_API_KEY/)).toBeInTheDocument()
  })

  it('shows the masked API key preview on an agent row', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner', { apiKeyPreview: 'sk-a…Z9k2' })],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    expect(await screen.findByText('sk-a…Z9k2')).toBeInTheDocument()
  })

  it('keeps the assignment form usable when the verification fetch fails', async () => {
    apiState.verificationList.mockRejectedValue(new Error('verify service down'))
    renderPage()
    // The form still renders — verification is supporting context, not a
    // gate on configuring models.
    await screen.findByText('Agent models')
    expandAgent('planner')
    expect(screen.getByLabelText(/planner model/i)).toBeInTheDocument()
    expect(screen.getByTestId('planner-save')).toBeEnabled()
  })

  // ── stale-cache downgrades ──────────────────────────────────────
  // The Verified pill is only meaningful when the cached check still
  // matches the live configuration. Two cases force a downgrade to
  // "Not checked yet" regardless of what Mongo says.

  it('downgrades a cached Verified pill to "Not checked yet" when no API key is set', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner', { apiKeyPreview: null, apiKeyEnvUsed: null })],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    // The pill must NOT say Verified — the cached value lies when the
    // key isn't there to call with.
    await waitFor(() => {
      expect(screen.queryByText(/^Verified$/)).toBeNull()
    })
    expect(screen.getAllByText(/Not checked yet/).length).toBeGreaterThan(0)
    expect(screen.getByText(/No key is set for this model's supplier/i)).toBeInTheDocument()
  })

  it('keeps the local embedding row verified with no key and shows it is served locally', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      // Only the embedding target, so the sole "Verified" badge on the page is
      // unambiguously the embedding row's (no agent verification data here).
      targets: [
        verifyTarget('embedding', {
          apiKeyPreview: null,
          apiKeyEnvUsed: null,
          servedLocally: true,
        }),
      ],
    })
    renderPage()
    await screen.findByText(/Embedding model/i)
    // A local model needs no key, so the row shows that instead of "not set",
    // keeps its cached Verified pill, and must NOT warn to set a key.
    expect(await screen.findByText(/not needed \(served locally\)/i)).toBeInTheDocument()
    expect(screen.queryByText(/No key is set/i)).toBeNull()
    expect(screen.getByText(/^Verified$/)).toBeInTheDocument()
  })

  it('downgrades a cached Verified pill when the model selection has changed since the check', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      // Current target model is gpt-5.4-mini; cached check was against
      // a different model — the pill should downgrade until the
      // operator re-runs Check now against the new selection.
      targets: [
        verifyTarget('agent:planner', {
          status: {
            state: 'working',
            errorClass: null,
            errorMessage: null,
            fixMessage: null,
            latencyMs: 12,
            observedDimensions: null,
            lastCheckedAt: '2026-06-09T12:00:00Z',
            lastSuccessAt: '2026-06-09T12:00:00Z',
            checkedProvider: 'openai',
            checkedModelId: 'gpt-4o-mini', // different from target.model
          },
        }),
      ],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    await waitFor(() => {
      expect(screen.queryByText(/^Verified$/)).toBeNull()
    })
    expect(screen.getAllByText(/Not checked yet/).length).toBeGreaterThan(0)
    expect(screen.getByText(/The model changed since its last check/i)).toBeInTheDocument()
  })

  // ── banner ⇔ fix-note parity ────────────────────────────────────
  // The red banner promises "See the fix note under each row", so it must fire
  // only when a row is actually rendering one. Missing-key / model-changed /
  // mid-check rows are downgraded and show no note, so they must not light it.

  it('shows the red banner AND a fix note when a live-key model genuinely fails', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: true,
      targets: [
        verifyTarget('agent:planner', {
          status: {
            state: 'notWorking', errorClass: 'auth', errorMessage: 'bad key',
            fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by openai.',
            latencyMs: null, observedDimensions: null,
            lastCheckedAt: '2026-06-09T12:00:00Z', lastSuccessAt: null,
            checkedProvider: 'openai', checkedModelId: 'gpt-5.4-mini',
          },
        }),
      ],
    })
    renderPage()
    await screen.findByText('Agent models')
    expect(await screen.findByText(/One or more models are not working/i)).toBeInTheDocument()
    // The failing row opens itself one render after the banner shows, so
    // wait for its note rather than reading it at once.
    expect(await screen.findByText(/Check OPENAI_API_KEY/i)).toBeInTheDocument()
  })

  it('shows neither the red banner nor a fix note for a not-working row whose key is missing', async () => {
    // The payload boolean is deliberately true here to prove the page derives
    // its own banner from the effective per-row state, not from the raw flag.
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: true,
      targets: [
        verifyTarget('agent:planner', {
          apiKeyPreview: null, apiKeyEnvUsed: null,
          status: {
            state: 'notWorking', errorClass: 'auth', errorMessage: 'bad key',
            fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by openai.',
            latencyMs: null, observedDimensions: null,
            lastCheckedAt: '2026-06-09T12:00:00Z', lastSuccessAt: null,
            checkedProvider: 'openai', checkedModelId: 'gpt-5.4-mini',
          },
        }),
      ],
    })
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    await waitFor(() => {
      expect(screen.queryByText(/One or more models are not working/i)).toBeNull()
    })
    expect(screen.queryByText(/Check OPENAI_API_KEY/i)).toBeNull()
    expect(screen.getByText(/checked automatically on a schedule/i)).toBeInTheDocument()
    expect(screen.getByText(/No key is set for this model's supplier/i)).toBeInTheDocument()
  })

  it('clears the red banner and hides the fix note while that row is being re-checked', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: true,
      targets: [
        verifyTarget('agent:planner', {
          status: {
            state: 'notWorking', errorClass: 'auth', errorMessage: 'bad key',
            fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by openai.',
            latencyMs: null, observedDimensions: null,
            lastCheckedAt: '2026-06-09T12:00:00Z', lastSuccessAt: null,
            checkedProvider: 'openai', checkedModelId: 'gpt-5.4-mini',
          },
        }),
      ],
    })
    // A verify() that never settles keeps the row in the checking state.
    apiState.verify.mockReturnValue(new Promise(() => {}))
    renderPage()
    await screen.findByText('Agent models')
    // At rest the row genuinely fails: banner red, note visible.
    expect(await screen.findByText(/One or more models are not working/i)).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /Check now/i }))
    // Mid-check the row shows "Checking…", so the banner and note stand down.
    await waitFor(() => {
      expect(screen.queryByText(/One or more models are not working/i)).toBeNull()
    })
    expect(screen.queryByText(/Check OPENAI_API_KEY/i)).toBeNull()
    expect(screen.getAllByText(/Checking…/).length).toBeGreaterThan(0)
  })
})

describe('effectiveModelState', () => {
  const failing = () => ({
    state: 'notWorking', errorClass: 'auth', errorMessage: 'bad key',
    fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by openai.',
    latencyMs: null, observedDimensions: null,
    lastCheckedAt: '2026-06-09T12:00:00Z', lastSuccessAt: null,
    checkedProvider: 'openai', checkedModelId: 'gpt-5.4-mini',
  })
  const row = (overrides: Record<string, unknown> = {}) =>
    verifyTarget('agent:planner', overrides) as Parameters<typeof effectiveModelState>[0]

  it('returns "checking" while a check is in flight, whatever the cache says', () => {
    expect(effectiveModelState(row({ status: failing() }), true)).toBe('checking')
  })

  it('keeps the saved state when the key is present and the model is unchanged', () => {
    expect(effectiveModelState(row())).toBe('working')
    expect(effectiveModelState(row({ status: failing() }))).toBe('notWorking')
  })

  it('downgrades to "notChecked" when no API key is set', () => {
    expect(effectiveModelState(row({ apiKeyPreview: null, status: failing() }))).toBe('notChecked')
  })

  it('downgrades to "notChecked" when the model changed since the check', () => {
    expect(
      effectiveModelState(row({ status: { ...failing(), checkedModelId: 'gpt-4o-mini' } })),
    ).toBe('notChecked')
  })

  it('downgrades to "notChecked" when the provider changed since the check', () => {
    expect(
      effectiveModelState(row({ status: { ...failing(), checkedProvider: 'anthropic' } })),
    ).toBe('notChecked')
  })
})

/**
 * Capability guidance on the picker.
 *
 * Three surfaces telling one story: a chip narrows to models confirmed to fit,
 * badges say what each model can do, and a warning fires only when the operator
 * has walked past both. They must agree, because they read one effective value
 * (`override ?? upstream`) — and the tests below pin that agreement rather than
 * each surface in isolation, since a disagreement between them is the failure
 * an operator would actually notice.
 */
describe('AgentModelsPage — capability guidance', () => {

  /** Render and WAIT for the initial GET to land. Every test here drives the
   * picker, which does not exist until the form has hydrated from the
   * response — without the wait each test asserts against the page skeleton. */

  /** Open the picker and widen to All Models before choosing.
   *
   * The picker opens on `Otto Curated`, which is a short editorial shortlist —
   * so any test choosing a model outside it has to take the same step an
   * operator would. Tests that skipped this were silently asserting against a
   * list that never contained their model. */
  async function openAllModels(agent: string): Promise<HTMLElement> {
    const listbox = await openModelPicker(agent)
    // The chips sit with the list in the picker's popover.
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    return await screen.findByRole('listbox')
  }

  async function renderLoaded(): Promise<void> {
    renderPage()
    await screen.findByText('Agent models')
  }

  /** Catalog with one row of each capability state, so a single fixture can
   * exercise supported / unsupported / unknown without re-stubbing per test. */
  function capabilityRows() {
    return [
      // `collections` matters: SearchableSelect only seeds `defaultFacet` when
      // some option actually carries it, so without a curated row the picker
      // would open on All Models and the "opens on Otto Curated" test would be
      // asserting against a fixture gap rather than the component.
      pricingRow('openai:gpt-5.4-mini', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        maxInputTokens: 400000,
        collections: ['otto-curated'],
      }),
      pricingRow('openai:gpt-4o-mini', { toolCalling: false, toolCallingUpstream: false }),
      // No capability fields at all — the model absent from both upstream
      // sources. Must stay usable.
      pricingRow('anthropic:claude-3-5-sonnet'),
      // Meets the healer's whole bar: tools, reasoning, and 128K+ context.
      pricingRow('google:gemini-2.0-flash', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        maxInputTokens: 1000000,
      }),
    ]
  }

  /** Mirrors the server's table so these tests read like the product rule. */
  const LOOP_BAR = { minContextTokens: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] }
  const REQUIREMENTS = {
    planner: { required: ['toolCalling'], bar: LOOP_BAR },
    generator: { required: ['toolCalling'], bar: LOOP_BAR },
    healer: { required: ['toolCalling'], bar: { minContextTokens: 128_000, needs: ['toolCalling', 'reasoning'] } },
    analyzer: { required: [], bar: { minContextTokens: 64_000, needs: [] } },
    auditor: { required: [], bar: { minContextTokens: 128_000, needs: [] } },
    scanner: { required: [], bar: { minContextTokens: 64_000, needs: [] } },
    proposer: { required: [], bar: { minContextTokens: 128_000, needs: [] } },
  }

  beforeEach(() => {
    apiState.pricingList.mockResolvedValue(capabilityRows())
    apiState.get.mockResolvedValue(baseResponse({ agentCapabilityRequirements: REQUIREMENTS }))
    // Cleared, not just re-stubbed: `mockResolvedValue` leaves call history
    // intact, so a "never called" assertion would see the previous test's call.
    apiState.setCapabilityOverride.mockClear()
    apiState.setCapabilityOverride.mockResolvedValue({})
  })

  it('offers a chip naming the agent whose row is being edited', async () => {
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    expect(within(bar).getByRole('button', { name: /Fits the Healer/i })).toBeInTheDocument()

    // Named per agent, not one generic "Compatible" chip — the picker is
    // already per-agent, and the requirement differs by agent.
    // Close before opening the next: two live popovers means two listboxes,
    // and `findByRole('listbox')` would not know which one to return.
    fireEvent.mouseDown(document.body)
    await waitFor(() => expect(screen.queryAllByRole('listbox')).toHaveLength(0))
    const plannerBox = await openModelPicker('planner')
    const plannerBar = plannerBox.closest('[role=dialog]') as HTMLElement
    expect(within(plannerBar).getByRole('button', { name: /Fits the Planner/i })).toBeInTheDocument()
  })

  it('opens on Otto Curated, not on the new chip', async () => {
    // The new chip is available, not imposed. `aria-pressed` is the assertion
    // rather than styling, because that is what a screen reader announces.
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    expect(within(bar).getByRole('button', { name: /Otto Curated/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(bar).getByRole('button', { name: /Fits the Healer/i })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  it('lists only CONFIRMED models under the chip — unknown is excluded, not condemned', async () => {
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /Fits the Healer/i }))

    await waitFor(() => {
      const text = (screen.getByRole('listbox').textContent ?? '')
      expect(text).toContain('openai:gpt-5.4-mini')
      // Known-unsupported: out.
      expect(text).not.toContain('gpt-4o-mini')
      // Unknown: also out of THIS list — the chip asserts evidence, and we
      // have none for this model. The next two tests prove it stays reachable,
      // which is what stops that exclusion reading as a verdict.
      expect(text).not.toContain('claude-3-5-sonnet')
    })
  })

  it('states in the chip help text that other models are still available', async () => {
    // Without this line a short list reads as "everything else is broken".
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /Fits the Healer/i }))
    await waitFor(() => {
      expect(bar.textContent ?? '').toMatch(/still available under All Models or by searching/i)
    })
  })

  it('keeps an unknown-capability model reachable under All Models', async () => {
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /Fits the Healer/i }))
    await waitFor(() => {
      expect(screen.getByRole('listbox').textContent ?? '').not.toContain('claude-3-5-sonnet')
    })
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    await waitFor(() => {
      expect(screen.getByRole('listbox').textContent ?? '').toContain('claude-3-5-sonnet')
    })
  })

  it('lets search reach a model the active chip filters out', async () => {
    // `SearchableSelect` bypasses the facet on search, so this is a regression
    // test on the new chip rather than new behavior — and it is precisely why
    // the save-time warning has to exist: the chip is not a wall.
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /Fits the Healer/i }))
    const search = within(bar).getByRole('textbox')
    fireEvent.change(search, { target: { value: 'gpt-4o-mini' } })
    await waitFor(() => {
      expect(screen.getByRole('listbox').textContent ?? '').toContain('gpt-4o-mini')
    })
  })

  it('distinguishes all three badge states, including unsupported from unknown', async () => {
    // The whole point of the three-state treatment: positive-only badges would
    // render "can't" and "don't know" identically.
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))

    await waitFor(() => {
      const options = within(screen.getByRole('listbox')).getAllByRole('option')
      const find = (needle: string) =>
        options.find((o) => (o.textContent ?? '').includes(needle))!

      const supported = find('openai:gpt-5.4-mini')
      const unsupported = find('gpt-4o-mini')
      const unknown = find('claude-3-5-sonnet')

      // Supported: badge present, not struck.
      const okBadge = within(supported).getByText(/tool calling/i)
      expect(okBadge.className).not.toMatch(/line-through/)

      // Unsupported: badge present AND struck through — visibly different
      // without hovering or reading code.
      const noBadge = within(unsupported).getByText(/tool calling/i)
      expect(noBadge.className).toMatch(/line-through/)

      // Unknown: nothing at all.
      expect(within(unknown).queryByText(/tool calling/i)).toBeNull()
    })
  })

  it('shows badges on options OUTSIDE the new chip, including the default view', async () => {
    // `Otto Curated` is the view an operator actually opens on and it is not
    // capability-filtered, so it can contain a model the agent cannot use. If
    // badges only rendered inside the new chip, the default view would carry
    // no capability signal at all.
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    await waitFor(() => {
      expect((screen.getByRole('listbox').textContent ?? '')).toMatch(/tool calling/i)
    })
  })

  it('shows context size in readable form, and nothing when unpublished', async () => {
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    await waitFor(() => {
      const options = within(screen.getByRole('listbox')).getAllByRole('option')
      const withCtx = options.find((o) => (o.textContent ?? '').includes('openai:gpt-5.4-mini'))!
      // A readable magnitude, not a raw token count.
      expect(withCtx.textContent ?? '').toMatch(/400K context/)
      // No published size → nothing, never a fabricated zero.
      const without = options.find((o) => (o.textContent ?? '').includes('gpt-4o-mini'))!
      expect(without.textContent ?? '').not.toMatch(/context/i)
    })
  })

  it('distinguishes reasoning that cannot be turned down, without a fourth badge', async () => {
    // This is the signal that matters for a capped agent loop: a
    // model that spends its whole output budget thinking never reaches its tool
    // call. It rides as a MODIFIER on the reasoning badge rather than its own
    // badge, because the strip already carries tool calling / reasoning /
    // vision / cost / context and a seventh item crowds the row.
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:always-thinks', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        reasoningEffortReducible: false,
      }),
      pricingRow('openai:dials-down', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        reasoningEffortReducible: true,
      }),
      // The shape that exposed the bug: an ordinary model that does NOT reason.
      // OpenRouter reports `reasoning_effort` as absent from its parameter
      // list, which lands as a definitive "effort cannot be reduced" — so
      // reading reducibility alone labeled this a reasoning model.
      pricingRow('openai:plain-model', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: false,
        reasoningEffortReducible: false,
      }),
    ])
    await renderLoaded()
    await openAllModels('healer')
    await waitFor(() => {
      const options = within(screen.getByRole('listbox')).getAllByRole('option')
      const alwaysOn = options.find((o) => (o.textContent ?? '').includes('always-thinks'))!
      const reducible = options.find((o) => (o.textContent ?? '').includes('dials-down'))!
      expect(alwaysOn.textContent ?? '').toMatch(/reasoning · always on/i)
      // The reducible one says plain "reasoning" — and crucially NOT the
      // always-on qualifier, or the distinction would be cosmetic.
      expect(reducible.textContent ?? '').toMatch(/reasoning/i)
      expect(reducible.textContent ?? '').not.toMatch(/always on/i)
      // And the model that does not reason carries NO reasoning badge at all —
      // neither the plain one nor the always-on qualifier.
      const plain = options.find((o) => (o.textContent ?? '').includes('plain-model'))!
      expect(plain.textContent ?? '').not.toMatch(/reasoning/i)
    })
  })

  it('never lets always-on reasoning exclude a model or trigger the warning', async () => {
    // Reasoning that can't be turned down is deliberately not part of the bar:
    // a model that reasons at all meets the reasoning need.
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:always-thinks', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        reasoningEffortReducible: false,
        maxInputTokens: 200000,
      }),
    ])
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: /Fits the Healer/i }))
    await waitFor(() => {
      // Still in the confirmed list: it meets every part of the healer's bar.
      expect(screen.getByRole('listbox').textContent ?? '').toContain('always-thinks')
    })
    pickOption(screen.getByRole('listbox'), 'always-thinks')
    await waitFor(() =>
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/always-thinks/),
    )
    expect(screen.queryByTestId('healer-bar-warning')).toBeNull()
  })

  it('keeps a long model name readable alongside its badges', async () => {
    // Rewritten after this shipped broken. The original asserted the label had
    // `truncate` and the badge cluster had `shrink-0` — i.e. that the BADGES
    // were protected — and called that "keeps the name from crowding out its
    // badges". Backwards: the name is what an operator searches by. On a
    // ~400px picker the four badges took ~320px and the name rendered as
    // `o…`, and this test passed the whole time.
    //
    // What it asserts now is the structural guarantee that replaced it: the
    // name owns a full-width line of its own, so it is never in competition
    // with its own metadata, and every badge still renders.
    apiState.pricingList.mockResolvedValue([
      pricingRow('openrouter:some-vendor/an-extremely-long-model-name-v4-preview-20260730', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        reasoningEffortReducible: false,
        maxInputTokens: 262144,
      }),
    ])
    await renderLoaded()
    await openAllModels('healer')
    await waitFor(() => {
      const option = within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .find((o) => (o.textContent ?? '').includes('an-extremely-long-model-name'))!

      // The name element spans the row rather than sharing it with the badges.
      const name = option.querySelector('.w-full.truncate')
      expect(name, 'the model name must own a full-width line').not.toBeNull()
      expect(name!.textContent).toContain('an-extremely-long-model-name')

      // And nothing was dropped to make room.
      expect(option.textContent ?? '').toMatch(/tool calling/i)
      expect(option.textContent ?? '').toMatch(/reasoning · always on/i)
      expect(option.textContent ?? '').toMatch(/262K context/)
    })
  })

  it('warns when the chosen model cannot meet the agent requirement, naming the agent', async () => {
    await renderLoaded()
    const listbox = await openAllModels('healer')
    pickOption(listbox, 'gpt-4o-mini')
    await waitFor(() => {
      const warning = screen.getByText(/can't use tools/i)
      expect(warning.textContent ?? '').toMatch(/healer/i)
      // The consequence, stated correctly: the gate skips the AGENT, it does not
      // abort the run. An earlier draft of this copy said runs "stop before
      // they start", which was simply wrong.
      const box = screen.getByTestId('healer-bar-warning').textContent ?? ''
      expect(box).toMatch(/will be skipped/i)
      expect(box).toMatch(/run will keep going/i)
    })
  })

  it('does not warn for a model that meets the requirement', async () => {
    await renderLoaded()
    const listbox = await openAllModels('healer')
    pickOption(listbox, 'gemini-2.0-flash')
    await waitFor(() => {
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/gemini/)
    })
    expect(screen.queryByText(/can't use tools/i)).toBeNull()
  })

  it('does not warn for an UNKNOWN model — silence is not a verdict', async () => {
    await renderLoaded()
    const listbox = await openAllModels('healer')
    pickOption(listbox, 'claude-3-5-sonnet')
    await waitFor(() => {
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/claude/)
    })
    // No warning, only the softer note saying what we don't know.
    expect(screen.queryByTestId('healer-bar-warning')).toBeNull()
    const note = screen.getByTestId('healer-bar-unknown').textContent ?? ''
    expect(note).toMatch(/don't know how much context/i)
    expect(note).toMatch(/don't know if this model can use tools/i)
  })

  it('warns about a context that is too small, and records NO override for it', async () => {
    // Only a tool-calling miss records the override the run-time gate reads.
    // Context, reasoning and vision only warn.
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:small-window', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        maxInputTokens: 100000,
      }),
    ])
    apiState.update.mockResolvedValue(baseResponse({ agentCapabilityRequirements: REQUIREMENTS }))
    await renderLoaded()
    pickOption(await openAllModels('healer'), 'small-window')
    const warning = await screen.findByTestId('healer-bar-warning')
    expect(warning.textContent ?? '').toMatch(/reads up to 100K of context. The healer needs at least 128K/i)
    expect(warning.textContent ?? '').not.toMatch(/will be skipped/i)
    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalled())
    expect(apiState.setCapabilityOverride).not.toHaveBeenCalled()
  })

  it('warns the generator about a model that cannot read images', async () => {
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:blind', {
        toolCalling: true,
        toolCallingUpstream: true,
        reasoning: true,
        imageInput: false,
        maxInputTokens: 400000,
      }),
    ])
    await renderLoaded()
    pickOption(await openAllModels('generator'), 'blind')
    const warning = await screen.findByTestId('generator-bar-warning')
    expect(warning.textContent ?? '').toMatch(/can't read images/i)
    expect(warning.textContent ?? '').toMatch(/screenshots/i)
  })

  it('stops warning about a model an operator already overrode', async () => {
    // Effective capability is `override ?? upstream`. Reading raw upstream
    // would re-warn about a model the operator has already corrected, and the
    // chip and the warning would disagree.
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:gpt-4o-mini', { toolCalling: true, toolCallingUpstream: false }),
      ...capabilityRows().slice(2),
    ])
    await renderLoaded()
    const listbox = await openAllModels('healer')
    pickOption(listbox, 'gpt-4o-mini')
    await waitFor(() => {
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/gpt-4o-mini/)
    })
    expect(screen.queryByText(/can't use tools/i)).toBeNull()
  })

  it('saves through the warning AND records the override, so the gate honors it', async () => {
    // The criterion this slice turns on: warn, let them proceed, and make the
    // proceeding mean something. Without the override write, the gate would refuse
    // the very model the operator just insisted on.
    apiState.update.mockResolvedValue(baseResponse({ agentCapabilityRequirements: REQUIREMENTS }))
    await renderLoaded()
    const listbox = await openAllModels('healer')
    pickOption(listbox, 'gpt-4o-mini')
    await waitFor(() => expect(screen.getByText(/can't use tools/i)).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() => {
      expect(apiState.setCapabilityOverride).toHaveBeenCalledWith(
        'openai:gpt-4o-mini',
        'toolCalling',
        true,
      )
      // Saving is not blocked — the warning is advisory.
      expect(apiState.update).toHaveBeenCalled()
    })
    const body = apiState.update.mock.calls[0]![0] as { agentModels: Record<string, unknown> }
    expect(body.agentModels.healer).toMatchObject({ model: 'gpt-4o-mini' })
  })

  it('records NO override when the saved model needs none', async () => {
    // The override is an operator assertion, not save-path bookkeeping. Writing
    // one for a model that already satisfies the requirement would litter the
    // catalog with corrections nobody made.
    apiState.update.mockResolvedValue(baseResponse({ agentCapabilityRequirements: REQUIREMENTS }))
    await renderLoaded()
    const listbox = await openAllModels('healer')
    pickOption(listbox, 'gemini-2.0-flash')
    await waitFor(() =>
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/gemini/),
    )
    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalled())
    expect(apiState.setCapabilityOverride).not.toHaveBeenCalled()
  })

  it('takes the requirements from the server, not a frontend constant', async () => {
    // Served, never mirrored. With the map absent (an older backend), the chip
    // must not appear — a frontend copy would keep filtering on a rule the
    // server no longer holds, and the rule decides whether a run spends money.
    apiState.get.mockResolvedValue(baseResponse())
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    expect(within(bar).queryByRole('button', { name: /Fits the Healer/i })).toBeNull()
    // And nothing warns, because nothing is required.
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    pickOption(await screen.findByRole('listbox'), 'gpt-4o-mini')
    await waitFor(() =>
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/gpt-4o-mini/),
    )
    expect(screen.queryByText(/can't use tools/i)).toBeNull()
  })

  it('keeps the tool warning with an older backend that sends no bar', async () => {
    // Mixed versions: `required` but no `bar`. The save path still records the
    // tool-calling override, so the warning must still show before it does.
    const requiredOnly = {
      planner: { required: ['toolCalling'] },
      generator: { required: ['toolCalling'] },
      healer: { required: ['toolCalling'] },
      auditor: { required: [] },
    }
    apiState.get.mockResolvedValue(baseResponse({ agentCapabilityRequirements: requiredOnly }))
    apiState.update.mockResolvedValue(baseResponse({ agentCapabilityRequirements: requiredOnly }))
    await renderLoaded()
    const listbox = await openModelPicker('healer')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    expect(within(bar).getByRole('button', { name: /Fits the Healer/i })).toBeInTheDocument()
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    pickOption(await screen.findByRole('listbox'), 'gpt-4o-mini')
    const warning = await screen.findByTestId('healer-bar-warning')
    expect(warning.textContent ?? '').toMatch(/can't use tools/i)
    // No context floor without a bar, so nothing is said about context.
    expect(warning.textContent ?? '').not.toMatch(/context/i)
    expect(screen.queryByTestId('healer-bar-unknown')?.textContent ?? '').not.toMatch(/context/i)
    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() =>
      expect(apiState.setCapabilityOverride).toHaveBeenCalledWith('openai:gpt-4o-mini', 'toolCalling', true),
    )
  })

  it('gives every agent its own chip, and never warns the auditor about tools', async () => {
    // The auditor's bar is context only, so a model that cannot call tools is
    // a fine choice there: no tool warning, whatever the catalog says.
    await renderLoaded()
    const listbox = await openModelPicker('auditor')
    const bar = listbox.closest('[role=dialog]') as HTMLElement
    expect(within(bar).getByRole('button', { name: /Fits the Auditor/i })).toBeInTheDocument()
    fireEvent.click(within(bar).getByRole('button', { name: /All Models/i }))
    pickOption(await screen.findByRole('listbox'), 'gpt-4o-mini')
    await waitFor(() =>
      expect(screen.getByLabelText(/auditor model/i).textContent ?? '').toMatch(/gpt-4o-mini/),
    )
    expect(screen.queryByText(/can't use tools/i)).toBeNull()
  })
})

/** A planner whose check failed AND carries a fix note — the pairing that makes
 * the page banner promise "See the fix note under each row". The note
 * renders inside the row body, so with collapsing rows the promise is
 * only true if the failing row opens itself. */
function failingPlannerTarget(): unknown {
  return verifyTarget('agent:planner', {
    status: {
      state: 'notWorking',
      errorClass: 'auth',
      errorMessage: 'bad key',
      fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by openai.',
      latencyMs: null,
      observedDimensions: null,
      lastCheckedAt: '2026-06-09T12:00:00Z',
      lastSuccessAt: null,
      checkedProvider: 'openai',
      checkedModelId: 'gpt-5.4-mini',
    },
  })
}

describe('AgentModelsPage — a failing agent opens itself', () => {
  it('opens a row that is already failing when the page loads', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: true,
      targets: [failingPlannerTarget()],
    })
    renderPage()
    await screen.findByText('Agent models')
    await waitFor(() => expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'true'))
    // The banner and the note it points at, both present.
    expect(screen.getByText(/One or more models are not working/i)).toBeInTheDocument()
    expect(await screen.findByText(/Check OPENAI_API_KEY/)).toBeInTheDocument()
    // Only the agent that failed — the rest stay shut.
    expect(agentHeader('healer')).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens a row that starts failing AFTER load', async () => {
    // Healthy at load; failing by the time "Check all now" polls back. The
    // original criterion said "on page load", which would have left this row
    // closed while the banner pointed at a note nobody could see.
    // A flag the test flips, not a call counter: the sub-navigation fetches
    // this same list for its own warning dot, so "the Nth call" is not the
    // page's Nth call and sequencing on it silently tests the wrong thing.
    let modelIsBroken = false
    apiState.verificationList.mockImplementation(() =>
      Promise.resolve(
        modelIsBroken
          ? { anyNotWorking: true, targets: [failingPlannerTarget()] }
          : { anyNotWorking: false, targets: [verifyTarget('agent:planner')] },
      ),
    )
    apiState.runAllNow.mockResolvedValue({ started: true })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await waitFor(() => expect(agentHeader('planner')).toHaveTextContent(/Verified/i))
    expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'false')

    // The model breaks, then the user asks for a re-check.
    modelIsBroken = true
    await user.click(screen.getByRole('button', { name: /Check all now/i }))
    // checkAll polls verification every 1500ms, so allow more than one pass.
    await waitFor(
      () => expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'true'),
      { timeout: 5000 },
    )
    expect(await screen.findByText(/Check OPENAI_API_KEY/)).toBeInTheDocument()
  })

  it('leaves a failing row closed once it has been closed by hand', async () => {
    // Fake timers, because the behavior under test IS the polling: `checkAll`
    // reloads verification every 1500ms, six times. Sleeping through that for
    // real cost the suite nine seconds and made the assertion depend on how
    // loaded the machine was.
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: true,
      targets: [failingPlannerTarget()],
    })
    apiState.runAllNow.mockResolvedValue({ started: true })
    renderPage()
    // Real timers through the mount: the page's initial loads settle on
    // promises that Testing Library's own waiting has to see resolve, and
    // faking time from the start deadlocks that.
    await screen.findByText('Agent models')
    await waitFor(() => expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'true'))

    fireEvent.click(agentHeader('planner'))
    expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'false')

    // Fake time only for the window under test. `checkAll` reloads
    // verification every 1500ms, six times, each pass reporting the same
    // failure. A rule that asserted "every failing agent is open" would reopen
    // this row on every one of them and fight the user; opening only on ENTRY
    // into failure does not. Faked so the suite does not spend nine real
    // seconds proving it, and so the result does not depend on machine load.
    vi.useFakeTimers()
    try {
      const pollsBefore = apiState.verificationList.mock.calls.length
      fireEvent.click(screen.getByRole('button', { name: /Check all now/i }))
      await vi.advanceTimersByTimeAsync(5000)
      // Assert the polls actually landed, so a change that stopped them
      // running could not make this pass by doing nothing at all.
      expect(apiState.verificationList.mock.calls.length).toBeGreaterThan(pollsBefore + 1)
      expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'false')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AgentModelsPage — what a closed row says about health', () => {
  it('shows no status at all when there is no check result', async () => {
    // The default mock is an empty target list — also what a soft-failed
    // verification fetch leaves behind. `ModelHealth` renders nothing at all in
    // that case, and the header copies that contract rather than inventing a
    // fifth state to fill the gap.
    renderPage()
    await screen.findByText('Agent models')
    const header = agentHeader('planner')
    expect(header).not.toHaveTextContent(/Verified/i)
    expect(header).not.toHaveTextContent(/Not checked yet/i)
    expect(header).not.toHaveTextContent(/Not working/i)
  })

  it('shows the health pill once the check result arrives', async () => {
    apiState.verificationList.mockResolvedValue({
      anyNotWorking: false,
      targets: [verifyTarget('agent:planner')],
    })
    renderPage()
    await screen.findByText('Agent models')
    await waitFor(() => expect(agentHeader('planner')).toHaveTextContent(/Verified/i))
    // An agent with no target of its own still shows none.
    expect(agentHeader('healer')).not.toHaveTextContent(/Verified/i)
  })
})

/**
 * With the origin policy on, a model outside the catalog cannot be used.
 *
 * The catalog is what the picker offers, so a purged model must not come back
 * through the orphan fallback — the synthetic option that normally keeps an
 * assigned-but-uncataloged model visible.
 *
 * Hiding that option is only half of it. The draft still holds the old spec,
 * so editing just the temperature marks the row dirty and writes the removed
 * model straight back. The save is refused instead.
 */
describe('AgentModelsPage — origin policy in force', () => {
  const OFF_CATALOG = 'openrouter:deepseek/deepseek-v4-pro'

  function pinPlannerOffCatalog(extra: Record<string, unknown> = {}) {
    return baseResponse({
      originPolicyActive: true,
      agentModels: { planner: { model: OFF_CATALOG } },
      ...extra,
    })
  }

  it('offers no option for a model that is no longer in the catalog', async () => {
    apiState.get.mockResolvedValue(pinPlannerOffCatalog())
    renderPage()
    await screen.findByText('Agent models')

    const listbox = await openModelPicker('planner')
    const texts = within(listbox).getAllByRole('option').map(o => o.textContent ?? '')
    expect(texts.some(t => t.includes(OFF_CATALOG))).toBe(false)
    // The catalog models are still all there.
    expect(texts.some(t => t.includes('openai:gpt-5.4-mini'))).toBe(true)
  })

  it('still offers the orphan option when no policy is set', async () => {
    // The fallback exists so nobody is forced to switch models because the
    // catalog has not caught up. Only the policy turns it off.
    apiState.get.mockResolvedValue(
      baseResponse({ agentModels: { planner: { model: OFF_CATALOG } } }),
    )
    renderPage()
    await screen.findByText('Agent models')

    const listbox = await openModelPicker('planner')
    const texts = within(listbox).getAllByRole('option').map(o => o.textContent ?? '')
    expect(texts.some(t => t.includes(OFF_CATALOG))).toBe(true)
  })

  it('refuses to save a row still pointing at a removed model, even from a temperature edit', async () => {
    const user = userEvent.setup()
    apiState.get.mockResolvedValue(pinPlannerOffCatalog())
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')

    // Touch ONLY the temperature. Without the guard this marks the row dirty
    // and writes the removed model back alongside it.
    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.3' } })
    await user.click(screen.getByTestId('planner-save'))

    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer available/i)
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('saves once a catalog model is chosen', async () => {
    const user = userEvent.setup()
    apiState.get.mockResolvedValue(pinPlannerOffCatalog())
    renderPage()
    await screen.findByText('Agent models')

    const listbox = await openModelPicker('planner')
    pickOption(listbox, 'openai:gpt-5.4-mini')
    await user.click(screen.getByTestId('planner-save'))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    const body = apiState.update.mock.calls[0][0] as { agentModels: Record<string, { model?: string }> }
    expect(body.agentModels.planner.model).toBe('gpt-5.4-mini')
  })

  it('leaves an agent on a catalog model alone', async () => {
    const user = userEvent.setup()
    apiState.get.mockResolvedValue(
      baseResponse({ originPolicyActive: true, agentModels: { planner: { model: 'openai:gpt-5.4-mini' } } }),
    )
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')

    const tempInput = document.getElementById('planner-temperature') as HTMLInputElement
    fireEvent.change(tempInput, { target: { value: '0.3' } })
    await user.click(screen.getByTestId('planner-save'))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
  })
})

describe('AgentModelsPage — only models this install can use', () => {
  const today = new Date().toISOString()
  function supplier(id: string, name: string, state: string, extra: Record<string, unknown> = {}) {
    return { supplier: id, name, state, listedCount: 0, keySetting: `MODEL_API_KEY_${id.toUpperCase()}`, ...extra }
  }
  /** OttoCloud ready, OpenAI's key rejected, the others with no key: the
   * install from the mockup. */
  function catalog() {
    return {
      rows: [
        pricingRow('ottocloud:anthropic/claude-haiku-4-5'),
        { ...(pricingRow('openai:gpt-5.4-mini') as object), available: false, unavailableReason: 'keyRejected' },
        { ...(pricingRow('openrouter:openai/gpt-5.6-luna') as object), available: false, unavailableReason: 'noKey' },
      ],
      retired: [],
      suppliers: [
        supplier('ottocloud', 'OttoCloud', 'ready', { listedCount: 396, listedAt: today, listingJobId: 'ottocloudPricingRefresh', keySetting: 'MODEL_API_KEY_OTTOCLOUD' }),
        supplier('openai', 'OpenAI', 'keyRejected', { listingJobId: 'openaiModelList' }),
        supplier('openrouter', 'OpenRouter', 'noKey', { listingJobId: 'openrouterPricingRefresh' }),
        supplier('anthropic', 'Anthropic', 'noKey'),
        supplier('google', 'Google', 'noKey'),
      ],
    }
  }

  it('points to the suppliers card on the Model catalog instead of showing it', async () => {
    apiState.pricingList.mockResolvedValue(catalog())
    renderPage()
    const line = await screen.findByTestId('model-sources-link')
    expect(line.textContent).toMatch(/Only models your set-up suppliers offer can be picked/)
    expect(within(line).getByRole('link', { name: 'See where models come from' })).toHaveAttribute('href', '/admin/models/catalog')
    expect(screen.queryByText('Where models come from')).not.toBeInTheDocument()
  })

  it('offers only available models, and says which suppliers are left out', async () => {
    apiState.pricingList.mockResolvedValue(catalog())
    renderPage()
    await screen.findByText('Agent models')

    const listbox = await openModelPicker('generator')
    fireEvent.click(within(listbox.closest('[role=dialog]') as HTMLElement).getByRole('button', { name: /All Models/i }))

    const labels = within(listbox).getAllByRole('option').map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('ottocloud:anthropic/claude-haiku-4-5'))).toBe(true)
    expect(labels.some((t) => t.includes('openrouter:openai/gpt-5.6-luna'))).toBe(false)
    expect(screen.getByText(/Not shown: OpenAI had its key rejected, and OpenRouter, Anthropic and Google have no key/)).toBeInTheDocument()
  })

  it('marks an agent whose saved model is no longer available, in its header and its open row', async () => {
    apiState.pricingList.mockResolvedValue(catalog())
    apiState.get.mockResolvedValue(baseResponse({
      agentModels: { planner: { provider: 'openrouter', model: 'openai/gpt-5.6-luna' } },
    }))
    renderPage()
    await screen.findByText('Agent models')

    expect(within(agentHeader('planner')).getByText('No longer available')).toBeInTheDocument()
    expandAgent('planner')
    expect(screen.getByText('No longer available. Pick another model.')).toBeInTheDocument()
    expect(screen.getByText(/OpenRouter has no key on this install/)).toBeInTheDocument()
  })

  it('marks a saved model the catalog has retired, from the server answer for that agent', async () => {
    apiState.pricingList.mockResolvedValue(catalog())
    const base = baseResponse({
      agentModels: { planner: { provider: 'ottocloud', model: 'openai/gpt-4-old' } },
    }) as { resolved: { agentModels: Record<string, { model: Record<string, unknown> }> } }
    base.resolved.agentModels.planner!.model = {
      spec: 'ottocloud:openai/gpt-4-old', source: 'app-settings', unavailableReason: 'notListed',
    }
    apiState.get.mockResolvedValue(base)
    renderPage()
    await screen.findByText('Agent models')

    expect(within(agentHeader('planner')).getByText('No longer available')).toBeInTheDocument()
  })
})

/**
 * Arriving from the model catalog's "Assign to": the agent's row opens with the
 * model filled in as an unsaved change. Nothing is saved until the operator
 * presses Save.
 */
describe('AgentModelsPage — picked from the model catalog', () => {
  function renderFrom(search: string) {
    return render(
      <MemoryRouter initialEntries={[`/admin/models/assignment${search}`]}>
        <AgentModelsPage />
      </MemoryRouter>,
    )
  }

  beforeEach(() => {
    apiState.pricingList.mockResolvedValue([
      pricingRow('openai:gpt-5.4-mini', { toolCalling: true, toolCallingUpstream: true }),
      pricingRow('openai:gpt-4o-mini', { toolCalling: true, toolCallingUpstream: true }),
    ])
  })

  it('opens the agent with the model filled in and unsaved, saying where it came from', async () => {
    renderFrom('?agent=healer&model=openai%3Agpt-4o-mini')
    await screen.findByText('Agent models')
    await waitFor(() =>
      expect(screen.getByLabelText(/healer model/i).textContent ?? '').toMatch(/gpt-4o-mini/),
    )
    const note = screen.getByTestId('healer-from-catalog').textContent ?? ''
    expect(note).toMatch(/Picked from the model catalog/)
    expect(note).toMatch(/It was gpt-5\.4-mini/)
    expect(screen.getAllByText('Not saved yet').length).toBeGreaterThan(0)
    // Filling in is not saving.
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('saves only when the operator presses Save, then drops the note', async () => {
    apiState.update.mockResolvedValue(baseResponse())
    renderFrom('?agent=healer&model=openai%3Agpt-4o-mini')
    await screen.findByTestId('healer-from-catalog')
    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalled())
    const body = apiState.update.mock.calls[0]![0] as { agentModels: Record<string, unknown> }
    expect(body.agentModels.healer).toMatchObject({ model: 'gpt-4o-mini' })
    await waitFor(() => expect(screen.queryByTestId('healer-from-catalog')).toBeNull())
  })

  it('ignores an agent it does not know', async () => {
    renderFrom('?agent=nobody&model=openai%3Agpt-4o-mini')
    await screen.findByText('Agent models')
    expect(screen.queryAllByText('Not saved yet')).toHaveLength(0)
  })

  it('offers a copy button beside each agent model', async () => {
    renderFrom('')
    await screen.findByText('Agent models')
    expect(screen.getByRole('button', { name: "Copy the Healer's model name" })).toBeInTheDocument()
  })
})

/** OttoCloud's recommendations, asked on a press and applied
 * through each agent's Save. */
describe('AgentModelsPage — Show recommendations', () => {
  function supplier(id: string, name: string, state: string) {
    return { supplier: id, name, state, listedCount: 1, keySetting: `MODEL_API_KEY_${id.toUpperCase()}` }
  }
  /** The default catalog, on an install with OttoCloud set up. */
  function withOttoCloud() {
    apiState.pricingList.mockResolvedValue({
      rows: defaultPricingRows(),
      retired: [],
      suppliers: [supplier('ottocloud', 'OttoCloud', 'ready'), supplier('openai', 'OpenAI', 'ready')],
    })
  }
  const ANSWER = {
    kind: 'answered',
    recommendations: {
      planner: { status: 'recommended', model: 'openai:gpt-4o-mini', basis: 'seeded', runs: 0 },
      proposer: { status: 'recommended', model: 'openai:gpt-4o-mini', basis: 'community', runs: 412 },
      // The agents use the bare `gpt-5.4-mini`, the same model.
      generator: { status: 'recommended', model: 'openai:gpt-5.4-mini', basis: 'seeded', runs: 0 },
      healer: { status: 'none' },
      analyzer: { status: 'unavailable' },
    },
  }

  async function openList(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole('button', { name: /Show recommendations/i }))
    const list = await screen.findByTestId('recommendations')
    await within(list).findByText(/Selected ones differ/)
    return list
  }

  /** The planner failing its check. Call before rendering, then wait for
   * `plannerFailingShown` before opening the list, which reads the check
   * at the press. */
  function withFailingPlanner(): void {
    apiState.verificationList.mockResolvedValue({ anyNotWorking: true, targets: [failingPlannerTarget()] })
  }
  async function plannerFailingShown(): Promise<void> {
    await waitFor(() => expect(agentHeader('planner')).toHaveAttribute('aria-expanded', 'true'))
  }

  /** A row Apply didn't save keeps the lines it opened with. */
  function expectPlannerUnchanged(): void {
    const planner = screen.getByTestId('planner-recommendation')
    expect(planner).toHaveTextContent(/Now\s*gpt-5\.4-mini\s*Not working/)
    expect(planner).toHaveTextContent(/Recommended\s*openai:gpt-4o-mini/)
    expect(planner).not.toHaveTextContent('Before')
  }

  it('asks nothing on open, and shows no button without OttoCloud', async () => {
    renderPage()
    await screen.findByText('Agent models')
    for (const a of ALL_AGENTS) expandAgent(a)
    expect(screen.queryByRole('button', { name: /Show recommendations/i })).toBeNull()
    expect(screen.queryByText(/★ Recommended/)).toBeNull()
    expect(apiState.recommendations).not.toHaveBeenCalled()
  })

  it('shows the button with OttoCloud, still asking nothing until it is pressed', async () => {
    withOttoCloud()
    renderPage()
    expect(await screen.findByRole('button', { name: /Show recommendations/i })).toBeInTheDocument()
    expect(apiState.recommendations).not.toHaveBeenCalled()
  })

  it("lists each agent's pick beside what it uses now, ticking the ones that differ", async () => {
    withOttoCloud()
    apiState.recommendations.mockResolvedValue(ANSWER)
    renderPage()
    await openList()
    expect(apiState.recommendations).toHaveBeenCalledTimes(1)

    const planner = screen.getByTestId('planner-recommendation')
    expect(planner).toHaveTextContent(/Now\s*gpt-5\.4-mini/)
    expect(planner).toHaveTextContent(/Recommended\s*openai:gpt-4o-mini/)
    expect(planner).toHaveTextContent('Lab-tested')
    // Where the recommendation comes from is a tag: a plain span, nothing to press.
    expect(within(planner).getByText('Lab-tested').tagName).toBe('SPAN')
    expect(within(planner).getByRole('checkbox')).toBeChecked()
    expect(screen.getByTestId('proposer-recommendation')).toHaveTextContent('From 412 community shared runs')

    expect(screen.getByTestId('generator-recommendation')).toHaveTextContent('Already the recommended model.')
    expect(screen.getByTestId('healer-recommendation')).toHaveTextContent('OttoCloud has no recommendation for this agent.')
    expect(screen.getByTestId('analyzer-recommendation')).toHaveTextContent(
      "Couldn't get a recommendation for this agent just now.",
    )
    for (const a of ['generator', 'healer', 'analyzer']) {
      expect(within(screen.getByTestId(`${a}-recommendation`)).queryByRole('checkbox')).toBeNull()
    }
    expect(screen.getByRole('button', { name: 'Apply 2 recommendations' })).toBeEnabled()
  })

  it('says "run", not "runs", for a pick from one shared run', async () => {
    withOttoCloud()
    apiState.recommendations.mockResolvedValue({
      ...ANSWER,
      recommendations: {
        ...ANSWER.recommendations,
        proposer: { status: 'recommended', model: 'openai:gpt-4o-mini', basis: 'community', runs: 1 },
      },
    })
    renderPage()
    await openList()
    const proposer = screen.getByTestId('proposer-recommendation')
    expect(proposer).toHaveTextContent('From 1 community shared run')
    expect(proposer).not.toHaveTextContent('shared runs')
  })

  it('applies only the ticked agents, through their Save, keeping the saved temperature', async () => {
    withOttoCloud()
    withFailingPlanner()
    apiState.get.mockResolvedValue(baseResponse({ agentModels: { planner: { temperature: 0.3 } } }))
    apiState.recommendations.mockResolvedValue(ANSWER)
    renderPage()
    await plannerFailingShown()
    await openList()
    expect(screen.getByTestId('planner-recommendation')).toHaveTextContent(/Now\s*gpt-5\.4-mini\s*Not working/)
    fireEvent.click(within(screen.getByTestId('proposer-recommendation')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 recommendation' }))

    expect(await screen.findByTestId('planner-recommendation-result')).toHaveTextContent('Saved and working.')
    // Saved, so the old model reads Before, without its badge, and the
    // recommended one reads Now. The unticked proposer keeps its lines.
    const planner = screen.getByTestId('planner-recommendation')
    expect(planner).toHaveTextContent(/Before\s*gpt-5\.4-mini\s*Now\s*openai:gpt-4o-mini/)
    expect(planner).not.toHaveTextContent('Not working')
    expect(planner).not.toHaveTextContent('Recommended')
    const proposer = screen.getByTestId('proposer-recommendation')
    expect(proposer).toHaveTextContent(/Now\s*gpt-5\.4-mini/)
    expect(proposer).toHaveTextContent(/Recommended\s*openai:gpt-4o-mini/)
    expect(apiState.check).toHaveBeenCalledTimes(1)
    expect(apiState.check).toHaveBeenCalledWith('planner', 'openai:gpt-4o-mini')
    expect(apiState.update).toHaveBeenCalledWith({
      agentModels: { planner: { provider: 'openai', model: 'gpt-4o-mini', temperature: 0.3 } },
    })
    expect(screen.queryByTestId('proposer-recommendation-result')).toBeNull()
    // Saving asks OttoCloud nothing more.
    expect(apiState.recommendations).toHaveBeenCalledTimes(1)
  })

  it("does not save a pick that fails its check, and says why", async () => {
    withOttoCloud()
    withFailingPlanner()
    apiState.recommendations.mockResolvedValue(ANSWER)
    apiState.check.mockImplementation(async (_agent: string, model: string | null) => ({
      outcome: 'fails',
      model,
      errorClass: 'model',
      errorMessage: 'no such model',
      fixMessage: 'OpenAI does not offer this model to your key.',
    }))
    renderPage()
    await plannerFailingShown()
    await openList()
    fireEvent.click(within(screen.getByTestId('proposer-recommendation')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 recommendation' }))

    expect(await screen.findByTestId('planner-recommendation-result')).toHaveTextContent(
      'Not saved. OpenAI does not offer this model to your key.',
    )
    expect(apiState.update).not.toHaveBeenCalled()
    expectPlannerUnchanged()
  })

  it("keeps a pick's lines when the settings write is turned down", async () => {
    withOttoCloud()
    withFailingPlanner()
    apiState.recommendations.mockResolvedValue(ANSWER)
    apiState.update.mockRejectedValue(new Error('The server refused the change.'))
    renderPage()
    await plannerFailingShown()
    await openList()
    fireEvent.click(within(screen.getByTestId('proposer-recommendation')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 recommendation' }))

    expect(await screen.findByTestId('planner-recommendation-result')).toHaveTextContent(
      'Not saved. The server refused the change.',
    )
    expect(apiState.update).toHaveBeenCalledTimes(1)
    expectPlannerUnchanged()
  })

  it("saves a pick whose supplier can't be reached, and says it wasn't checked", async () => {
    withOttoCloud()
    apiState.recommendations.mockResolvedValue(ANSWER)
    apiState.check.mockImplementation(async (_agent: string, model: string | null) => ({
      outcome: 'unreachable',
      model,
      errorMessage: 'timed out',
    }))
    renderPage()
    await openList()
    fireEvent.click(within(screen.getByTestId('proposer-recommendation')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 recommendation' }))

    expect(await screen.findByTestId('planner-recommendation-result')).toHaveTextContent(
      "Saved, but OpenAI couldn't be reached to check it.",
    )
    expect(apiState.update).toHaveBeenCalledTimes(1)
    // Saved, though not checked: still a save, so the lines switch.
    expect(screen.getByTestId('planner-recommendation')).toHaveTextContent(
      /Before\s*gpt-5\.4-mini\s*Now\s*openai:gpt-4o-mini/,
    )
  })

  it("asks for the organization of the user's default workspace, with no workspace provider above /admin", async () => {
    withOttoCloud()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Show recommendations/i }))
    await waitFor(() => expect(apiState.recommendations).toHaveBeenCalledWith('org-default'))
  })

  it('asks for the organization of the workspace this tab last used', async () => {
    const { setActiveWorkspaceId } = await import('@/lib/workspace')
    setActiveWorkspaceId('ws-7')
    try {
      withOttoCloud()
      renderPage()
      fireEvent.click(await screen.findByRole('button', { name: /Show recommendations/i }))
      await waitFor(() => expect(apiState.recommendations).toHaveBeenCalledWith('org-of-ws-7'))
      expect(apiState.workspaceById).toHaveBeenCalledWith('ws-7')
    } finally {
      setActiveWorkspaceId('')
    }
  })

  it("says so when OttoCloud didn't answer", async () => {
    withOttoCloud()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Show recommendations/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "OttoCloud didn't answer, so there are no recommendations right now. Nothing was changed. Try again in a moment.",
    )
  })

  it('says so when the organization has no OttoCloud account', async () => {
    withOttoCloud()
    apiState.recommendations.mockResolvedValue({ kind: 'noAccount' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Show recommendations/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This organization has no OttoCloud account linked, so OttoCloud can't recommend models for it. Nothing was changed.",
    )
  })

  it('keeps the list closed when an answer arrives after Close', async () => {
    withOttoCloud()
    let answer: (v: unknown) => void = () => {}
    apiState.recommendations.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Show recommendations/i }))
    const list = await screen.findByTestId('recommendations')
    expect(list).toHaveTextContent('Asking OttoCloud')
    fireEvent.click(within(list).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(apiState.recommendations).toHaveBeenCalled())
    answer(ANSWER)
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('recommendations')).toBeNull()
  })

  it("holds Apply while an agent's own Save is running", async () => {
    withOttoCloud()
    apiState.recommendations.mockResolvedValue(ANSWER)
    let finishCheck: (v: unknown) => void = () => {}
    apiState.check.mockReturnValue(new Promise((resolve) => { finishCheck = resolve }))
    renderPage()
    await openList()
    pickOption(await openModelPicker('healer'), 'openai:gpt-4o-mini')
    fireEvent.click(screen.getByTestId('healer-save'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply 2 recommendations' })).toBeDisabled())
    finishCheck({ outcome: 'works', model: 'openai:gpt-4o-mini' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply 2 recommendations' })).toBeEnabled())
  })

  it('closes the list', async () => {
    withOttoCloud()
    apiState.recommendations.mockResolvedValue(ANSWER)
    renderPage()
    const list = await openList()
    fireEvent.click(within(list).getByRole('button', { name: 'Close' }))
    expect(screen.queryByTestId('recommendations')).toBeNull()
  })
})

/** Each agent has its own Save, which checks the model first. */
describe('AgentModelsPage — each agent saves on its own', () => {
  async function typeInPicker(agent: string, text: string): Promise<void> {
    await openModelPicker(agent)
    fireEvent.change(screen.getByPlaceholderText(/search models/i), { target: { value: text } })
  }

  it('has a Save in each open agent and none at the bottom of the page', async () => {
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('planner')
    expandAgent('healer')
    expect(screen.getByTestId('planner-save')).toBeInTheDocument()
    expect(screen.getByTestId('healer-save')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Save agent models/i })).toBeNull()
  })

  it('saves typed text that names one model, with no Enter', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await typeInPicker('planner', '4o-mini')
    expect(screen.getByTestId('search-hint')).toHaveTextContent(
      'Matches one model. Save uses it; no need to press Enter.',
    )
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.check).toHaveBeenCalledWith('planner', 'openai:gpt-4o-mini')
    expect(apiState.update).toHaveBeenCalledWith({
      agentModels: { planner: { provider: 'openai', model: 'gpt-4o-mini' } },
    })
    expect(screen.getByTestId('planner-save-result')).toHaveTextContent(
      'Saved. The planner will use this model on its next run.',
    )
  })

  it('holds Save and says to pick one when the typed text matches several models', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await typeInPicker('planner', 'mini')
    await user.click(screen.getByTestId('planner-save'))
    expect(await screen.findByTestId('planner-save-result')).toHaveTextContent(
      /"mini" matches \d+ models\. Pick one from the list\./,
    )
    expect(screen.getByTestId('planner-save')).toBeDisabled()
    expect(apiState.check).not.toHaveBeenCalled()
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('says so when the typed text matches no model', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await typeInPicker('planner', 'zzz-nothing')
    await user.click(screen.getByTestId('planner-save'))
    expect(await screen.findByTestId('planner-save-result')).toHaveTextContent(
      '"zzz-nothing" matches no model. Pick one from the list.',
    )
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('saves nothing when the model fails its check, and says why', async () => {
    apiState.check.mockResolvedValue({
      outcome: 'fails',
      model: 'openai:gpt-4o-mini',
      errorClass: 'modelNotFound',
      errorMessage: 'model not found',
      fixMessage: "OpenAI doesn't offer this model, so the planner won't run.",
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    pickOption(await openModelPicker('planner'), 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('planner-save'))
    expect(await screen.findByText(/^Not saved\./)).toHaveTextContent(
      "Not saved. OpenAI doesn't offer this model, so the planner won't run.",
    )
    expect(apiState.update).not.toHaveBeenCalled()
    expect(agentHeader('planner')).toHaveTextContent(/Not saved yet/)
  })

  it('saves when the supplier cannot be reached, without checking it again afterwards', async () => {
    apiState.check.mockResolvedValue({ outcome: 'unreachable', model: 'openai:gpt-4o-mini', errorMessage: 'fetch failed' })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    pickOption(await openModelPicker('planner'), 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('planner-save-result')).toHaveTextContent(
      /couldn't be reached to check it\. Press Check now later\./,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(apiState.verify).not.toHaveBeenCalled()
  })

  /** Type in the planner's picker, then Tab on until focus reaches its Save:
   * out through the filter chips (which leaves the picker and puts focus on
   * its button) and on through the row. Keys only, as a keyboard user goes. */
  async function typeThenTabToSave(user: ReturnType<typeof userEvent.setup>, text: string): Promise<HTMLElement> {
    await openModelPicker('planner')
    await waitForLayerFocus(() => screen.queryByRole('dialog'))
    await user.keyboard(text)
    const save = screen.getByTestId('planner-save')
    for (let i = 0; i < 15 && document.activeElement !== save; i++) await user.tab()
    expect(save).toHaveFocus()
    return save
  }

  it('saves typed text with the keyboard alone, tabbing out of the picker to Save', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await typeThenTabToSave(user, '4o-mini')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.check).toHaveBeenCalledWith('planner', 'openai:gpt-4o-mini')
  })

  it('holds a keyboard Save when the typed text matches several models', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    // The Save is held, so it can't take focus by Tab; tab out of the picker
    // and check it from there.
    await openModelPicker('planner')
    await waitForLayerFocus(() => screen.queryByRole('dialog'))
    await user.keyboard('mini')
    for (let i = 0; i < 6 && screen.queryByRole('listbox'); i++) await user.tab()
    expect(screen.queryByRole('listbox')).toBeNull()
    const save = screen.getByTestId('planner-save')
    expect(save).toBeDisabled()
    expect(screen.getByTestId('planner-save-result')).toHaveTextContent(/Pick one from the list/)
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('shows the new model as not checked after an unreachable save, not the old result', async () => {
    const verified = verifyTarget('agent:planner')
    const moved = verifyTarget('agent:planner', { model: 'gpt-4o-mini', modelSpec: 'openai:gpt-4o-mini' })
    // The sub-nav loads the same list, so answer by whether the save happened
    // rather than by call order.
    let saved = false
    apiState.verificationList.mockImplementation(async () => ({ anyNotWorking: false, targets: [saved ? moved : verified] }))
    apiState.update.mockImplementation(async () => {
      saved = true
      return baseResponse()
    })
    apiState.check.mockResolvedValue({ outcome: 'unreachable', model: 'openai:gpt-4o-mini', errorMessage: 'fetch failed' })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await waitFor(() => expect(agentHeader('planner')).toHaveTextContent(/Verified/))
    pickOption(await openModelPicker('planner'), 'openai:gpt-4o-mini')
    const callsBefore = apiState.verificationList.mock.calls.length
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.verificationList.mock.calls.length).toBeGreaterThan(callsBefore))
    await waitFor(() => expect(agentHeader('planner')).toHaveTextContent(/Not checked yet/))
    expect(agentHeader('planner')).not.toHaveTextContent(/Verified/)
    expect(apiState.verify).not.toHaveBeenCalled()
  })

  it("lets Apply on a recommendation clear a held Save", async () => {
    apiState.pricingList.mockResolvedValue({
      rows: defaultPricingRows(),
      retired: [],
      suppliers: [{ supplier: 'ottocloud', name: 'OttoCloud', state: 'ready', listedCount: 1, keySetting: 'MODEL_API_KEY_OTTOCLOUD' }],
    })
    apiState.recommendations.mockResolvedValue({
      kind: 'answered',
      recommendations: { planner: { status: 'recommended', model: 'openai:gpt-4o-mini', basis: 'seeded', runs: 0 } },
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    await typeInPicker('planner', 'mini')
    await user.click(screen.getByTestId('planner-save'))
    expect(screen.getByTestId('planner-save')).toBeDisabled()
    await user.click(screen.getByRole('button', { name: /Show recommendations/i }))
    await user.click(await screen.findByRole('button', { name: 'Apply 1 recommendation' }))
    expect(await screen.findByTestId('planner-recommendation-result')).toHaveTextContent('Saved and working.')
    expect(screen.getByTestId('planner-save')).toBeEnabled()
  })

  it("keeps another agent's unsaved change when one agent saves", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Agent models')
    expandAgent('healer')
    fireEvent.change(document.getElementById('healer-temperature') as HTMLInputElement, { target: { value: '0.3' } })
    pickOption(await openModelPicker('planner'), 'openai:gpt-4o-mini')
    await user.click(screen.getByTestId('planner-save'))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    const body = apiState.update.mock.calls[0][0] as { agentModels: Record<string, unknown> }
    expect(Object.keys(body.agentModels)).toEqual(['planner'])
    await waitFor(() => expect(agentHeader('healer')).toHaveTextContent(/Not saved yet/))
  })

  it('points the catalog note at the agent\'s Save', async () => {
    render(
      <MemoryRouter initialEntries={['/admin/models/assignment?agent=healer&model=openai%3Agpt-4o-mini']}>
        <AgentModelsPage />
      </MemoryRouter>,
    )
    const note = await screen.findByTestId('healer-from-catalog')
    expect(note.textContent ?? '').toMatch(/Press Save beside it to keep it\./)
  })
})
