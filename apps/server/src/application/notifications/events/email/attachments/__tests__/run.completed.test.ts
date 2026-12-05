/**
 * The PDF attached to the email sent when a run finishes prints its times
 * in UTC. One render goes to every recipient, so there is no single
 * reader's zone to use; the PDF names UTC either way. A PDF a reader asks
 * for themselves uses their zone instead (see the PDF route tests).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const m = vi.hoisted(() => ({
  renderRun: vi.fn(),
  renderDetailed: vi.fn(),
  getForUser: vi.fn(),
  resolveTransports: vi.fn(),
}))

vi.mock('@server/application/pdfReports/asEmailAttachment.js', () => ({
  renderRunDetailReportAttachment: m.renderRun,
  renderDetailedTestResultsAttachment: m.renderDetailed,
}))
vi.mock('@server/domain/notifications/notificationPreferenceRepository.js', () => ({
  getForUser: m.getForUser,
}))
vi.mock('@server/db/models/NotificationPreference.js', () => ({
  resolveTransports: m.resolveTransports,
}))
// Pass straight through to the render, so every test renders.
vi.mock('@server/application/pdfReports/runPdfCache.js', () => ({
  getOrRender: (_runId: string, _kind: string, render: () => Promise<Buffer>) => render(),
}))

import { buildRunCompletedAttachments } from '../run.completed.js'

const PDF = { attachment: { filename: 'r.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') }, liveReportUrl: '' }
const ROW = { _id: 'o-1', workspaceId: 'w-1', runId: 'r-1', userId: 'u-1' } as unknown as Parameters<typeof buildRunCompletedAttachments>[0]

beforeEach(() => {
  vi.clearAllMocks()
  m.getForUser.mockResolvedValue(null)
  m.renderRun.mockResolvedValue(PDF)
  m.renderDetailed.mockResolvedValue(PDF)
})

describe('run-finished email PDF', () => {
  it('prints the run summary in UTC', async () => {
    m.resolveTransports.mockReturnValue({ settings: { pdfType: 'summary' } })
    await buildRunCompletedAttachments(ROW)
    expect(m.renderRun).toHaveBeenCalledWith(expect.objectContaining({ timeZone: 'UTC' }))
  })

  it('prints the detailed results in UTC', async () => {
    m.resolveTransports.mockReturnValue({ settings: { pdfType: 'detailed' } })
    await buildRunCompletedAttachments(ROW)
    expect(m.renderDetailed).toHaveBeenCalledWith(expect.objectContaining({ timeZone: 'UTC' }))
    expect(m.renderRun).not.toHaveBeenCalled()
  })
})
