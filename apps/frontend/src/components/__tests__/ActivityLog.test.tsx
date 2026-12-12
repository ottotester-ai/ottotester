/**
 * ActivityLog — coverage for the agent-attributed redesign. Pins:
 *   - each entry shows an agent chip; `extractor` displays as "Analyzer"
 *   - agent pills appear only for agents present in the logs
 *   - clicking a pill toggles a per-agent filter (multi-select)
 *   - the agent filter combines with the existing text filter
 *   - the "Now doing" banner shows for a live run, hides when finished
 *   - entries with `details` expose a thinking toggle → Reasoning + Actions
 *   - entries without `details` have no toggle
 *
 * Default-expand-all-while-running pins:
 *   - mounting against an in-progress run renders every thinking panel expanded
 *   - new thinking entries streaming in mid-run default to expanded
 *   - explicit collapse persists across subsequent live updates
 *   - mounting against a completed run keeps collapsed-by-default
 */
import { describe, expect, it } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

import userEvent from '@testing-library/user-event'
import { ActivityLog } from '../ActivityLog'
import type { TestLog } from '@/types'

const LOGS: TestLog[] = [
  { timestamp: new Date('2026-05-20T14:32:01Z'), level: 'info', message: 'Run started', agent: 'system' },
  { timestamp: new Date('2026-05-20T14:32:03Z'), level: 'info', message: 'Exploring the application', agent: 'planner' },
  {
    timestamp: new Date('2026-05-20T14:32:48Z'),
    level: 'info',
    message: 'Discovered 4 pages',
    agent: 'planner',
    details: 'Reasoning:\nThe nav has four top-level pages.\n\nActions:\n→ browser_snapshot\n→ done',
  },
  { timestamp: new Date('2026-05-20T14:35:31Z'), level: 'error', message: 'Locator timeout', agent: 'executor' },
  // `extractor` is the runtime tag — must render as "Analyzer".
  { timestamp: new Date('2026-05-20T14:36:48Z'), level: 'info', message: 'Extracted 2 hints', agent: 'extractor' },
]

describe('ActivityLog — agent attribution', () => {
  it('renders an agent chip per entry and maps extractor → Analyzer', () => {
    render(<ActivityLog logs={LOGS} />)
    expect(screen.getByText('Exploring the application')).toBeInTheDocument()
    // The extractor-tagged entry's chip must read "Analyzer" — the
    // legacy runtime name must never reach this surface. Scoped to the
    // entry's own row so the assertion pins the chip label rather than
    // banning the substring globally (run messages legitimately mention
    // "extractor", e.g. "Hint extractor: ...").
    const extractorRow = screen.getByText('Extracted 2 hints').closest('tr') as HTMLElement
    expect(within(extractorRow).getByText('Analyzer')).toBeInTheDocument()
    expect(within(extractorRow).queryByText(/extractor/i)).not.toBeInTheDocument()
  })

  it('shows a pill only for agents that have acted', () => {
    render(<ActivityLog logs={LOGS} />)
    // Planner, Executor and Analyzer acted, so they get pills; Generator
    // and Healer did not. System lines get a pill too, so they can be
    // kept while other agents are filtered.
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    expect(within(pillRow).getByText('Planner')).toBeInTheDocument()
    expect(within(pillRow).getByText('Executor')).toBeInTheDocument()
    expect(within(pillRow).getByText('Analyzer')).toBeInTheDocument()
    expect(within(pillRow).getByText('System')).toBeInTheDocument()
    expect(within(pillRow).queryByText('Generator')).not.toBeInTheDocument()
    expect(within(pillRow).queryByText('Healer')).not.toBeInTheDocument()
  })
})

