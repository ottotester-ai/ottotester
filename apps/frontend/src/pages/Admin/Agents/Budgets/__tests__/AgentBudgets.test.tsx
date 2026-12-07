/**
 * /admin/agents/budgets — default run-iteration caps.
 *
 * Coverage:
 *   - The page renders the heading + form after the initial GET
 *     resolves.
 *   - Submitting the form posts ONLY the `defaultRunBudgets` field
 *     group (preserving the partial-PUT contract).
 *   - A PUT failure surfaces an error message in-section.
 *
 * Mirrors the original Config.test.tsx coverage from before the
 * SuperAdmin → Agents sub-nav extraction, narrowed to this page.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setNumber } from '@/__tests__/numberBox'
import { MemoryRouter } from 'react-router-dom'

const apiState = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminAppSettingsAPI: {
      get: apiState.get,
      update: apiState.update,
    },
    // Sub-nav fetches model-verification on mount; stub a clean
    // response so the budgets-page tests don't trip on a missing
    // network mock.
    adminModelVerificationAPI: {
      list: vi.fn().mockResolvedValue({ targets: [], anyNotWorking: false }),
      verify: vi.fn(),
      runAllNow: vi.fn(),
    },
  }
})

const { AgentBudgetsPage } = await import('../index')

function baseResponse(): unknown {
  return {
    _id: 'app',
    agentModels: {},
    defaultRunBudgets: {},
    agentRuntimeCaps: {},
    emailTemplates: {},
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-16T00:00:00Z',
    resolved: {
      agentModels: {
        planner: { spec: null, source: 'unset' },
        generator: { spec: null, source: 'unset' },
        healer: { spec: null, source: 'unset' },
        auditor: { spec: null, source: 'unset' },
      },
      defaultRunBudgets: {
        iterationsPerTestCase: { value: null, source: 'unset' },
        iterationsPerScript: { value: null, source: 'unset' },
        iterationsPerHeal: { value: null, source: 'unset' },
      },
      agentRuntimeCaps: {
        snapshotWindow: { value: null, source: 'unset' },
        contextSoftTrimChars: { value: null, source: 'unset' },
        generatorRetryBudget: { value: null, source: 'unset' },
      },
      emailTemplates: {
        subjectPrefix: { value: null, source: 'unset' },
        senderName: { value: null, source: 'unset' },
      },
    },
  }
}

beforeEach(() => {
  apiState.get.mockReset()
  apiState.update.mockReset()
  apiState.get.mockResolvedValue(baseResponse())
  apiState.update.mockResolvedValue(baseResponse())
})

function renderPage() {
  return render(
    <MemoryRouter>
      <AgentBudgetsPage />
    </MemoryRouter>,
  )
}

describe('AgentBudgetsPage', () => {
  it('shows the advanced-settings caution note', async () => {
    renderPage()
    await screen.findByRole('heading', { name: /Run budgets & caps/i, level: 1 })
    expect(screen.getByText(/These are advanced settings/i)).toBeInTheDocument()
  })

  it('renders the heading + both forms after the initial GET resolves', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: /Run budgets & caps/i, level: 1 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Save run budgets/i })).toBeInTheDocument()
    // The second card.
    expect(screen.getByRole('button', { name: /Save context, retry & time caps/i })).toBeInTheDocument()
  })

  it('submitting the caps card posts only the agentRuntimeCaps group', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: /Save context, retry & time caps/i })

    const input = document.getElementById('cap-snapshotWindow') as HTMLInputElement
    expect(input).toBeInTheDocument()
    setNumber(input, '1')
    await user.click(screen.getByRole('button', { name: /Save context, retry & time caps/i }))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({
      agentRuntimeCaps: { snapshotWindow: 1 },
    })
  })

  it('submitting parses numbers and posts only the defaultRunBudgets group', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: /Save run budgets/i })

    const input = document.getElementById('budget-iterationsPerScript') as HTMLInputElement
    expect(input).toBeInTheDocument()
    setNumber(input, '15')
    await user.click(screen.getByRole('button', { name: /Save run budgets/i }))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({
      defaultRunBudgets: { iterationsPerScript: 15 },
    })
  })

  it('surfaces a PUT failure in-section instead of "Saved"', async () => {
    apiState.update.mockRejectedValueOnce(new Error('forbidden'))
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: /Save run budgets/i })

    const input = document.getElementById('budget-iterationsPerScript') as HTMLInputElement
    setNumber(input, '15')
    await user.click(screen.getByRole('button', { name: /Save run budgets/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent('forbidden')
    expect(screen.queryByText('Saved.')).toBeNull()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.get.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('AgentBudgetsPage — time limit for one AI answer', () => {
  type InEffect = { value: number; source: 'doc' | 'env' | 'builtIn' }

  /** The GET response with the time limit's saved value and value in effect. */
  function withTimeLimit(inEffect: InEffect | undefined, saved?: number): unknown {
    const r = baseResponse() as {
      agentRuntimeCaps: Record<string, number>
      resolved: { agentRuntimeCaps: Record<string, unknown> }
    }
    if (saved !== undefined) r.agentRuntimeCaps.llmCallSeconds = saved
    if (inEffect) r.resolved.agentRuntimeCaps.llmCallSeconds = inEffect
    return r
  }

  async function timeLimitField(): Promise<{ input: HTMLInputElement; line: string }> {
    await screen.findByRole('button', { name: /Save context, retry & time caps/i })
    const input = screen.getByLabelText('Time limit for one AI answer (seconds)') as HTMLInputElement
    return { input, line: input.closest('.space-y-1')?.textContent ?? '' }
  }

  it('shows a value from the server settings as a hint, not a saved value', async () => {
    apiState.get.mockResolvedValue(withTimeLimit({ value: 120, source: 'env' }))
    renderPage()
    const { input, line } = await timeLimitField()
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('120 (from server settings)')
    expect(line).toContain("120 (from the server's settings file)")
    expect(line).toContain('From the settings file')
  })

  it('shows the built-in 180 when nothing sets the limit', async () => {
    apiState.get.mockResolvedValue(withTimeLimit({ value: 180, source: 'builtIn' }))
    renderPage()
    const { input, line } = await timeLimitField()
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('(built-in default: 180)')
    expect(line).toContain('— (built-in default: 180)')
    expect(line).toContain('Built in')
  })

  it('fills the box with a saved value', async () => {
    apiState.get.mockResolvedValue(withTimeLimit({ value: 240, source: 'doc' }, 240))
    renderPage()
    const { input, line } = await timeLimitField()
    expect(input.value).toBe('240')
    expect(line).toContain('240')
    expect(line).toContain('Saved here')
  })

  it('still renders when an older server does not report the limit', async () => {
    apiState.get.mockResolvedValue(withTimeLimit(undefined))
    renderPage()
    const { input, line } = await timeLimitField()
    expect(input.placeholder).toBe('(built-in default: 180)')
    expect(line).toContain('Not set')
  })

  it('saves a value in range with the rest of the card', async () => {
    apiState.get.mockResolvedValue(withTimeLimit({ value: 120, source: 'env' }))
    const user = userEvent.setup()
    renderPage()
    const { input } = await timeLimitField()
    setNumber(input, '240')
    await user.click(screen.getByRole('button', { name: /Save context, retry & time caps/i }))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({ agentRuntimeCaps: { llmCallSeconds: 240 } })
  })

  it('keeps following the server when saved without typing', async () => {
    apiState.get.mockResolvedValue(withTimeLimit({ value: 120, source: 'env' }))
    const user = userEvent.setup()
    renderPage()
    await timeLimitField()
    await user.click(screen.getByRole('button', { name: /Save context, retry & time caps/i }))
    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({ agentRuntimeCaps: {} })
  })

  it('refuses a value outside 30 to 600 without saving', async () => {
    const user = userEvent.setup()
    renderPage()
    const { input } = await timeLimitField()
    for (const bad of ['29', '601', '2.5']) {
      setNumber(input, bad)
      await user.click(screen.getByRole('button', { name: /Save context, retry & time caps/i }))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Time limit for one AI answer (seconds) must be a whole number from 30 to 600',
      )
    }
    expect(apiState.update).not.toHaveBeenCalled()
  })
})

