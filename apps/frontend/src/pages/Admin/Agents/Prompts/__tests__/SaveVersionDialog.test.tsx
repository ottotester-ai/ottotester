/**
 * SaveVersionDialog — pre-fill semantics, commit-message required,
 * publish-immediately checkbox toggles the submit label, onSubmit
 * payload shape.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SaveVersionDialog } from '../SaveVersionDialog'

describe('SaveVersionDialog', () => {
  it('pre-fills with empty message + publish on; shows the next version preview', () => {
    render(
      <SaveVersionDialog
        open
        onOpenChange={() => {}}
        nextVersionPreview={9}
        onSubmit={async () => {}}
      />,
    )
    expect(screen.getByText(/Will become v9/)).toBeInTheDocument()
    expect((screen.getByLabelText(/Commit message/) as HTMLInputElement).value).toBe('')
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByRole('button', { name: /Save & publish/ })).toBeDisabled()
  })

  it('enables Save once commitMessage is non-blank', async () => {
    const user = userEvent.setup()
    render(
      <SaveVersionDialog
        open
        onOpenChange={() => {}}
        nextVersionPreview={9}
        onSubmit={async () => {}}
      />,
    )
    await user.type(screen.getByLabelText(/Commit message/), 'iteration')
    expect(screen.getByRole('button', { name: /Save & publish/ })).toBeEnabled()
  })

  it('toggles to "Save as draft" when publish is unchecked', async () => {
    const user = userEvent.setup()
    render(
      <SaveVersionDialog
        open
        onOpenChange={() => {}}
        nextVersionPreview={9}
        onSubmit={async () => {}}
      />,
    )
    await user.type(screen.getByLabelText(/Commit message/), 'draft')
    await user.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('button', { name: /Save as draft/ })).toBeEnabled()
  })

  it('calls onSubmit with trimmed message + publish flag + optional details', async () => {
    const onSubmit = vi.fn(async () => {})
    const user = userEvent.setup()
    render(
      <SaveVersionDialog
        open
        onOpenChange={() => {}}
        nextVersionPreview={9}
        onSubmit={onSubmit}
      />,
    )
    await user.type(screen.getByLabelText(/Commit message/), '  trimmed-message  ')
    await user.type(screen.getByLabelText(/Details/), 'longer description')
    await user.click(screen.getByRole('button', { name: /Save & publish/ }))
    expect(onSubmit).toHaveBeenCalledWith({
      commitMessage: 'trimmed-message',
      details: 'longer description',
      publish: true,
    })
  })

  it('omits details when only whitespace', async () => {
    const onSubmit = vi.fn(async () => {})
    const user = userEvent.setup()
    render(
      <SaveVersionDialog
        open
        onOpenChange={() => {}}
        nextVersionPreview={9}
        onSubmit={onSubmit}
      />,
    )
    await user.type(screen.getByLabelText(/Commit message/), 'subject')
    await user.type(screen.getByLabelText(/Details/), '   ')
    await user.click(screen.getByRole('button', { name: /Save & publish/ }))
    expect(onSubmit).toHaveBeenCalledWith({
      commitMessage: 'subject',
      details: undefined,
      publish: true,
    })
  })
})