describe('ActivityLog — filtering', () => {
  it('toggles a per-agent filter when a pill is clicked', () => {
    render(<ActivityLog logs={LOGS} />)
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    // Before filtering: planner and executor entries both visible.
    expect(screen.getByText('Exploring the application')).toBeInTheDocument()
    expect(screen.getByText('Locator timeout')).toBeInTheDocument()
    // Filter to Planner only.
    fireEvent.click(within(pillRow).getByText('Planner'))
    expect(screen.getByText('Exploring the application')).toBeInTheDocument()
    expect(screen.queryByText('Locator timeout')).not.toBeInTheDocument()
    // Clicking again clears the Planner filter — executor entry returns.
    fireEvent.click(within(pillRow).getByText('Planner'))
    expect(screen.getByText('Locator timeout')).toBeInTheDocument()
  })

  it('combines the agent pill filter with the text filter', () => {
    render(<ActivityLog logs={LOGS} />)
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    fireEvent.click(within(pillRow).getByText('Planner'))
    fireEvent.change(screen.getByPlaceholderText('Filter logs...'), {
      target: { value: 'discovered' },
    })
    // Only the planner entry whose message matches "discovered" survives.
    expect(screen.getByText('Discovered 4 pages')).toBeInTheDocument()
    expect(screen.queryByText('Exploring the application')).not.toBeInTheDocument()
    expect(screen.queryByText('Locator timeout')).not.toBeInTheDocument()
  })
})

describe('ActivityLog — Now doing banner', () => {
  it('shows the active-agent banner for a live run', () => {
    render(<ActivityLog logs={LOGS} isRunning phase="planning" />)
    const banner = screen.getByText('Now').parentElement as HTMLElement
    expect(within(banner).getByText('Planner')).toBeInTheDocument()
  })

  it('hides the banner once the run is no longer running', () => {
    render(<ActivityLog logs={LOGS} isRunning={false} phase="planning" />)
    expect(screen.queryByText('Now')).not.toBeInTheDocument()
  })

  it('hides the banner when the phase has no specific agent', () => {
    render(<ActivityLog logs={LOGS} isRunning phase="preparing" />)
    expect(screen.queryByText('Now')).not.toBeInTheDocument()
  })
})

describe('ActivityLog — expand-on-demand thinking', () => {
  it('only entries with details expose a thinking toggle', () => {
    render(<ActivityLog logs={LOGS} />)
    // One entry carries `details`, so exactly one thinking toggle.
    const toggles = screen.getAllByRole('button', { name: /thinking/ })
    expect(toggles).toHaveLength(1)
  })

  it('expands to show Reasoning and Actions, collapsed by default', () => {
    render(<ActivityLog logs={LOGS} />)
    // Collapsed by default — neither section visible.
    expect(screen.queryByText('Reasoning')).not.toBeInTheDocument()
    expect(screen.queryByText(/Actions ·/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /thinking/ }))
    expect(screen.getByText('Reasoning')).toBeInTheDocument()
    expect(screen.getByText('The nav has four top-level pages.')).toBeInTheDocument()
    expect(screen.getByText(/Actions ·/)).toBeInTheDocument()
    expect(screen.getByText('browser_snapshot')).toBeInTheDocument()
    expect(screen.getByText('done')).toBeInTheDocument()
  })
})

describe('ActivityLog — empty + back-compat', () => {
  it('renders untagged historical entries as System without crashing', () => {
    const legacy: TestLog[] = [
      { timestamp: new Date(), level: 'info', message: 'Old run, no agent tag' },
    ]
    render(<ActivityLog logs={legacy} />)
    expect(screen.getByText('Old run, no agent tag')).toBeInTheDocument()
    // The row carries a System chip, and the pill row a System pill.
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    expect(within(pillRow).getByText('System')).toBeInTheDocument()
    expect(within(screen.getByRole('grid', { name: 'Run log' })).getByText('System')).toBeInTheDocument()
  })

  it('shows the empty state when there are no logs', () => {
    render(<ActivityLog logs={[]} />)
    expect(screen.getByText('No log entries.')).toBeInTheDocument()
  })
})

