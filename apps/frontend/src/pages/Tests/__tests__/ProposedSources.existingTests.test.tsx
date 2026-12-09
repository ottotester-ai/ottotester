/**
 * The Sources row on the Proposed tab gains Add existing tests: last in
 * the row, after Import issues, with a tooltip like the other source
 * buttons, opening the dialog the Tests page holds. The document list is
 * replaced so only the row's buttons render.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { ReactNode } from 'react'

vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: ({ moreActions }: { moreActions?: ReactNode }) => <div data-testid="row">{moreActions}</div>,
}))
vi.mock('@/hooks/useTrackerDescriptors', () => ({
  useTrackerDescriptors: () => [],
  trackerNameList: () => 'your issue tracker',
  trackerWords: () => ({}),
}))

const { ProposedSources } = await import('../ProposedSources')

describe('the Sources row', () => {
  it('puts Add existing tests after Import issues, with its tooltip, and opens the dialog', async () => {
    const onAddExistingTests = vi.fn()
    render(
      <MemoryRouter>
        <ProposedSources
          appId="app-1"
          appName="Grants"
          docs={[]}
          totalOriginalCapBytes={25 * 1024 * 1024}
          onDocumentsChange={() => {}}
          issueSource={{ kind: 'noConnection' }}
          onIssueSettingsChange={() => {}}
          onAddExistingTests={onAddExistingTests}
        />
      </MemoryRouter>,
    )
    const buttons = within(screen.getByTestId('row')).getAllByRole('button').map(b => b.textContent)
    expect(buttons).toEqual(['Import issues', 'Add existing tests'])

    const add = screen.getByRole('button', { name: 'Add existing tests' })
    await userEvent.hover(add)
    expect(await screen.findByText(
      'Add a zip of your Playwright tests. Each test becomes a proposed test, which keeps its checks where it can. Your code is read, never run.',
    )).toBeInTheDocument()

    await userEvent.click(add)
    expect(onAddExistingTests).toHaveBeenCalledTimes(1)
  })
})
