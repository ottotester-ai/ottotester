/**
 * Per-run drill-down content (shown in a right Drawer over the
 * Analytics page) — the Quality row (TQI/PQI/HQI radar cards +
 * empty states) and the by-agent Model column. ECharts is stubbed
 * (jsdom can't render it); the assertions are on the card text and the
 * model cell, not on the radar canvas. The component is now the Drawer
 * BODY, keyed on the `runId` prop the host hands it — there's no back
 * arrow or route param to test (the Drawer host owns close + URL state).
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('echarts-for-react', () => ({ default: () => null }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const mockRunDrillDown = vi.fn()
vi.mock('@/lib/api', async (importOriginal) => ({
  // Real `runTypeDisplayLabel`, so the Run type cell is checked against
  // the words the rest of the app uses.
  runTypeDisplayLabel: (await importOriginal<typeof import('@/lib/api')>()).runTypeDisplayLabel,
  biAPI: { runDrillDown: (id: string) => mockRunDrillDown(id) },
}))

const { RunDrillDownContent } = await import('../AnalyticsRunDrillDown')

type Payload = Record<string, unknown>

function basePayload(over: Payload = {}): Payload {
  return {
    runMetrics: {
      runId: 'r1', runType: 'replay',
      startedAt: '2026-06-19T14:00:00Z', completedAt: '2026-06-19T15:00:00Z',
      pipelineWallMs: 83000, playwrightRuntimeMs: 58000,
      testsPassed: 11, testsFailed: 1, testsSkipped: 0, testsErrored: 0,
      totalCostCents: 118, totalTokens: 486210,
      byAgent: {
        planner: { iters: 1, promptTokens: 100, completionTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 41, durationMs: 22400, tools: {} },
      },
    },
    scoreSummary: {
      tqi: 86, testCount: 12,
      perDimension: { behaviorCorrectness: 3.6, assertionQuality: 3.2, flakeResistance: 3.4, locatorStrategy: 3.0, maintainability: 3.5 },
    },
    scores: [],
    planRadar: { objectiveCompletion: 3.5, oracleQuality: 3.2, stepExecutability: 2.8, pqi: 78 },
    healRadar: { intentPreservation: 3.3, repairCorrectness: 3.0, oraclePreservation: 2.7, patchMinimality: 3.4, hqi: 71, healCount: 3 },
    agentModels: { planner: 'anthropic:claude-opus-4-8' },
    ...over,
  }
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <RunDrillDownContent runId="r1" />
    </QueryClientProvider>,
  )
}

beforeEach(() => mockRunDrillDown.mockReset())

describe('RunDrillDownContent — quality radars + model column', () => {
  it('renders all three quality cards with composites and the by-agent Model column', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload())
    renderPage()
    expect(await screen.findByText('Generation quality')).toBeInTheDocument()
    expect(screen.getByText('Plan quality')).toBeInTheDocument()
    expect(screen.getByText('Heal quality')).toBeInTheDocument()
    // Pipeline order: Plan precedes Generation precedes Heal.
    const plan = screen.getByText('Plan quality')
    const generation = screen.getByText('Generation quality')
    const heal = screen.getByText('Heal quality')
    expect(plan.compareDocumentPosition(generation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(generation.compareDocumentPosition(heal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // composites (TQI 86, PQI 78, HQI 71)
    expect(screen.getByText('86')).toBeInTheDocument()
    expect(screen.getByText('78')).toBeInTheDocument()
    expect(screen.getByText('71')).toBeInTheDocument()
    // by-agent Model column + value
    expect(screen.getByText('Model')).toBeInTheDocument()
    expect(screen.getByText('anthropic:claude-opus-4-8')).toBeInTheDocument()
  })

  it('draws the by-agent and per-test tables as named tables, each row named by its first column', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({
      scores: [
        { testName: 'checkout works', dimension: 'tqi', value: 88 },
        { testName: 'checkout works', dimension: 'cantFail', value: 1 },
      ],
    }))
    renderPage()
    const agents = await screen.findByRole('grid', { name: 'By agent' })
    expect(within(agents).getByRole('rowheader')).toHaveTextContent('planner')
    const scores = screen.getByRole('grid', { name: 'Per-test scores' })
    expect(within(scores).getByRole('rowheader')).toHaveTextContent('checkout works')
    expect(within(scores).getByText("check that can't fail")).toBeInTheDocument()
  })

  it('shows plain-language empty states when a stage was not audited', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ planRadar: null, healRadar: null }))
    renderPage()
    expect(await screen.findByText(/Plan wasn't audited for this run/i)).toBeInTheDocument()
    // No healer row in the rollup, so the healer genuinely never ran.
    expect(screen.getByText(/the healer never ran/i)).toBeInTheDocument()
  })

  it('shows no trace link: trace links live on the Observability page', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload())
    renderPage()
    await screen.findByText('Plan quality')
    expect(screen.queryByText(/Open in/)).toBeNull()
  })

  it('renders "—" for an agent with no recorded model', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ agentModels: {} }))
    renderPage()
    await screen.findByText('Generation quality')
    // planner is the only by-agent row; with no model it shows the dash.
    expect(screen.getByText('—')).toBeInTheDocument()
  })
})

/**
 * The three things this drill-down used to state without having
 * measured them. Each assertion below is the difference between
 * a fact and a guess dressed as one.
 */
