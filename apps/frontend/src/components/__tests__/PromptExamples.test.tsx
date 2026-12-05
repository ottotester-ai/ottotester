import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { PromptExamples } from '@/components/PromptExamples'
import { PROMPT_EXAMPLES } from '@/lib/promptHints'

describe('PromptExamples', () => {
  it('renders the three kinds, the where-to-start tip, and a Steps line per example', () => {
    render(<PromptExamples onUse={() => {}} />)
    expect(screen.getByText('Happy path')).toBeInTheDocument()
    expect(screen.getByText('Negative')).toBeInTheDocument()
    expect(screen.getByText('Edge case')).toBeInTheDocument()
    // The principle the examples teach.
    expect(screen.getByText(/where to start/i)).toBeInTheDocument()
    // One "Steps:" line per example.
    expect(screen.getAllByText(/^Steps:/).length).toBe(PROMPT_EXAMPLES.length)
  })

  it('every example prompt names a concrete starting page (the lesson — no vague prompts)', () => {
    // Each prompt must reference a NAMED entry page so the planner has
    // somewhere to begin (a past catch: "no planner can discern the
    // start"). Require an actual "<name> page", not just a loose "on the …".
    for (const ex of PROMPT_EXAMPLES) {
      expect(ex.prompt).toMatch(/\b(home|sign-in|search|sign-up|results?|checkout|account|landing)\s+page\b/i)
    }
  })

  it('"Use this" calls onUse with that example\'s full prompt sentence', async () => {
    const user = userEvent.setup()
    const onUse = vi.fn()
    render(<PromptExamples onUse={onUse} />)
    const buttons = screen.getAllByRole('button', { name: 'Use this' })
    expect(buttons).toHaveLength(PROMPT_EXAMPLES.length)
    await user.click(buttons[0])
    expect(onUse).toHaveBeenCalledWith(PROMPT_EXAMPLES[0].prompt)
  })
})
