/**
 * `Badge` offers only soft looks: the four status tones and the six
 * environment tones. The filled and boxed-outline variants, which read as
 * buttons, are gone; the type checker refuses their names, and these tests
 * pin what is left.
 */
import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { Badge } from '../badge'

describe('Badge', () => {
  it('is the gray soft status when given no variant', () => {
    render(<Badge>Neutral</Badge>)
    const badge = screen.getByText('Neutral')
    expect(badge).toHaveClass('rounded-full', 'bg-muted')
    expect(badge).not.toHaveClass('bg-primary')
  })

  it('draws each status tone as a soft pill, never a filled one', () => {
    render(
      <>
        <Badge variant="statusOk">ok</Badge>
        <Badge variant="statusWarn">warn</Badge>
        <Badge variant="statusBad">bad</Badge>
      </>,
    )
    expect(screen.getByText('ok')).toHaveClass('rounded-full', 'bg-green-100')
    expect(screen.getByText('warn')).toHaveClass('rounded-full', 'bg-amber-100')
    expect(screen.getByText('bad')).toHaveClass('rounded-full', 'bg-red-100')
  })

  it('keeps the environment tones for a variant’s environment label', () => {
    render(<Badge variant="production">production</Badge>)
    expect(screen.getByText('production')).toHaveClass('bg-green-500/10')
  })
})