describe('ActivityLog — Auditor + Memory tags', () => {
  // The auditor (quality judge) and rag (hint retrieval) both run
  // *inside* another phase and are stamped via the server's explicit
  // `log()` override. The runtime tags pass through `toDisplayAgent`
  // unchanged (no rename like extractor → analyzer); display labels
  // are "Auditor" and "Memory" — the latter being the user-facing
  // rename of the runtime `rag` tag, since "RAG" is jargon a regular
  // user won't recognize.
  const TAGGED_LOGS: TestLog[] = [
    { timestamp: new Date('2026-05-20T14:32:50Z'), level: 'info', message: 'Retrieved 3 hints from memory, injected into the generator prompt', agent: 'rag' },
    { timestamp: new Date('2026-05-20T14:33:10Z'), level: 'info', message: 'Plan quality graded 4.2 out of 5', agent: 'auditor' },
  ]

  it('renders an "Auditor" chip + pill for an auditor-tagged entry', () => {
    render(<ActivityLog logs={TAGGED_LOGS} />)
    // Chip on the entry's own row.
    const auditorRow = screen.getByText('Plan quality graded 4.2 out of 5').closest('tr') as HTMLElement
    expect(within(auditorRow).getByText('Auditor')).toBeInTheDocument()
    // Pill in the Agents row.
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    expect(within(pillRow).getByText('Auditor')).toBeInTheDocument()
  })

  it('renders an "Agent Memory" chip + pill for a rag-tagged entry', () => {
    render(<ActivityLog logs={TAGGED_LOGS} />)
    const ragRow = screen
      .getByText('Retrieved 3 hints from memory, injected into the generator prompt')
      .closest('tr') as HTMLElement
    expect(within(ragRow).getByText('Agent Memory')).toBeInTheDocument()
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    expect(within(pillRow).getByText('Agent Memory')).toBeInTheDocument()
  })

  it('filters to Agent-Memory-only when the Agent Memory pill is clicked', () => {
    render(<ActivityLog logs={TAGGED_LOGS} />)
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    fireEvent.click(within(pillRow).getByText('Agent Memory'))
    expect(
      screen.getByText('Retrieved 3 hints from memory, injected into the generator prompt'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Plan quality graded 4.2 out of 5')).not.toBeInTheDocument()
  })
})

describe('ActivityLog — expand all thinking', () => {
  // Two entries that carry a thinking payload, so "expand all" has
  // more than one panel to act on.
  const TWO_THINKING: TestLog[] = [
    {
      timestamp: new Date('2026-05-20T14:32:03Z'),
      level: 'info',
      message: 'Planner step',
      agent: 'planner',
      details: 'Reasoning:\nPlanner reasoning line.',
    },
    {
      timestamp: new Date('2026-05-20T14:32:30Z'),
      level: 'info',
      message: 'Generator step',
      agent: 'generator',
      details: 'Reasoning:\nGenerator reasoning line.',
    },
  ]

  it('expands every thinking panel at once, then collapses them', () => {
    render(<ActivityLog logs={TWO_THINKING} />)
    // Collapsed by default.
    expect(screen.queryByText('Planner reasoning line.')).not.toBeInTheDocument()
    expect(screen.queryByText('Generator reasoning line.')).not.toBeInTheDocument()
    // One click on the header control expands both panels.
    fireEvent.click(screen.getByRole('button', { name: /expand all/i }))
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    expect(screen.getByText('Generator reasoning line.')).toBeInTheDocument()
    // The control now offers collapse-all; one click collapses both.
    fireEvent.click(screen.getByRole('button', { name: /collapse all/i }))
    expect(screen.queryByText('Planner reasoning line.')).not.toBeInTheDocument()
    expect(screen.queryByText('Generator reasoning line.')).not.toBeInTheDocument()
  })

  it('the Run Log title is a button: Enter and Space close and open it, and it says whether it is open', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={TWO_THINKING} />)
    const title = screen.getByRole('button', { name: /Run Log/ })
    expect(title).toHaveAttribute('aria-expanded', 'true')
    await user.tab()
    expect(title).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(title).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Planner step')).not.toBeInTheDocument()
    await user.keyboard(' ')
    expect(title).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Planner step')).toBeInTheDocument()
  })

  it('the header button only expands the thinking panels; a click on the title still toggles the Run Log', () => {
    render(<ActivityLog logs={TWO_THINKING} />)
    expect(screen.getByText('Planner step')).toBeInTheDocument()
    // The button sits inside the clickable header. Pressing it opens the
    // thinking panels and leaves the Run Log itself open.
    fireEvent.click(screen.getByRole('button', { name: /expand all/i }))
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    expect(screen.getByText('Planner step')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /collapse all/i }))
    expect(screen.queryByText('Planner reasoning line.')).not.toBeInTheDocument()
    expect(screen.getByText('Planner step')).toBeInTheDocument()
    // A click elsewhere in the header still closes the Run Log, and
    // another opens it again.
    fireEvent.click(screen.getByText('Run Log'))
    expect(screen.queryByText('Planner step')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /expand all/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Run Log'))
    expect(screen.getByText('Planner step')).toBeInTheDocument()
  })

  it('hides the expand-all control when no entry has a thinking payload', () => {
    render(
      <ActivityLog
        logs={[{ timestamp: new Date(), level: 'info', message: 'plain line', agent: 'system' }]}
      />,
    )
    expect(screen.queryByRole('button', { name: /expand all/i })).not.toBeInTheDocument()
  })

})