describe('the Run type cell', () => {
  const runTypeCell = () => screen.getByText('Run type').nextElementSibling?.textContent

  it.each([
    ['discovery', 'Generation'],
    ['replay', 'Replay'],
  ])('reads %s as "%s"', async (runType, label) => {
    mockRunDrillDown.mockResolvedValue(basePayload({ runMetrics: { ...(basePayload().runMetrics as Payload), runType } }))
    renderPage()
    await screen.findByText('Run type')
    expect(runTypeCell()).toBe(label)
  })

  it('shows a dash, never a raw value, when the kind is missing or unknown', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ runMetrics: { ...(basePayload().runMetrics as Payload), runType: 'mystery' } }))
    renderPage()
    await screen.findByText('Run type')
    expect(runTypeCell()).toBe('—')
  })
})

describe('RunDrillDownContent — saying only what was measured', () => {
  /** A healer that ran, tried, and landed nothing: it appears in the
   * per-agent rollup, but produced no scored repair, so there is no
   * heal radar. This is the run the old copy got exactly backwards. */
  const healerRanAndFailed = () => basePayload({
    healRadar: null,
    runMetrics: {
      ...(basePayload().runMetrics as Record<string, unknown>),
      byAgent: {
        planner: { iters: 1, promptTokens: 100, completionTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 41, durationMs: 22400, tools: {} },
        healer: { iters: 4, promptTokens: 69898, completionTokens: 16384, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 7, durationMs: 31000, tools: {} },
      },
    },
  })

  it('says the healer ran when it ran but landed nothing', async () => {
    mockRunDrillDown.mockResolvedValue(healerRanAndFailed())
    renderPage()
    // The operator learns two separate facts: it ran, and it produced
    // nothing. The old copy asserted the opposite of the first.
    expect(await screen.findByText(/The healer ran on this run/i)).toBeInTheDocument()
    expect(screen.getByText(/never landed a fix/i)).toBeInTheDocument()
  })

  it('never claims the healer skipped a run it actually spent money on', async () => {
    mockRunDrillDown.mockResolvedValue(healerRanAndFailed())
    renderPage()
    await screen.findByText('Heal quality')
    expect(screen.queryByText(/the healer never ran/i)).not.toBeInTheDocument()
  })

  it('still shows the radar when heals were scored', async () => {
    // Unchanged behavior — the third state must not regress.
    mockRunDrillDown.mockResolvedValue(basePayload())
    renderPage()
    expect(await screen.findByText('71')).toBeInTheDocument()
    expect(screen.queryByText(/healer/i)).not.toBeInTheDocument()
  })

  it('renders an unmeasured duration as a dash, not as 0.0s', async () => {
    // An older run, where only the planner and generator were timed.
    // `0.0s` here would claim the auditor finished instantly.
    mockRunDrillDown.mockResolvedValue(basePayload({
      runMetrics: {
        ...(basePayload().runMetrics as Record<string, unknown>),
        byAgent: {
          auditor: { iters: 2, promptTokens: 100, completionTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 3, durationMs: 0, tools: {} },
        },
      },
    }))
    renderPage()
    await screen.findByText('Generation quality')
    expect(screen.queryByText('0.0s')).not.toBeInTheDocument()
  })

  it('shows a measured duration as a number', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload())
    renderPage()
    await screen.findByText('Generation quality')
    expect(screen.getByText('22.4s')).toBeInTheDocument()
  })

  it('shows the model from the rollup for an agent with no execution row', async () => {
    // Embedding is the case: it consumes tokens but has no
    // `AgentExecution`, so the model column used to show a dash however
    // its spend was attributed. The server folds the rollup's model into
    // `agentModels`; this pins that the column reads it.
    mockRunDrillDown.mockResolvedValue(basePayload({
      agentModels: { embedding: 'text-embedding-3-small' },
      runMetrics: {
        ...(basePayload().runMetrics as Record<string, unknown>),
        byAgent: {
          embedding: { iters: 1, promptTokens: 5, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 120, modelSpec: 'text-embedding-3-small', tools: {} },
        },
      },
    }))
    renderPage()
    await screen.findByText('Generation quality')
    expect(screen.getByText('text-embedding-3-small')).toBeInTheDocument()
    // And it is named, not filed under `unknown`.
    expect(screen.getByText('embedding')).toBeInTheDocument()
    expect(screen.queryByText('unknown')).not.toBeInTheDocument()
  })
})

