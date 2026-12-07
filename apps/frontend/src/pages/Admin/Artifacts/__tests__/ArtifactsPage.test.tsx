/**
 * /admin/artifacts — the page in both storage choices.
 *
 * Disk (every self-hosted install): the page names the folder, says the
 * daily Run file cleanup deletes old runs, counts disk use, and shows
 * nothing about a bucket. S3 (our hosted instance): the bucket, its
 * expiry rule and "Retry sync" render as before.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AdminRunArtifactsRetention } from '@/lib/api'

const apiState = vi.hoisted(() => ({
  getRetention: vi.fn(),
  setRetention: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminRunArtifactsAPI: {
      getRetention: apiState.getRetention,
      setRetention: apiState.setRetention,
    },
  }
})

import { ArtifactsPage } from '../index'

function retention(over: Partial<AdminRunArtifactsRetention>): AdminRunArtifactsRetention {
  return {
    maxAgeDays: 90,
    source: 'default',
    softCapDays: 83,
    store: 's3',
    diskFolder: null,
    bucket: 'ottotester-prod-artifacts',
    lifecycle: { configured: true, appliedMaxAgeDays: 90, enabled: true },
    stats: {
      objects: 1200,
      totalBytes: 2048,
      largestObjectBytes: 1024,
      refreshedAt: new Date().toISOString(),
    },
    range: { min: 7, max: 3650 },
    traceRetentionDays: 60,
    traceSource: 'default',
    traceRange: { min: 1, max: 3650 },
    ...over,
  }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ArtifactsPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ArtifactsPage on a disk install', () => {
  beforeEach(() => {
    apiState.getRetention.mockResolvedValue(
      retention({
        store: 'disk',
        diskFolder: '/data/artifacts',
        bucket: null,
        lifecycle: { skipped: 'disk-store' },
      }),
    )
  })

  it('says where files are kept and that the daily cleanup deletes old runs', async () => {
    renderPage()
    expect(await screen.findByText('Where files are kept')).toBeInTheDocument()
    expect(screen.getByText('/data/artifacts')).toBeInTheDocument()
    expect(screen.getByText(/Finished runs are deleted every day once older than 90 days/)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Run file cleanup' })
    expect(link).toHaveAttribute('href', '/admin/scheduled-jobs/traceRetentionSweep')
    expect(screen.getByText(/After 83 days, a week before the files are deleted/)).toBeInTheDocument()
    expect(
      screen.getByText(/A daily cleanup deletes finished runs older than this from this server's disk/),
    ).toBeInTheDocument()
  })

  it('counts disk use in files', async () => {
    renderPage()
    expect(await screen.findByText('Disk use')).toBeInTheDocument()
    expect(screen.getByText('Files')).toBeInTheDocument()
    expect(screen.getByText('Oldest file')).toBeInTheDocument()
    expect(screen.getByText('Largest file')).toBeInTheDocument()
    expect(screen.getByText(/Counted from the folder above/)).toBeInTheDocument()
  })

  it('shows nothing about a bucket', async () => {
    renderPage()
    await screen.findByText('Disk use')
    for (const s3Only of ['Bucket', 'S3 lifecycle', 'Backend serving cap', 'Bucket statistics']) {
      expect(screen.queryByText(s3Only)).not.toBeInTheDocument()
    }
    expect(screen.queryByText(/S3 sync failed/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry sync/ })).not.toBeInTheDocument()
  })
})

describe('ArtifactsPage on S3', () => {
  it('shows the bucket, the expiry rule and the serving cap as before', async () => {
    apiState.getRetention.mockResolvedValue(retention({}))
    renderPage()
    expect(await screen.findByText('ottotester-prod-artifacts')).toBeInTheDocument()
    expect(screen.getByText('S3 lifecycle')).toBeInTheDocument()
    expect(screen.getByText(/Deletes objects > 90 days/)).toBeInTheDocument()
    expect(screen.getByText('Backend serving cap')).toBeInTheDocument()
    expect(screen.getByText('Bucket statistics')).toBeInTheDocument()
    expect(screen.queryByText('Where files are kept')).not.toBeInTheDocument()
  })

  it('offers Retry sync when the last apply could not update the bucket', async () => {
    apiState.getRetention.mockResolvedValue(retention({ lifecycleError: 'AccessDenied' }))
    renderPage()
    expect(await screen.findByText('S3 sync failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry sync' })).toBeInTheDocument()
  })
})

describe('ArtifactsPage retention box', () => {
  it('is named with its unit, and turns Apply on while the box still has focus', async () => {
    apiState.getRetention.mockResolvedValue(retention({}))
    renderPage()
    const box = await screen.findByRole('textbox', { name: 'Keep run artifacts for days' })
    const apply = screen.getAllByRole('button', { name: 'Apply' })[0]!
    expect(apply).toBeDisabled()
    await userEvent.clear(box)
    await userEvent.type(box, '120')
    expect(document.activeElement).toBe(box)
    expect(apply).toBeEnabled()
  })
})