/**
 * Default-expand-all while the run is still in progress, so an
 * operator opening a live run sees every section open without clicking
 * through. The seeding is per-row (keyed on the row's source index): a
 * row's expansion state, once set — either by the live-run default, by
 * the operator's explicit click, or by a bulk command — persists across
 * subsequent live updates.
 */
describe('ActivityLog — default-expand-all while running', () => {
  // Two entries that carry a thinking payload, used across the cases.
  const TWO_THINKING: TestLog[] = [
    {
      timestamp: new Date('2026-05-20T14:32:03Z'),
      level: 'info',
      message: 'Planner step',
      agent: 'planner',
      details: 'Reasoning:\nPlanner reasoning line.',
    },
    {
      timestamp: new Date('2026-05-20T14:32:30Z'),
      level: 'info',
      message: 'Generator step',
      agent: 'generator',
      details: 'Reasoning:\nGenerator reasoning line.',
    },
  ]

  it('mounting against an in-progress run renders every thinking panel expanded', () => {
    render(<ActivityLog logs={TWO_THINKING} isRunning phase="planning" />)
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    expect(screen.getByText('Generator reasoning line.')).toBeInTheDocument()
  })

  it('mounting against a completed run keeps existing collapsed-by-default', () => {
    render(<ActivityLog logs={TWO_THINKING} isRunning={false} />)
    expect(screen.queryByText('Planner reasoning line.')).not.toBeInTheDocument()
    expect(screen.queryByText('Generator reasoning line.')).not.toBeInTheDocument()
  })

  it('new thinking entries streaming in mid-run default to expanded', () => {
    const { rerender } = render(<ActivityLog logs={TWO_THINKING} isRunning phase="planning" />)
    // Seeded rows are expanded.
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    // A new thinking row streams in, as during a live websocket update.
    rerender(
      <ActivityLog
        logs={[
          ...TWO_THINKING,
          {
            timestamp: new Date('2026-05-20T14:33:00Z'),
            level: 'info',
            message: 'Healer step',
            agent: 'healer',
            details: 'Reasoning:\nHealer reasoning line.',
          },
        ]}
        isRunning
        phase="healing"
      />,
    )
    // The freshly-appended row inherits the live-run default — expanded.
    expect(screen.getByText('Healer reasoning line.')).toBeInTheDocument()
    // Previously-expanded rows stay expanded — no re-collapse.
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    expect(screen.getByText('Generator reasoning line.')).toBeInTheDocument()
  })

  it('explicit collapse on a section persists across a live update', () => {
    const { rerender } = render(<ActivityLog logs={TWO_THINKING} isRunning phase="planning" />)
    // Both expanded on mount.
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    // The operator collapses the Planner row.
    const thinkingButtons = screen.getAllByRole('button', { name: /thinking/ })
    // Click the first one (Planner — appears first in the log).
    fireEvent.click(thinkingButtons[0])
    expect(screen.queryByText('Planner reasoning line.')).not.toBeInTheDocument()
    // Live update arrives: new row appended.
    rerender(
      <ActivityLog
        logs={[
          ...TWO_THINKING,
          {
            timestamp: new Date('2026-05-20T14:33:00Z'),
            level: 'info',
            message: 'Healer step',
            agent: 'healer',
            details: 'Reasoning:\nHealer reasoning line.',
          },
        ]}
        isRunning
        phase="healing"
      />,
    )
    // The operator's collapse persists — Planner stays collapsed.
    expect(screen.queryByText('Planner reasoning line.')).not.toBeInTheDocument()
    // Generator (untouched) stays expanded; new Healer row defaults to expanded.
    expect(screen.getByText('Generator reasoning line.')).toBeInTheDocument()
    expect(screen.getByText('Healer reasoning line.')).toBeInTheDocument()
  })

  it('a mid-view run completion does not re-collapse already-expanded rows', () => {
    const { rerender } = render(<ActivityLog logs={TWO_THINKING} isRunning phase="planning" />)
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    // Run completes — isRunning flips to false.
    rerender(<ActivityLog logs={TWO_THINKING} isRunning={false} />)
    // Existing rows stay expanded — no forced re-collapse.
    expect(screen.getByText('Planner reasoning line.')).toBeInTheDocument()
    expect(screen.getByText('Generator reasoning line.')).toBeInTheDocument()
  })
})

