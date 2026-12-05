import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { PromptHints } from '@/components/PromptHints'

describe('PromptHints', () => {
  it('renders the three kind-of-tests chips; tapping seeds the starter phrase', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()
    render(<PromptHints onInsert={onInsert} onUseExample={() => {}} />)

    for (const label of ['Happy path', 'Negative', 'Edge cases']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
    await user.click(screen.getByRole('button', { name: 'Happy path' }))
    expect(onInsert).toHaveBeenCalledWith('Create happy-path test cases for ')
  })

  it('renders no "Areas to test" row at all', () => {
    // The row was seeded from the scanner's discovered pages, which came from
    // a regex over every anchor on the landing page — link prose, not areas.
    // Removed along with the extraction behind it; this asserts it stays gone.
    render(<PromptHints domain="patent-search" onInsert={() => {}} onUseExample={() => {}} />)
    expect(screen.queryByText(/areas to test/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/from your app/i)).not.toBeInTheDocument()
  })

  it('"Use this" calls onUseExample with the tailored example', async () => {
    const user = userEvent.setup()
    const onUseExample = vi.fn()
    render(<PromptHints domain="patent-search" onInsert={() => {}} onUseExample={onUseExample} />)
    await user.click(screen.getByRole('button', { name: /use this/i }))
    expect(onUseExample).toHaveBeenCalledWith(
      'Create happy-path test cases for the main flows of your patent-search app, plus a negative test for invalid input.',
    )
  })
})