describe('where an agent cost came from', () => {
  /** One agent row with a given provenance, and nothing else changed. */
  const withSource = (costSource?: 'reported' | 'estimated' | 'mixed') =>
    basePayload({
      // `byAgent` lives INSIDE `runMetrics`; a top-level override would
      // add a sibling nothing reads and quietly test the base fixture.
      runMetrics: {
        ...(basePayload().runMetrics as Record<string, unknown>),
        byAgent: {
          planner: {
            iters: 1, promptTokens: 100, completionTokens: 10,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 41,
            durationMs: 22400, tools: {},
            ...(costSource ? { costSource } : {}),
          },
        },
      },
    })

  it('says "as billed" when the supplier charged that figure', async () => {
    mockRunDrillDown.mockResolvedValue(withSource('reported'))
    renderPage()
    expect(await screen.findByText('as billed')).toBeInTheDocument()
  })

  it('says "estimated" when we worked it out', async () => {
    mockRunDrillDown.mockResolvedValue(withSource('estimated'))
    renderPage()
    expect(await screen.findByText('estimated')).toBeInTheDocument()
  })

  it('says "part billed" when the agent used models that disagree', async () => {
    // The state the three-way fold exists for. An agent can use several
    // models in a run, and calling a mixture "estimated" would understate
    // spend that was mostly a real charge.
    mockRunDrillDown.mockResolvedValue(withSource('mixed'))
    renderPage()
    expect(await screen.findByText('part billed')).toBeInTheDocument()
  })

  it('says nothing at all for a run recorded before we tracked this', async () => {
    // Absent is NOT estimated. A backfill would have to invent an answer,
    // so the row shows the cost with no claim about where it came from.
    mockRunDrillDown.mockResolvedValue(withSource(undefined))
    renderPage()
    expect(await screen.findByText('$0.41')).toBeInTheDocument()
    expect(screen.queryByText('as billed')).not.toBeInTheDocument()
    expect(screen.queryByText('estimated')).not.toBeInTheDocument()
    expect(screen.queryByText('part billed')).not.toBeInTheDocument()
  })
})