describe('AgentBudgetsPage — what an empty run budget box uses', () => {
  /** The GET response with saved Global Admin budgets and what the server
   * says runs use for each. */
  function withBudgets(saved: Record<string, number>, orgDefaults: unknown): unknown {
    const r = baseResponse() as {
      defaultRunBudgets: Record<string, number>
      resolved: { defaultRunBudgets: Record<string, unknown>; orgDefaultRunBudgets?: unknown }
    }
    r.defaultRunBudgets = saved
    for (const [field, value] of Object.entries(saved)) {
      r.resolved.defaultRunBudgets[field] = { value, source: 'doc' }
    }
    if (orgDefaults) r.resolved.orgDefaultRunBudgets = orgDefaults
    return r
  }

  const SAVED_PLANNER_AND_HEALER = {
    iterationsPerTestCase: { value: 50, source: 'globalAdmin', ifGlobalAdminCleared: { value: 30, source: 'server' } },
    iterationsPerScript: { value: 50, source: 'builtIn', ifGlobalAdminCleared: { value: 50, source: 'builtIn' } },
    iterationsPerHeal: { value: 7, source: 'globalAdmin', ifGlobalAdminCleared: { value: 10, source: 'builtIn' } },
  }
  const PLANNER_CLEARED = {
    ...SAVED_PLANNER_AND_HEALER,
    iterationsPerTestCase: { value: 30, source: 'server', ifGlobalAdminCleared: { value: 30, source: 'server' } },
  }

  async function budgetField(field: string): Promise<{ input: HTMLInputElement; line: string }> {
    await screen.findByRole('button', { name: /Save run budgets/i })
    const input = document.getElementById(`budget-${field}`) as HTMLInputElement
    return { input, line: input.closest('.space-y-1')?.textContent ?? '' }
  }

  it('says an empty box uses the server setting before the built-in default', async () => {
    renderPage()
    await screen.findByRole('heading', { name: /Run budgets & caps/i, level: 1 })
    expect(
      screen.getByText("App-wide defaults for the agent runners. An empty box uses the server's setting, or the built-in default when the server has none."),
    ).toBeInTheDocument()
    expect(screen.queryByText(/fall through to built-in/)).toBeNull()
    expect(screen.queryByPlaceholderText('(uses built-in default)')).toBeNull()
  })

  it('names the value in use and where it comes from, and what the box falls back to when emptied', async () => {
    apiState.get.mockResolvedValue(withBudgets({ iterationsPerTestCase: 50, iterationsPerHeal: 7 }, SAVED_PLANNER_AND_HEALER))
    renderPage()

    const planner = await budgetField('iterationsPerTestCase')
    expect(planner.input.value).toBe('50')
    expect(planner.input.placeholder).toBe("30 (from the server's settings file)")
    expect(planner.line).toContain('In use: 50 (saved here)')

    const generator = await budgetField('iterationsPerScript')
    expect(generator.input.value).toBe('')
    expect(generator.input.placeholder).toBe('50 (built-in default)')
    expect(generator.line).toContain('In use: 50 (built-in default)')

    const healer = await budgetField('iterationsPerHeal')
    expect(healer.input.placeholder).toBe('10 (built-in default)')
  })

  it('leaves an emptied box out of the save, then shows the server setting in use', async () => {
    apiState.get
      .mockResolvedValueOnce(withBudgets({ iterationsPerTestCase: 50, iterationsPerHeal: 7 }, SAVED_PLANNER_AND_HEALER))
      .mockResolvedValueOnce(withBudgets({ iterationsPerHeal: 7 }, PLANNER_CLEARED))
    const user = userEvent.setup()
    renderPage()

    const before = await budgetField('iterationsPerTestCase')
    setNumber(before.input, '')
    await user.click(screen.getByRole('button', { name: /Save run budgets/i }))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledWith({ defaultRunBudgets: { iterationsPerHeal: 7 } }))
    await waitFor(async () => {
      expect((await budgetField('iterationsPerTestCase')).line).toContain("In use: 30 (from the server's settings file)")
    })
    expect((await budgetField('iterationsPerTestCase')).line).toContain('From the settings file')
  })

  it('sends a clear when a person empties a saved box with the keyboard', async () => {
    apiState.get.mockResolvedValue(withBudgets({ iterationsPerTestCase: 50, iterationsPerScript: 50 }, SAVED_PLANNER_AND_HEALER))
    const user = userEvent.setup()
    renderPage()

    const planner = await budgetField('iterationsPerTestCase')
    const generator = await budgetField('iterationsPerScript')
    expect(planner.input.value).toBe('50')
    // Select everything in the box and delete it, as a person would.
    await user.tripleClick(planner.input)
    await user.keyboard('{Backspace}')
    await user.click(generator.input)
    await user.keyboard('{Control>}a{/Control}{Backspace}')
    expect(planner.input.value).toBe('')
    expect(generator.input.value).toBe('')

    await user.click(screen.getByRole('button', { name: /Save run budgets/i }))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({ defaultRunBudgets: {} })
  })

  it('still renders when an older server does not say what is in use', async () => {
    apiState.get.mockResolvedValue(withBudgets({ iterationsPerTestCase: 50 }, undefined))
    renderPage()
    const planner = await budgetField('iterationsPerTestCase')
    expect(planner.input.placeholder).toBe("(server's setting or built-in default)")
    expect(planner.line).toContain('50')
    expect(planner.line).toContain('Saved here')
  })
})

describe('AgentBudgetsPage — run budgets take whole numbers', () => {
  it('refuses 2.5 with a plain message, saving nothing', async () => {
    renderPage()
    await screen.findByRole('button', { name: /Save run budgets/i })
    setNumber(document.getElementById('budget-iterationsPerHeal') as HTMLInputElement, '2.5')
    await userEvent.click(screen.getByRole('button', { name: /Save run budgets/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('iterationsPerHeal must be a whole number above 0')
    expect(apiState.update).not.toHaveBeenCalled()
  })
})
