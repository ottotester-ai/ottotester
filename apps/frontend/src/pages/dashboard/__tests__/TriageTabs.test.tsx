/**
 * TriageTabs rendering tests — covers the Sentry-style tabs
 * acceptance: bucket counts as badges, active tab indicator, the
 * Skipped tab being hidden when its count is 0.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TriageTabs } from '../components/TriageTabs'
import type { TriageBucketKey, TriageBucketMeta } from '@/types'

function mkMeta(counts: Partial<Record<TriageBucketKey, number>>): Record<TriageBucketKey, TriageBucketMeta> {
  const keys: TriageBucketKey[] = [
    'newFailures',
    'persistentFailures',
    'flaky',
    'skipped',
    'resolved',
    'all',
  ]
  const out = {} as Record<TriageBucketKey, TriageBucketMeta>
  for (const k of keys) {
    out[k] = { total: counts[k] ?? 0, returned: counts[k] ?? 0 }
  }
  return out
}

describe('TriageTabs', () => {
  it('renders all six buckets with their counts as badges', () => {
    const meta = mkMeta({
      newFailures: 3,
      persistentFailures: 5,
      flaky: 2,
      skipped: 1,
      resolved: 4,
      all: 15,
    })
    render(
      <TriageTabs active="newFailures" bucketMeta={meta} onChange={vi.fn()} />,
    )
    expect(screen.getByTestId('triage-tab-newFailures')).toHaveTextContent('3')
    expect(screen.getByTestId('triage-tab-persistentFailures')).toHaveTextContent('5')
    expect(screen.getByTestId('triage-tab-flaky')).toHaveTextContent('2')
    expect(screen.getByTestId('triage-tab-skipped')).toHaveTextContent('1')
    expect(screen.getByTestId('triage-tab-resolved')).toHaveTextContent('4')
    expect(screen.getByTestId('triage-tab-all')).toHaveTextContent('15')
  })

  it('hides the Skipped tab when its count is 0', () => {
    const meta = mkMeta({ newFailures: 3, skipped: 0 })
    render(
      <TriageTabs active="newFailures" bucketMeta={meta} onChange={vi.fn()} />,
    )
    expect(screen.queryByTestId('triage-tab-skipped')).not.toBeInTheDocument()
  })

  it('keeps Skipped while it is picked, even at 0, so the row keeps a Tab stop', async () => {
    const user = userEvent.setup()
    const meta = mkMeta({ newFailures: 3, skipped: 0 })
    render(<TriageTabs active="skipped" bucketMeta={meta} onChange={vi.fn()} />)
    expect(screen.getByTestId('triage-tab-skipped').querySelector('input')).toBeChecked()
    await user.tab()
    expect(screen.getByTestId('triage-tab-skipped').querySelector('input')).toHaveFocus()
  })

  it('shows the active bucket as picked', () => {
    const meta = mkMeta({ newFailures: 3, persistentFailures: 5 })
    render(
      <TriageTabs active="persistentFailures" bucketMeta={meta} onChange={vi.fn()} />,
    )
    expect(screen.getByTestId('triage-tab-persistentFailures').querySelector('input')).toBeChecked()
    expect(screen.getByTestId('triage-tab-newFailures').querySelector('input')).not.toBeChecked()
  })

  it('calls onChange when a different tab is clicked', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const meta = mkMeta({ newFailures: 3, persistentFailures: 5 })
    render(
      <TriageTabs active="newFailures" bucketMeta={meta} onChange={onChange} />,
    )
    await user.click(screen.getByTestId('triage-tab-persistentFailures'))
    expect(onChange).toHaveBeenCalledWith('persistentFailures')
  })

  it('still renders other zero-count buckets (only Skipped is conditionally hidden)', () => {
    const meta = mkMeta({})  // all zero
    render(
      <TriageTabs active="newFailures" bucketMeta={meta} onChange={vi.fn()} />,
    )
    expect(screen.getByTestId('triage-tab-newFailures')).toBeInTheDocument()
    expect(screen.getByTestId('triage-tab-persistentFailures')).toBeInTheDocument()
    expect(screen.getByTestId('triage-tab-flaky')).toBeInTheDocument()
    expect(screen.queryByTestId('triage-tab-skipped')).not.toBeInTheDocument()
    expect(screen.getByTestId('triage-tab-resolved')).toBeInTheDocument()
    expect(screen.getByTestId('triage-tab-all')).toBeInTheDocument()
  })
})
