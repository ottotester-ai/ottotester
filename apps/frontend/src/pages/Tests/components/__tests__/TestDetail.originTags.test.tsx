/**
 * The Details drawer names a test's origin in plain words: a sign-in helper
 * or a setup step instead of "fixture", and the built-in sign-in helper a
 * test started from by its name, falling back to plain words while the
 * catalog loads, if it fails, or if the id isn't in it. The raw library id
 * never shows.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const catalog = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn() },
    systemFixturesAPI: catalog,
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

async function renderDetails(over: Record<string, unknown>) {
  const testCase = { id: 'tc-1', name: 'Sign in as admin', status: 'scripted', description: '', mcpSteps: [], ...over }
  render(
    <MemoryRouter>
      <TestDetail
        testCase={testCase as never}
        merged={{ ...testCase, scriptCode: '' } as never}
        allCases={[]}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={vi.fn()}
      />
    </MemoryRouter>,
  )
  await userEvent.click(screen.getByRole('button', { name: 'Details' }))
}

beforeEach(() => {
  // The drawer remembers whether it was open, so each test starts closed.
  localStorage.clear()
  catalog.list.mockReset()
  catalog.list.mockResolvedValue([{ id: 'login-gov', name: 'Login.gov', version: 3 }])
})

describe('the Details drawer names a test\'s origin in plain words', () => {
  it('tags a fixture with a role and no state as a sign-in helper', async () => {
    await renderDetails({ type: 'fixture', role: 'admin' })
    expect(screen.getByText('Sign-in helper')).toBeInTheDocument()
    expect(screen.queryByText('fixture')).toBeNull()
  })

  it('tags a fixture that provides a state, or has no role, as a setup step', async () => {
    await renderDetails({ type: 'fixture', role: 'admin', stateId: 'leave-type:exists' })
    expect(screen.getByText('Setup step')).toBeInTheDocument()
    expect(screen.queryByText('Sign-in helper')).toBeNull()
  })

  it('names the built-in helper a test started from, with no code names in its hint', async () => {
    await renderDetails({ type: 'fixture', role: 'admin', sourceLibraryId: 'login-gov', sourceLibraryVersion: 3 })
    const strip = await screen.findByText('From Login.gov')
    expect(strip.closest('[title]')?.getAttribute('title')).toBe(
      'This test started from the built-in Login.gov sign-in helper (version 3). It may have changed since, through edits or healing.',
    )
    expect(screen.queryByText(/login-gov/)).toBeNull()
  })

  it('falls back to plain words while the catalog loads, and never shows the id', async () => {
    catalog.list.mockReturnValue(new Promise(() => {}))
    await renderDetails({ type: 'fixture', role: 'admin', sourceLibraryId: 'login-gov' })
    expect(screen.getByText('From a built-in sign-in helper')).toBeInTheDocument()
    expect(screen.queryByText(/login-gov/)).toBeNull()
  })

  it('falls back to plain words when the catalog request fails', async () => {
    catalog.list.mockRejectedValue(new Error('offline'))
    await renderDetails({ type: 'fixture', role: 'admin', sourceLibraryId: 'login-gov' })
    await waitFor(() => expect(catalog.list).toHaveBeenCalled())
    expect(screen.getByText('From a built-in sign-in helper')).toBeInTheDocument()
  })

  it('falls back to plain words when the id is not in the catalog', async () => {
    await renderDetails({ type: 'fixture', role: 'admin', sourceLibraryId: 'retired-helper' })
    await waitFor(() => expect(catalog.list).toHaveBeenCalled())
    expect(screen.getByText('From a built-in sign-in helper')).toBeInTheDocument()
    expect(screen.queryByText(/retired-helper/)).toBeNull()
  })
})

describe("the test's review badges in the panel", () => {
  it('puts Plan next to Steps and Script in the spec header, each opening its review', async () => {
    // Both panes, as a person picks with the view switch: the plan pane
    // holds Steps, the script pane the spec header.
    localStorage.setItem('tests-view-mode', JSON.stringify('side-by-side'))
    const onOpenReview = vi.fn()
    const testCase = { id: 'tc-1', name: 'Apply a discount code', status: 'scripted', description: '', mcpSteps: [] }
    render(
      <MemoryRouter>
        <TestDetail
          testCase={testCase as never}
          merged={{ ...testCase, scriptId: 's-1', scriptCode: "test('x', async () => {})" } as never}
          allCases={[]}
          allSuites={[]}
          onReload={vi.fn()}
          onSelectTest={vi.fn()}
          reviews={{ plan: { tone: 'fair', score: 2, kind: 'plan', tip: 'Plan scored 2 out of 4.' }, script: { tone: 'poor', score: 1, kind: 'written', tip: 'Script scored 1 out of 4.' } }}
          onOpenReview={onOpenReview}
        />
      </MemoryRouter>,
    )
    const plan = screen.getByRole('button', { name: 'Plan: Plan scored 2 out of 4.' })
    expect(plan.parentElement?.closest('div')?.textContent).toContain('Steps')
    const script = screen.getByRole('button', { name: 'Script: Script scored 1 out of 4.' })
    expect(script.closest('div')?.textContent).toContain('Playwright spec')
    await userEvent.click(plan)
    await userEvent.click(script)
    expect(onOpenReview.mock.calls).toEqual([['plan'], ['script']])
  })
})
