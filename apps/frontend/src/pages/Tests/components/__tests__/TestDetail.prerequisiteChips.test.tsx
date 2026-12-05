/**
 * The "Needs" and "Needed by" chips under a test's name, and the "Sets up",
 * "Needs" and "Needed by" lines in Details. Pinned: one linked test opens
 * from its chip, two or more open Details, a sign-in step gets no chip,
 * a deleted link shows only in Details, and no raw label reaches the
 * screen.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { PlanTestCase } from '@/types'
import {
  ACTIVE, CREATE, PREREQUISITE_CASES, SEARCH, SIGN_IN, TERMINATE,
} from '../../__tests__/prerequisiteCases'

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn() },
  }
})
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: 'v-1',
    selectedVariant: { id: 'v-1', name: 'Production' },
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useIdentity', () => ({ useIdentityReady: () => ({ user: { id: 'u-1' } }) }))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div /> }))
vi.mock('../TestDataBanner', () => ({ TestDataBanner: () => <div /> }))

const { TestDetail } = await import('../TestDetail')

function renderDetail(testCase: PlanTestCase, allCases: PlanTestCase[] = PREREQUISITE_CASES) {
  const onSelectTest = vi.fn()
  render(
    <MemoryRouter>
      <TestDetail
        testCase={testCase}
        merged={{ ...testCase, scriptCode: '' } as never}
        allCases={allCases}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={onSelectTest}
      />
    </MemoryRouter>,
  )
  return { onSelectTest }
}

const chip = (label: 'Needs' | 'Needed by') =>
  screen.queryByRole('button', { name: new RegExp(`^${label}\\s*·`) })

async function openDetails() {
  await userEvent.click(screen.getByRole('button', { name: 'Details' }))
}

/** The Details line that starts with this label, as plain text. */
const detailsLine = (start: string) =>
  screen.queryAllByText((_, el) => el?.tagName === 'DIV' && (el.textContent ?? '').startsWith(start)).at(-1)

beforeEach(() => {
  localStorage.clear()
})

describe('TestDetail — prerequisite chips', () => {
  it('opens the one test a test needs from its chip', async () => {
    const { onSelectTest } = renderDetail(TERMINATE)
    const needs = chip('Needs')!
    expect(needs).toHaveTextContent('Make the employee active')
    expect(chip('Needed by')).toBeNull()
    await userEvent.click(needs)
    expect(onSelectTest).toHaveBeenCalledWith(ACTIVE.id)
  })

  it('names the first of several tests that need it and opens Details for all', async () => {
    const { onSelectTest } = renderDetail(ACTIVE)
    expect(chip('Needs')).toHaveTextContent('Create an employee')
    const neededBy = chip('Needed by')!
    expect(neededBy).toHaveTextContent('Terminate an employee')
    expect(neededBy).toHaveTextContent('+1')
    expect(screen.queryByText('Sets up')).toBeNull()
    await userEvent.click(neededBy)
    expect(onSelectTest).not.toHaveBeenCalled()
    expect(screen.getByText('Sets up')).toBeInTheDocument()
  })

  it('gives a test with neither no chip', () => {
    renderDetail(SEARCH)
    expect(chip('Needs')).toBeNull()
    expect(chip('Needed by')).toBeNull()
  })

  it('gives a sign-in step no chip, though every test needs it', () => {
    renderDetail(SIGN_IN)
    expect(chip('Needed by')).toBeNull()
  })
})

describe('TestDetail — prerequisite lines in Details', () => {
  it('says what a test sets up in words, what it needs, and what needs it', async () => {
    const { onSelectTest } = renderDetail(ACTIVE)
    await openDetails()
    expect(screen.getByText('an active employee')).toBeInTheDocument()
    expect(detailsLine('Needs:')).toHaveTextContent('Needs: Create an employee')
    const neededBy = detailsLine('Needed by 2 tests:')!
    expect(neededBy).toHaveTextContent('Needed by 2 tests: Terminate an employee, Apply for leave')
    await userEvent.click(within(neededBy).getByRole('button', { name: 'Apply for leave' }))
    expect(onSelectTest).toHaveBeenCalledWith('l')
  })

  it('says "an employee" for a test that makes one', async () => {
    renderDetail(CREATE)
    await openDetails()
    expect(screen.getByText('an employee')).toBeInTheDocument()
  })

  it('shows no new line on a test with neither, and no longer names its sign-in step', async () => {
    renderDetail(SEARCH)
    await openDetails()
    expect(screen.queryByText('Sets up')).toBeNull()
    expect(detailsLine('Needs')).toBeUndefined()
    expect(screen.queryByText(/Needed by/)).toBeNull()
    expect(screen.queryByText(/Depends on/)).toBeNull()
  })

  it('lists the tests that sign in with a sign-in step', async () => {
    renderDetail(SIGN_IN)
    await openDetails()
    expect(detailsLine('Needed by 5 tests:')).toBeDefined()
  })

  it('says a setup step that no test needs is needed by none, without claiming it does not run', async () => {
    const unused = { ...CREATE, id: 'u', type: 'fixture' as const, stateId: 'leave-type:exists', stateInWords: 'a leave type' }
    renderDetail(unused, [...PREREQUISITE_CASES, unused])
    await openDetails()
    expect(screen.getByText('Needed by no tests.')).toBeInTheDocument()
    expect(screen.queryByText(/doesn't run|won't be triggered/)).toBeNull()
  })

  it('says a prerequisite test that no test needs yet is needed by none', async () => {
    const unused = { ...CREATE, id: 'p', stateId: 'leave:pending', stateInWords: 'a pending leave' }
    renderDetail(unused, [...PREREQUISITE_CASES, unused])
    await openDetails()
    expect(screen.getByText('a pending leave')).toBeInTheDocument()
    expect(screen.getByText('Needed by no tests.')).toBeInTheDocument()
  })

  it('shows a deleted link in Details only, and no chip for it', async () => {
    const orphan = { ...TERMINATE, id: 'o', dependencies: ['si', 'gone'] }
    renderDetail(orphan, [...PREREQUISITE_CASES, orphan])
    expect(chip('Needs')).toBeNull()
    await openDetails()
    const line = detailsLine('Needs:')!
    expect(line).toHaveTextContent('Needs: a deleted test')
    expect(within(line).getByText('a deleted test')).toHaveAttribute('title', 'The test this one needs was deleted.')
  })

  it('counts several deleted links instead of repeating them', async () => {
    const orphan = { ...TERMINATE, id: 'o2', dependencies: ['si', 'a', 'gone-1', 'gone-2'] }
    renderDetail(orphan, [...PREREQUISITE_CASES, orphan])
    await openDetails()
    const line = detailsLine('Needs:')!
    expect(line).toHaveTextContent('Needs: Make the employee active, 2 deleted tests')
    expect(within(line).getByText('2 deleted tests')).toHaveAttribute('title', 'The tests this one needs were deleted.')
  })

  it('never shows a raw label or the old words', async () => {
    renderDetail(ACTIVE)
    await openDetails()
    const text = document.body.textContent ?? ''
    for (const banned of ['employee:active', 'employee:exists', 'Provides', 'Requires', 'Depends on', 'Used by', 'dependents']) {
      expect(text).not.toContain(banned)
    }
  })
})
