import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { AdvancedSettingsNotice } from '../AdvancedSettingsNotice'

describe('AdvancedSettingsNotice', () => {
  it('renders the plain caution copy as a note', () => {
    render(<AdvancedSettingsNotice />)
    const note = screen.getByRole('note')
    expect(note).toHaveTextContent(/These are advanced settings/i)
    expect(note).toHaveTextContent(/affect your tests' quality and cost/i)
  })
})
