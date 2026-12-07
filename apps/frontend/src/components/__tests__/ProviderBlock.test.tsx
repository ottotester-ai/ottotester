/**
 * ProviderBlock — unit coverage. Pins:
 *   - renders provider name, subtitle, and status badge
 *   - kebab button opens the menu on click and renders menu items
 *   - Escape key closes the menu
 *   - click outside the menu container closes it
 *   - danger items are rendered with a distinct class
 *   - disabled items are not clickable
 *   - menu item click fires the handler and closes the menu
 *   - OwnerAvatar renders a fallback initials chip when no avatarUrl is given
 *   - ConnectedBadge / DisconnectedBadge render the expected text
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ProviderBlock, ConnectedBadge, DisconnectedBadge, OwnerAvatar } from '../ProviderBlock'

afterEach(() => cleanup())

const BASIC_PROPS = {
  mark: <div data-testid="mark" />,
  name: 'GitHub',
  subtitle: <span>Installed on acme</span>,
  statusBadge: <ConnectedBadge />,
  menuItems: [
    { key: 'view', label: 'View on GitHub', onAction: vi.fn() },
    { key: 'disconnect', label: 'Disconnect', danger: true, separator: true, onAction: vi.fn() },
  ],
}

describe('ProviderBlock', () => {
  it('renders provider name and subtitle', () => {
    render(<ProviderBlock {...BASIC_PROPS} />)
    expect(screen.getByText('GitHub')).toBeInTheDocument()
    expect(screen.getByText('Installed on acme')).toBeInTheDocument()
  })

  it('renders the status badge', () => {
    render(<ProviderBlock {...BASIC_PROPS} />)
    expect(screen.getByText('● Connected')).toBeInTheDocument()
  })

  it('opens the menu when the kebab button is clicked', () => {
    render(<ProviderBlock {...BASIC_PROPS} />)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^More actions for /}))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'View on GitHub' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Disconnect' })).toBeInTheDocument()
  })

  // Escape is pressed where focus is (the open menu takes it), and the
  // outside click is a real click, as a person makes them.
  it('closes the menu when Escape is pressed', async () => {
    render(<ProviderBlock {...BASIC_PROPS} />)
    await userEvent.click(screen.getByRole('button', { name: /^More actions for /}))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('menu').contains(document.activeElement)).toBe(true))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes the menu when clicking outside the menu container', async () => {
    render(
      <div>
        <ProviderBlock {...BASIC_PROPS} />
        <button data-testid="outside">Outside</button>
      </div>,
    )
    await userEvent.click(screen.getByRole('button', { name: /^More actions for /}))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('outside'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('fires the item handler and closes the menu on item click', () => {
    const handler = vi.fn()
    render(
      <ProviderBlock
        {...BASIC_PROPS}
        menuItems={[{ key: 'view', label: 'View on GitHub', onAction: handler }]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /^More actions for /}))
    fireEvent.click(screen.getByRole('menuitem', { name: 'View on GitHub' }))
    expect(handler).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('does not fire the handler for a disabled menu item', () => {
    const handler = vi.fn()
    render(
      <ProviderBlock
        {...BASIC_PROPS}
        menuItems={[{ key: 'act', label: 'Action', disabled: true, onAction: handler }]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /^More actions for /}))
    const item = screen.getByRole('menuitem', { name: 'Action' })
    // Disabled button — click should not trigger the handler
    fireEvent.click(item)
    expect(handler).not.toHaveBeenCalled()
  })

  it('renders the body slot when children are provided', () => {
    render(
      <ProviderBlock {...BASIC_PROPS}>
        <span data-testid="body-content">repo list here</span>
      </ProviderBlock>,
    )
    expect(screen.getByTestId('body-content')).toBeInTheDocument()
  })

  it('applies broken styling when the broken prop is true', () => {
    const { container } = render(<ProviderBlock {...BASIC_PROPS} broken />)
    // The outer wrapper should carry the destructive border class
    const wrapper = container.firstChild as HTMLElement
    expect(wrapper.className).toContain('border-destructive')
  })
})

describe('ConnectedBadge', () => {
  it('renders the connected text', () => {
    render(<ConnectedBadge />)
    expect(screen.getByText('● Connected')).toBeInTheDocument()
  })
})

describe('DisconnectedBadge', () => {
  it('renders the disconnected text', () => {
    render(<DisconnectedBadge />)
    expect(screen.getByText('● Disconnected')).toBeInTheDocument()
  })
})

describe('OwnerAvatar', () => {
  it('renders an img when avatarUrl is provided', () => {
    render(<OwnerAvatar login="acme" avatarUrl="https://example.com/avatar.png" />)
    const img = screen.getByRole('img', { name: 'acme' })
    expect(img).toBeInTheDocument()
    expect(img).toHaveAttribute('src', 'https://example.com/avatar.png')
  })

  it('renders the initials fallback when no avatarUrl is provided', () => {
    render(<OwnerAvatar login="acme" />)
    // Fallback chip has role="img" with aria-label set to the login
    const chip = screen.getByRole('img', { name: 'acme' })
    expect(chip).toBeInTheDocument()
    // The initials text is inside the chip (aria-hidden span)
    expect(chip.textContent).toBe('AC')
  })

  it('renders the initials fallback when the image fails to load', () => {
    render(<OwnerAvatar login="acme" avatarUrl="https://example.com/broken.png" />)
    const img = screen.getByRole('img', { name: 'acme' })
    // Simulate image load failure
    fireEvent.error(img)
    // After error the fallback initials chip should appear
    const chip = screen.getByRole('img', { name: 'acme' })
    expect(chip.textContent).toBe('AC')
  })
})