describe('the cost-estimate note', () => {
  it('shows once beneath the summary grid, and the per-agent tag stays', async () => {
    // The screen-wide note says every figure is an estimate; the tag
    // still says where this one figure came from. Neither replaces the other.
    const payload = basePayload()
    const runMetrics = payload.runMetrics as { byAgent: { planner: Record<string, unknown> } }
    runMetrics.byAgent.planner.costSource = 'reported'
    mockRunDrillDown.mockResolvedValue(payload)
    renderPage()

    const headline = await screen.findByText('Estimated. Check your model supplier for actual cost.')
    expect(screen.getAllByText('Estimated. Check your model supplier for actual cost.')).toHaveLength(1)
    // After the grid that holds Total cost, not inside one of its cells.
    const totalCostCell = screen.getByText('Total cost').parentElement!
    expect(totalCostCell.contains(headline)).toBe(false)
    expect(totalCostCell.compareDocumentPosition(headline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText('as billed')).toBeInTheDocument()
  })
})

describe('Generation quality: how many planned tests were written', () => {
  const scored = (testCount: number) => ({
    tqi: 81, testCount,
    perDimension: { behaviorCorrectness: 3.5, assertionQuality: 3.0, flakeResistance: 3.5, locatorStrategy: 3.0, maintainability: 3.0 },
  })
  const nothingScored = { tqi: 0, testCount: 0, perDimension: {} }

  it('shows an amber "1 of 4 written" with a tooltip that says the score covers only what was written', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ scoreSummary: scored(1), testsPlanned: 4, testsWritten: 1 }))
    renderPage()
    const pill = await screen.findByText('1 of 4 written')
    expect(pill.className).toMatch(/amber/)
    expect(screen.getByText('mean TQI · 1 test scored')).toBeInTheDocument()
    fireEvent.focus(screen.getByRole('button', { name: 'About the tests written' }))
    expect(screen.getByText(
      'The plan had 4 tests, and the generator wrote scripts for 1 of them. The score above covers only the scripts it wrote.',
    )).toBeInTheDocument()
  })

  it('shows a gray "4 of 4 written" when every planned test was written', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ scoreSummary: scored(4), testsPlanned: 4, testsWritten: 4 }))
    renderPage()
    const pill = await screen.findByText('4 of 4 written')
    expect(pill.className).not.toMatch(/amber/)
    expect(screen.getByText('mean TQI · 4 tests scored')).toBeInTheDocument()
  })

  it('keeps the score and shows an amber "0 of 7 written" when none were written but a sign-in script was scored', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ scoreSummary: scored(1), testsPlanned: 7, testsWritten: 0 }))
    renderPage()
    expect((await screen.findByText('0 of 7 written')).className).toMatch(/amber/)
    expect(screen.getByText('81')).toBeInTheDocument()
  })

  it('says none of the planned tests were written when nothing was scored', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ scoreSummary: nothingScored, testsPlanned: 7, testsWritten: 0 }))
    renderPage()
    expect(await screen.findByText("None of the 7 planned tests were written, so there's nothing to score.")).toBeInTheDocument()
    expect(screen.queryByText('No test scores for this run.')).not.toBeInTheDocument()
  })

  it('shows no pill and today\'s text for a run with no counts, such as a Resume or an older run', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({ scoreSummary: nothingScored }))
    renderPage()
    expect(await screen.findByText('No test scores for this run.')).toBeInTheDocument()
    expect(screen.queryByText(/ written$/)).not.toBeInTheDocument()

    mockRunDrillDown.mockResolvedValue(basePayload({ testsPlanned: 4, testsWritten: null }))
    renderPage()
    expect(await screen.findAllByText('mean TQI · 12 tests scored')).not.toHaveLength(0)
    expect(screen.queryByText(/ of 4 written$/)).not.toBeInTheDocument()
  })
})

describe('RunDrillDownContent — per-test flags', () => {
  it('shows the three newer flags in plain words', async () => {
    const score = (dimension: string, value: number) => ({ testName: 'PIM list', dimension, value })
    mockRunDrillDown.mockResolvedValue(basePayload({
      scores: [score('tqi', 40), score('cantFail', 1), score('caughtCheck', 1), score('signInPageCheck', 1), score('wholePageVisible', 0)],
    }))
    renderPage()
    expect(await screen.findByText("check that can't fail")).toBeInTheDocument()
    expect(screen.getByText('failure caught')).toBeInTheDocument()
    expect(screen.getByText('sign-in page check')).toBeInTheDocument()
    expect(screen.queryByText('whole page visible')).toBeNull()
  })

  it('shows a yes-or-no check in plain words', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({
      scores: [{ testName: 'PIM list', dimension: 'tqi', value: 40 }, { testName: 'PIM list', dimension: 'yesNoCheck', value: 1 }],
    }))
    renderPage()
    expect(await screen.findByText('yes-or-no check')).toBeInTheDocument()
  })
})

describe('RunDrillDownContent — retrieved hints', () => {
  it('shows each retrieval closed, and its button opens the hints', async () => {
    mockRunDrillDown.mockResolvedValue(basePayload({
      hintsRetrieved: [{
        id: 'h1', agentPhase: 'healer', queryText: 'click the save button', overlap: 1,
        ragSkipped: false, ragFailed: false, createdAt: '2026-06-19T14:10:00Z',
        topkHints: [{ id: 't1', pattern: 'prefer role locators' }],
        ragHints: [{ id: 'r1', pattern: 'wait for the toast', score: 0.9 }],
      }],
    }))
    renderPage()
    const trigger = await screen.findByRole('button', { name: /click the save button/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('prefer role locators')).toBeNull()
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('prefer role locators')).toBeInTheDocument()
    expect(screen.getByText('wait for the toast')).toBeInTheDocument()
  })
})
