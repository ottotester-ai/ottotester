/**
 * Header — top-nav Help icon wiring.
 *
 * Pins the bridge from the Header's HelpCircle button to the
 * in-app HelpPanel side drawer:
 *   - default state: HelpPanel mounted with `open={false}` and the
 *     verb-first 'how-to' hub as the landing slug
 *   - clicking the Help button flips HelpPanel to `open={true}`
 *   - the button carries an accessible label ('Open help') so
 *     screen readers announce its purpose, not the icon shape
 *
 * Separate from Header.picker.test.tsx / Header.superadmin.test.tsx
 * by the same isolation principle that already splits those — each
 * file mocks the hook surface it cares about; mixing surfaces would
 * make the mocks fight each other.
 *
 * HelpPanel is mocked rather than rendered. The component itself has
 * its own smoke tests; this file's job is to assert the BRIDGE (does
 * the click open the panel with the right slug?), not the panel's
 * internals.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUseAppContextOptional = vi.fn<() => unknown>(() => null)

vi.mock('@/hooks/useCanAccessAdmin', () => ({ useCanAccessAdmin: () => false }))
vi.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}))
vi.mock('@/hooks/useAppContext', () => ({
  useAppContextOptional: () => mockUseAppContextOptional(),
}))
vi.mock('@/auth/authClient', () => ({
  authClient: { signOut: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('../OrgWorkspacePicker', () => ({
  OrgWorkspacePicker: () => <div data-testid="org-workspace-picker" />,
}))

// HelpPanel mock — exposes the `open` + `slug` props on a data-attr
// so the test can read them without rendering the real drawer.
// Same shape as the OrgWorkspacePicker mock in Header.picker.test.tsx.
vi.mock('@/help/HelpPanel', () => ({
  HelpPanel: (props: { slug: string; open: boolean; onOpenChange: (v: boolean) => void }) => (
    <div
      data-testid="help-panel"
      data-slug={props.slug}
      data-open={String(props.open)}
    >
      [help-panel mock]
    </div>
  ),
}))

const { Header } = await import('../Header')

beforeEach(() => {
  mockUseAppContextOptional.mockReset()
  mockUseAppContextOptional.mockReturnValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderHeader() {
  return render(
    <MemoryRouter>
      <Header onMenuClick={vi.fn()} />
    </MemoryRouter>,
  )
}

describe('Header — top-nav Help icon', () => {
  it('mounts HelpPanel closed with slug="how-to" by default', () => {
    renderHeader()
    const panel = screen.getByTestId('help-panel')
    expect(panel).toBeInTheDocument()
    expect(panel).toHaveAttribute('data-slug', 'how-to')
    expect(panel).toHaveAttribute('data-open', 'false')
  })

  it('opens HelpPanel when the Help button is clicked', () => {
    renderHeader()
    expect(screen.getByTestId('help-panel')).toHaveAttribute('data-open', 'false')
    // The Help button is identified by its aria-label so the test
    // is robust against icon swaps. If a future PR replaces
    // HelpCircle with a different icon, this assertion still holds
    // as long as the aria-label stays 'Open help'.
    const helpButton = screen.getByRole('button', { name: 'Open help' })
    fireEvent.click(helpButton)
    expect(screen.getByTestId('help-panel')).toHaveAttribute('data-open', 'true')
  })

  it('keeps the panel slug = how-to even after clicking (the slug is a constant)', () => {
    // Belt-and-braces: re-clicking the button or any re-render
    // shouldn't drift the slug. The default landing is `how-to`
    // until a future PR adds context-aware slug switching.
    renderHeader()
    const helpButton = screen.getByRole('button', { name: 'Open help' })
    fireEvent.click(helpButton)
    expect(screen.getByTestId('help-panel')).toHaveAttribute('data-slug', 'how-to')
  })
})