describe('ActivityLog — plain filters on the words saved with each line', () => {
  const at = (s: number) => new Date(`2026-12-08T10:0${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}Z`)
  const WORDED: TestLog[] = [
    { timestamp: at(1), level: 'info', message: 'plan · done · Planned 3 tests', agent: 'planner', words: { stage: 'plan', result: 'done' } },
    {
      timestamp: at(2), level: 'warn', agent: 'generator',
      message: "write · not-seen · test: Sort loans (signed in) · step 3: page 2 keeps the sort · OttoTester couldn't see this step working in the app",
      words: { stage: 'write', result: 'not-seen', test: 'Sort loans (signed in)', stepNumber: 3, stepWords: 'page 2 keeps the sort' },
    },
    {
      timestamp: at(3), level: 'warn', agent: 'generator',
      message: 'write · not-written · test: Sort loans (signed in) · edit step 3 of the proposed test, then create it again',
      words: { stage: 'write', result: 'not-written', test: 'Sort loans (signed in)' },
    },
    {
      timestamp: at(4), level: 'warn', agent: 'executor',
      message: "run · failed · test: Filter loans by date · step 2: open the loans page · the page didn't load",
      words: { stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'open the loans page' },
    },
    { timestamp: at(5), level: 'info', message: '✓ Search books by title (4.1s)', agent: 'executor' },
  ]
  const filters = () => screen.getByRole('radiogroup', { name: 'Show' })
  const rows = () => screen.getAllByRole('row').slice(1)

  it('shows a badge, the stage and result words, the test and step, and what the line says after them', () => {
    render(<ActivityLog logs={WORDED} />)
    const row = screen.getByText("OttoTester couldn't see this step working in the app").closest('tr') as HTMLElement
    expect(within(row).getByText("Couldn't check")).toBeInTheDocument()
    expect(within(row).getByText('write · not-seen')).toBeInTheDocument()
    expect(within(row).getByText('Sort loans (signed in)')).toBeInTheDocument()
    expect(within(row).getByText('Step 3: page 2 keeps the sort')).toBeInTheDocument()
    // A line without words keeps its agent chip and its whole text.
    const plain = screen.getByText('✓ Search books by title (4.1s)').closest('tr') as HTMLElement
    expect(within(plain).getByText('Executor')).toBeInTheDocument()
  })

  it('shows a step the plan gave no number once, by its words', () => {
    render(<ActivityLog logs={[{
      timestamp: at(6), level: 'warn', agent: 'generator',
      message: 'write · not-seen · test: Sort loans (signed in) · the step "Untick Include returned" · OttoTester couldn\'t see this step working in the app',
      words: { stage: 'write', result: 'not-seen', test: 'Sort loans (signed in)', stepWords: 'Untick Include returned' },
    }]} />)
    const row = screen.getByText('Step: Untick Include returned').closest('tr') as HTMLElement
    expect(within(row).getByText("OttoTester couldn't see this step working in the app")).toBeInTheDocument()
    expect(row.textContent).not.toContain('the step "Untick Include returned"')
  })

  it('counts each filter and keeps only its lines when picked', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={WORDED} />)
    expect(within(filters()).getByRole('radio', { name: /All lines\s*5/ })).toBeChecked()
    expect(within(filters()).getByRole('radio', { name: /Problems only\s*3/ })).toBeInTheDocument()
    expect(within(filters()).getByRole('radio', { name: /Errors\s*0/ })).toBeInTheDocument()

    await user.click(within(filters()).getByRole('radio', { name: /Tests not created/ }))
    expect(rows()).toHaveLength(2)
    expect(screen.getByText('Showing 2 of 5 lines.')).toBeInTheDocument()

    await user.click(within(filters()).getByRole('radio', { name: /Failed tests/ }))
    expect(rows()).toHaveLength(1)
    expect(within(rows()[0]!).getByText('Failed')).toBeInTheDocument()
  })

  it('says what an empty filter means', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={WORDED} />)
    await user.click(within(filters()).getByRole('radio', { name: /Errors/ }))
    expect(screen.queryAllByRole('row')).toHaveLength(0)
    expect(screen.getByText('No errors in this run.')).toBeInTheDocument()
  })

  it('combines a filter with the agent pills, counting only the lines the pills leave', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={WORDED} />)
    const pillRow = screen.getByText('Agents').parentElement as HTMLElement
    await user.click(within(pillRow).getByRole('button', { name: /Executor/ }))
    expect(within(filters()).getByRole('radio', { name: /Problems only\s*1/ })).toBeInTheDocument()
    await user.click(within(filters()).getByRole('radio', { name: /Tests not created/ }))
    expect(screen.getByText('No log entries match the current filter.')).toBeInTheDocument()
  })
})

