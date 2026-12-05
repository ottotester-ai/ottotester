/**
 * `Chip`, the one place the Tests page's chips get their look.
 *
 * What would break the chips that moved onto it: a ref that doesn't
 * reach the button (the Suites popover is placed from it), an attribute
 * that is dropped (Sources says whether its panel is open), and a link
 * that stops being a link when styled through `asChild` (Test Data).
 */
import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Link } from 'react-router-dom'
import { describe, it, expect } from 'vitest'
import { Chip } from '../chip'

const CHIP_CLASSES =
  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted whitespace-nowrap'

describe('Chip', () => {
  it('renders a button with the chip classes, and adds no type of its own', () => {
    render(<Chip title="Suites this test is in">Suites</Chip>)
    const chip = screen.getByRole('button', { name: 'Suites' })
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.className).toBe(CHIP_CLASSES)
    expect(chip).toHaveAttribute('title', 'Suites this test is in')
    expect(chip).not.toHaveAttribute('type')
  })

  it("hands its button to the caller's ref", () => {
    const ref = createRef<HTMLButtonElement>()
    render(<Chip ref={ref}>Suites</Chip>)
    expect(ref.current).toBe(screen.getByRole('button', { name: 'Suites' }))
  })

  it('passes other attributes through, such as aria-expanded', () => {
    render(<Chip type="button" aria-expanded={true}>Sources:</Chip>)
    const chip = screen.getByRole('button', { name: 'Sources:' })
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    expect(chip).toHaveAttribute('type', 'button')
  })

  it("adds the caller's classes to its own", () => {
    render(<Chip className="ml-2">Needs</Chip>)
    expect(screen.getByRole('button', { name: 'Needs' }).className).toBe(`${CHIP_CLASSES} ml-2`)
  })

  it('with asChild, styles a router link and keeps its destination and children', () => {
    render(
      <MemoryRouter>
        <Chip asChild>
          <Link to="/test-data/set-1?test=script-1" title="Uses Employees">
            <span className="text-muted-foreground font-normal">Test Data</span>
            <span className="truncate max-w-[10rem]">Uses Employees</span>
          </Link>
        </Chip>
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: /Test Data/ })
    expect(link.tagName).toBe('A')
    expect(link).toHaveAttribute('href', '/test-data/set-1?test=script-1')
    expect(link).toHaveAttribute('title', 'Uses Employees')
    expect(link.className).toBe(CHIP_CLASSES)
    expect(screen.queryByRole('button')).toBeNull()
    const label = link.querySelector('span.truncate')
    expect(label?.textContent).toBe('Uses Employees')
    expect(label?.className).toBe('truncate max-w-[10rem]')
  })
})
