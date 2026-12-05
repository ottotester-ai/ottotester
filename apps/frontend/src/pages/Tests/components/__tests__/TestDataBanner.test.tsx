/**
 * TestDataBanner — the minimal two-state Test Data pointer.
 *
 * Pins the AC: a one-line pointer with TWO states only —
 *   - uses-a-set → "Uses <name>" + "Open Test Data"
 *   - none / orphaned → "Not set up yet" + "Set up Test Data"
 * and does NOT render the old rows/reuse/removed detail.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getByScript = vi.fn()
const setsList = vi.fn()

vi.mock('@/lib/api', () => ({
  dataBindingsAPI: { getByScript: (...a: unknown[]) => getByScript(...a) },
  testDataSetsAPI: { list: (...a: unknown[]) => setsList(...a) },
}))
vi.mock('@/hooks/useWorkspacePath', () => ({
  useWorkspacePath: () => (p: string) => `/workspaces/w1${p.startsWith('/') ? p : `/${p}`}`,
}))

const { TestDataBanner } = await import('../TestDataBanner.js')

function renderBanner(scriptId: string | undefined) {
  return render(
    <MemoryRouter>
      <TestDataBanner scriptId={scriptId} testCaseId="tc-1" />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  getByScript.mockReset()
  setsList.mockReset()
})

describe('TestDataBanner — two-state pointer', () => {
  it('uses-a-set state: shows "Uses <name>" + "Open Test Data"', async () => {
    getByScript.mockResolvedValue({
      _id: 'b1',
      scriptId: 's1',
      setId: 'set-1',
      wasOrphaned: false,
      consumption: 'reusable',
    })
    setsList.mockResolvedValue({ sets: [{ _id: 'set-1', name: 'Customers', columns: [], rowCount: 3 }] })

    renderBanner('s1')

    expect(await screen.findByText('Customers')).toBeTruthy()
    const openLink = screen.getByText('Open Test Data').closest('a')
    // Opens the Set's data grid (fields + values), carrying the test
    // context so the grid can offer the per-test "How this test uses its
    // data" action — NOT the reuse-settings page directly.
    expect(openLink?.getAttribute('href')).toContain('/test-data/set-1?test=s1')
    expect(openLink?.getAttribute('href')).not.toContain('/bindings/')
    // It must NOT render the removed rows/reuse detail.
    expect(screen.queryByText(/row/i)).toBeNull()
    expect(screen.queryByText('Set up Test Data')).toBeNull()
  })

  it('keeps the "uses a Set" state when the Set-name lookup misses (transient)', async () => {
    // A live, non-orphaned binding must NOT flip to "set up" just because
    // the cheap catalog list failed or didn't include the Set — degrade
    // the name, not the state.
    getByScript.mockResolvedValue({
      _id: 'b1',
      scriptId: 's1',
      setId: 'set-1',
      wasOrphaned: false,
      consumption: 'reusable',
    })
    setsList.mockRejectedValue(new Error('catalog down'))

    renderBanner('s1')

    expect(await screen.findByText('Open Test Data')).toBeTruthy()
    expect(screen.getByText('a Test Data Set')).toBeTruthy()
    expect(screen.queryByText('Set up Test Data')).toBeNull()
  })

  it('none state (no binding): shows "Not set up yet" + "Set up Test Data"', async () => {
    getByScript.mockResolvedValue(null)
    renderBanner('s1')

    expect(await screen.findByText('Set up Test Data')).toBeTruthy()
    expect(screen.getByText('Not set up yet')).toBeTruthy()
    expect(screen.queryByText('Open Test Data')).toBeNull()
  })

  it('orphaned binding falls into the none state (no removed detail in the banner)', async () => {
    getByScript.mockResolvedValue({
      _id: 'b1',
      scriptId: 's1',
      setId: null,
      wasOrphaned: true,
      consumption: 'reusable',
    })
    renderBanner('s1')

    expect(await screen.findByText('Set up Test Data')).toBeTruthy()
    expect(screen.queryByText('Open Test Data')).toBeNull()
    // No "removed" / "deleted" treatment here — recovery lives in the
    // Test Data screens, not the Tests pointer.
    expect(screen.queryByText(/removed|deleted/i)).toBeNull()
  })

  it('unscripted test (no scriptId): shows the set-up pointer without fetching', async () => {
    renderBanner(undefined)
    expect(await screen.findByText('Set up Test Data')).toBeTruthy()
    expect(getByScript).not.toHaveBeenCalled()
  })
})

describe('TestDataBanner — compact variant (header row-2 control)', () => {
  const renderCompact = (scriptId: string | undefined) =>
    render(
      <MemoryRouter>
        <TestDataBanner scriptId={scriptId} testCaseId="tc-1" compact />
      </MemoryRouter>,
    )

  it('bound: "Uses <name>" linking to the same Set data view as the full banner', async () => {
    getByScript.mockResolvedValue({ _id: 'b1', scriptId: 's1', setId: 'set-1', wasOrphaned: false })
    setsList.mockResolvedValue({ sets: [{ _id: 'set-1', name: 'Customers', columns: [], rowCount: 3 }] })

    renderCompact('s1')

    const link = (await screen.findByText(/Uses Customers/)).closest('a')
    expect(link?.getAttribute('href')).toContain('/test-data/set-1?test=s1')
    // No decorative icon and no full-banner "Not set up yet" copy here.
    expect(screen.queryByText('Not set up yet')).toBeNull()
  })

  it('unbound: "Set up Test Data" linking to the catalog', async () => {
    getByScript.mockResolvedValue(null)

    renderCompact('s1')

    const link = (await screen.findByText('Set up Test Data')).closest('a')
    expect(link?.getAttribute('href')).toContain('/test-data')
    expect(link?.getAttribute('href')).not.toContain('?test=')
  })
})