describe('ActivityLog — debug lines', () => {
  it('never shows or counts them, for a live run or a saved one', () => {
    render(<ActivityLog logs={[
      { timestamp: new Date('2026-12-08T10:00:01Z'), level: 'info', message: 'Planned 3 tests', agent: 'planner' },
      { timestamp: new Date('2026-12-08T10:00:02Z'), level: 'debug', message: 'Playwright stderr: noise', agent: 'executor' },
    ]} />)
    expect(screen.queryByText('Playwright stderr: noise')).not.toBeInTheDocument()
    expect(within(screen.getByRole('radiogroup', { name: 'Show' })).getByRole('radio', { name: /All lines\s*1/ })).toBeInTheDocument()
  })
})

// A run log line names its test and step for reading, not as a way to the
// Tests page. An older line, saved with a link, shows the same plain text.
describe('ActivityLog — the test and step a line names', () => {
  const line = (testRef?: { kind: 'test' | 'proposed'; id: string }): TestLog => ({
    timestamp: new Date('2026-12-08T10:00:00Z'), level: 'warn', agent: 'executor',
    message: "run · failed · test: Filter loans by date · step 2: Open the loans page · the page didn't load",
    words: { stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'Open the loans page', ...(testRef ? { testRef } : {}) } as TestLog['words'],
  })

  it('are plain text, never links', () => {
    render(<ActivityLog logs={[line(), line({ kind: 'test', id: 'tc-filter' }), line({ kind: 'proposed', id: 'cand-1' })]} />)
    expect(screen.queryAllByRole('link')).toEqual([])
    expect(screen.getAllByText('Filter loans by date')).toHaveLength(3)
    expect(screen.getAllByText('Step 2: Open the loans page')).toHaveLength(3)
  })
})

describe("ActivityLog — an error's own text under a line", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 11, 10, 0, s))
  const frame = "SyntaxError: Unexpected token (12:5)\n\n> 12 |   await page.goto('/login'\n     |     ^"

  it('shows it as written under the fixed words, line breaks kept, in a fixed-width font', () => {
    const { container } = render(<ActivityLog logs={[{
      timestamp: at(1), level: 'error', agent: 'executor',
      message: `run · error · tests/login.spec.ts:12 didn't compile or load · fix the test at that line and run it again\n${frame}`,
      words: { stage: 'run', result: 'error' },
    }]} />)
    const block = container.querySelector('span.whitespace-pre-wrap.font-mono')
    expect(block?.textContent).toBe(frame)
    expect(block?.parentElement?.textContent).toBe(`tests/login.spec.ts:12 didn't compile or load · fix the test at that line and run it again${frame}`)
  })

  it('drops the repeated stage and result when the text comes straight after them', () => {
    const { container } = render(<ActivityLog logs={[{
      timestamp: at(2), level: 'warn', agent: 'executor',
      message: `run · failed\nError: the page closed`,
      words: { stage: 'run', result: 'failed' },
    }]} />)
    expect(container.querySelector('span.whitespace-pre-wrap')).toBeNull()
    expect(screen.getByText('Error: the page closed')).toBeInTheDocument()
  })
})
