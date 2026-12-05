/**
 * EmptyState — variant tests.
 *
 * Pins the four behaviors callers depend on:
 *   - title + body always render
 *   - icon renders when provided (and only then)
 *   - action renders as a Button when `onClick` is provided
 *   - action renders as a router Link when `to` is provided
 *
 * Router-link rendering uses a MemoryRouter wrapper so the `to` path
 * variant doesn't crash from missing router context.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import { Globe } from 'lucide-react'

import { EmptyState } from '../emptyState'

function inRouter(node: React.ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>)
}

describe('EmptyState', () => {
  it('renders title + body without an icon or action', () => {
    render(<EmptyState title="No apps yet" body="Create your first app to start." />)
    expect(screen.getByText('No apps yet')).toBeInTheDocument()
    expect(screen.getByText(/Create your first app/)).toBeInTheDocument()
    // No button means no action was rendered.
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('renders the icon when provided', () => {
    const { container } = render(
      <EmptyState title="No apps yet" body="Create your first app." icon={Globe} />,
    )
    // Lucide renders inline SVG; check the SVG node exists.
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
  })

  it('does NOT render an SVG when icon is omitted', () => {
    const { container } = render(
      <EmptyState title="No apps yet" body="Create your first app." />,
    )
    expect(container.querySelector('svg')).toBeNull()
  })

  it('renders an onClick action as a button and fires the callback', () => {
    const handler = vi.fn()
    render(
      <EmptyState
        title="No apps yet"
        body="Create your first app."
        action={{ label: 'Create app', onClick: handler }}
      />,
    )
    const button = screen.getByRole('button', { name: 'Create app' })
    fireEvent.click(button)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('renders a `to` action as a router link with the correct href', () => {
    inRouter(
      <EmptyState
        title="No tests yet"
        body="Pick a starting point."
        action={{ label: 'Go to Start', to: '/runner' }}
      />,
    )
    const link = screen.getByRole('link', { name: 'Go to Start' })
    expect(link).toHaveAttribute('href', '/runner')
  })
})
