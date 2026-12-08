/**
 * A Set's row in the Test Data catalog: its name is the link to the Set,
 * and the row opens it too, on a click anywhere else on it or Enter on it. The "used by" count links to the Set's tests, and Delete
 * deletes without opening the Set.
 */
import { useEffect } from 'react'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TestDataSetSummary } from '@/lib/api'

const ctx = {
  workspaceId: 'ws-1',
  selectedApp: { _id: 'app-1', id: 'app-1', name: 'Acme Shop' },
  selectedAppId: 'app-1',
  selectedVariant: { id: 'v-dev', applicationId: 'app-1', name: 'Hosted dev', status: 'development', baseUrl: 'https://dev.acme.test' },
  selectedVariantId: 'v-dev',
  variants: [],
}
const confirm = vi.fn()
const api = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ctx,
  useAppContextOptional: () => ctx,
}))
vi.mock('@/hooks/useCanI', () => ({ useCanIWorkspace: () => true }))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => confirm }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    testDataSetsAPI: { ...actual.testDataSetsAPI, list: api.list },
  }
})

const { default: TestDataSetsCatalog } = await import('../TestDataSetsCatalog')

const LIST = '/workspaces/ws-1/test-data'
const SET = '/workspaces/ws-1/test-data/set-1'

const SAMPLE: TestDataSetSummary = {
  _id: 'set-1',
  name: 'Customers',
  columns: [{ name: 'email', type: 'string', sensitive: false, system: false }] as TestDataSetSummary['columns'],
  rowCount: 12,
  usedByCount: 3,
  lastModifiedBy: null,
  createdBy: 'user-1',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}

/** Steps back one entry in the history, as the browser's Back does. */
let goBack: () => void = () => {}

/** Records each move to a new page, so a test can count them. */
function LocationLog({ log }: { log: string[] }) {
  const location = useLocation()
  const navigate = useNavigate()
  goBack = () => navigate(-1)
  useEffect(() => {
    log.push(location.pathname + location.search)
  }, [location.key, location.pathname, location.search, log])
  return null
}

function renderPage(onClickAround?: () => void) {
  const log: string[] = []
  render(
    <MemoryRouter initialEntries={[LIST]}>
      <LocationLog log={log} />
      {/* A click handler around the page hears every click that a row
          would hear, so a test can tell whether one got past a button. */}
      <div onClick={onClickAround}>
        <TestDataSetsCatalog />
      </div>
    </MemoryRouter>,
  )
  return log
}

beforeEach(() => {
  api.list.mockResolvedValue({ sets: [SAMPLE] })
  confirm.mockResolvedValue(false)
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('a Set row in the Test Data catalog', () => {
  it("makes the Set's name a link to the Set, in a row of the Sets table", async () => {
    renderPage()
    const link = await screen.findByRole('link', { name: 'Open Set Customers' })
    expect(link).toHaveAttribute('href', SET)
    const table = screen.getByRole('grid', { name: 'Sets' })
    expect(within(table).getByRole('rowheader')).toHaveTextContent('Customers')
    expect(link.closest('[role="row"]')).not.toBeNull()
  })

  it('opens the Set once when the name link is pressed', async () => {
    const user = userEvent.setup()
    const log = renderPage()
    await user.click(await screen.findByRole('link', { name: 'Open Set Customers' }))
    expect(log).toEqual([LIST, SET])
    // One Back must land on the list: a second history entry from the
    // row's own click would leave it on the Set.
    act(() => goBack())
    expect(log.at(-1)).toBe(LIST)
  })

  it("links the used-by count to the Set's tests", async () => {
    renderPage()
    const usedBy = await screen.findByRole('link', { name: /3/ })
    expect(usedBy).toHaveAttribute('href', `${SET}?tab=used-by`)
  })

  it('asks to delete the Set without opening it when Delete is pressed', async () => {
    const user = userEvent.setup()
    const heard = vi.fn()
    const log = renderPage(heard)
    await user.click(await screen.findByRole('button', { name: 'Delete Customers' }))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(heard).not.toHaveBeenCalled()
    expect(log).toEqual([LIST])
  })

  it('opens the Set once on a click elsewhere in the row', async () => {
    const user = userEvent.setup()
    const log = renderPage()
    await user.click(await screen.findByText('12'))
    expect(log).toEqual([LIST, SET])
  })

  it('opens the Set once on Enter on its row', async () => {
    const user = userEvent.setup()
    const log = renderPage()
    const link = await screen.findByRole('link', { name: 'Open Set Customers' })
    ;(link.closest('[role="row"]') as HTMLElement).focus()
    await user.keyboard('{Enter}')
    expect(log).toEqual([LIST, SET])
  })
})
