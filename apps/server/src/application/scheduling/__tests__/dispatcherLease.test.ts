/**
 * Dispatcher claim-lease release wiring.
 *
 * The real-Mongoose `claimAtomic.integration.test.ts` pins the
 * persistence half — the lease blocks a concurrent claim and
 * `releaseLease` clears it. This mocked test pins the OTHER half: that
 * `dispatchSchedule` actually CALLS `releaseLease` on every exit path
 * after a successful claim, so no lease is ever stranded. A stranded
 * lease would block the schedule from firing again until the
 * crash-recovery deadline (`lockedUntil`) — the top risk here — so
 * this test exercises both a happy-path completion and an
 * early-skip (template deleted).
 *
 * Everything heavy (the run pipeline, the admission gate, the repos) is
 * mocked; the assertion target is the call to the service's
 * `releaseLease`. `buildRunRequest` is NOT mocked: the scheduler builds
 * its run through it, and the last block checks a scheduled run carries
 * exactly what that builder produces, pauses included.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mocks ──────────────────────────────────────────────────────────────
vi.mock('../service.js', () => ({
  claimNextRun: vi.fn(),
  releaseLease: vi.fn(async () => {}),
  togglePause: vi.fn(async () => null),
  recordLastRun: vi.fn(async () => {}),
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findById: vi.fn(),
}))
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  findById: vi.fn(),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findById: vi.fn(async () => null),
}))
vi.mock('@server/domain/candidateTests/candidateTestRepository.js', () => ({
  filterIdsInApplication: vi.fn(async (ids: string[]) => ids),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  create: vi.fn(async () => {}),
  updateRunStatus: vi.fn(async () => {}),
}))
vi.mock('@server/domain/scheduledRuns/scheduledRunRepository.js', () => ({
  findById: vi.fn(async () => null),
  listActiveDue: vi.fn(async () => []),
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  // The tests a template chooses all still exist, so the builder keeps them.
  testCaseRepo: { findIdsByApplication: vi.fn(async (_app: string, among?: string[]) => among ?? []) },
}))
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: vi.fn(),
  assertAgentPromptPresent: vi.fn(),
  AgentPromptRequiredError: class AgentPromptRequiredError extends Error {},
}))
vi.mock('@server/application/runs/admissionGate.js', () => ({
  admitRun: vi.fn(async () => {}),
  runKindFromTestCaseIds: vi.fn(() => 'replay'),
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/application/notifications/index.js', () => ({
  notifyEvent: vi.fn(async () => {}),
}))
vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: vi.fn((results: unknown) => results),
  summarizeResults: vi.fn((_results: unknown, summary: unknown) => summary),
}))

const { dispatchSchedule, pollDueSchedules } = await import('../dispatcher.js')
const scheduledRunRepo = await import('@server/domain/scheduledRuns/scheduledRunRepository.js')
const notifications = await import('@server/application/notifications/index.js')
const scheduledRunService = await import('../service.js')
const variantRepo = await import('@server/domain/variants/variantRepository.js')
const applicationRepo = await import('@server/domain/applications/applicationRepository.js')
const runTemplateRepo = await import('@server/domain/runTemplates/runTemplateRepository.js')
const runRepo = await import('@server/domain/testRuns/runRepository.js')
const orchestrator = await import('@server/application/pipeline/orchestrator.js')
const admissionGate = await import('@server/application/runs/admissionGate.js')
const suiteRepo = await import('@server/domain/testSuites/suiteRepository.js')
const { buildRunRequest } = await import('@server/application/runs/buildRunRequest.js')

const claimedReplay = {
  _id: 'sched-1',
  workspaceId: 'ws-1',
  variantId: 'var-1',
  templateId: 'tpl-1',
  templateName: 'Nightly replay',
  createdBy: 'user-1',
  frequency: 'daily',
  endDate: undefined,
}

const variant = {
  _id: 'var-1',
  applicationId: 'app-1',
  workspaceId: 'ws-1',
  name: 'Prod',
  baseUrl: 'https://example.test',
  status: 'active',
  pathPrefix: '',
  browser: 'chromium',
}

const flush = () => new Promise((r) => setImmediate(r))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('dispatchSchedule — claim-lease release', () => {
  it('does not release when the claim is lost (null) — never held the lease', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(null)
    await dispatchSchedule('sched-1')
    expect(scheduledRunService.releaseLease).not.toHaveBeenCalled()
  })

  it('releases the lease on the template-deleted early-return (no run started)', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(variant as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    vi.mocked(runTemplateRepo.findById).mockResolvedValue(null as never)

    await dispatchSchedule('sched-1')

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
    // No run row was created — the lease guards a firing that never ran.
    expect(runRepo.create).not.toHaveBeenCalled()
  })

  it('releases the lease from the completion callback on a terminal status', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(variant as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({
      kind: 'replay',
      workspaceId: 'ws-1',
      variantId: 'var-1',
      testCaseIds: ['tc-1'],
      suiteId: 's-1',
      captureTrace: 'on-failure',
      captureScreenshot: 'on-failure',
      logLevel: 'info',
      testDataMode: 'off',
      healOnFailure: false,
      createIssueOnFailure: false,
      browser: 'chromium',
      playwrightTimeout: 5000,
    } as never)

    // startTestRun: invoke the progress callback with a TERMINAL status
    // (the dispatcher's release point), then resolve.
    vi.mocked(orchestrator.startTestRun).mockImplementation(
      (async (_req: unknown, _cfg: unknown, onProgress: (p: unknown) => Promise<void>) => {
        await onProgress({ status: 'passed', results: [], summary: { total: 0 } })
      }) as never,
    )

    await dispatchSchedule('sched-1')
    await flush()

    expect(runRepo.create).toHaveBeenCalledOnce()
    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
  })

  it('releases the lease from the .catch when the run fails to start', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(variant as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({
      kind: 'replay',
      workspaceId: 'ws-1',
      variantId: 'var-1',
      testCaseIds: ['tc-1'],
      suiteId: 's-1',
      captureTrace: 'on-failure',
      logLevel: 'info',
      testDataMode: 'off',
      browser: 'chromium',
      playwrightTimeout: 5000,
    } as never)

    vi.mocked(orchestrator.startTestRun).mockImplementation(
      (async () => {
        throw new Error('boom — failed to start')
      }) as never,
    )

    await dispatchSchedule('sched-1')
    await flush()

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
  })
})

describe('dispatchSchedule — claim-lease release on throw paths', () => {
  // A non-PlanError throw from the admission gate (e.g. a transient
  // Mongo error while checking plan/concurrency limits) re-raises past
  // the PlanError skip. This path once stranded the lease until
  // `lockedUntil`; now it must release and re-throw.
  it('releases the lease and re-throws when admitRun throws a non-PlanError', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(variant as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({
      kind: 'replay',
      workspaceId: 'ws-1',
      variantId: 'var-1',
      testCaseIds: ['tc-1'],
      suiteId: 's-1',
      captureTrace: 'on-failure',
      logLevel: 'info',
      testDataMode: 'off',
      browser: 'chromium',
      playwrightTimeout: 5000,
    } as never)
    vi.mocked(admissionGate.admitRun).mockRejectedValueOnce(new Error('mongo unreachable'))

    await expect(dispatchSchedule('sched-1')).rejects.toThrow('mongo unreachable')

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
    // No run started — the throw happened before the hand-off.
    expect(runRepo.create).not.toHaveBeenCalled()
  })

  // A repo throw AFTER the request is built but BEFORE hand-off
  // (runRepo.create on a DB/connection error) is the second path that
  // once stranded the lease.
  it('releases the lease and re-throws when runRepo.create rejects', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(variant as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({
      kind: 'replay',
      workspaceId: 'ws-1',
      variantId: 'var-1',
      testCaseIds: ['tc-1'],
      suiteId: 's-1',
      captureTrace: 'on-failure',
      logLevel: 'info',
      testDataMode: 'off',
      browser: 'chromium',
      playwrightTimeout: 5000,
    } as never)
    vi.mocked(runRepo.create).mockRejectedValueOnce(new Error('insert failed'))

    await expect(dispatchSchedule('sched-1')).rejects.toThrow('insert failed')

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
    // The run was never handed off to startTestRun.
    expect(orchestrator.startTestRun).not.toHaveBeenCalled()
  })
})

describe('dispatchSchedule — builds its run with the same builder as manual runs', () => {
  const pacing = { slowMotionMs: 1000, interTestDelayMs: 2000 }
  const templates = {
    replay: { _id: 'tpl-1', kind: 'replay', workspaceId: 'ws-1', variantId: 'var-1', testCaseIds: ['tc-1'], browser: 'chromium', ...pacing },
    generation: { _id: 'tpl-1', kind: 'generation', workspaceId: 'ws-1', variantId: 'var-1', aiInstructions: 'Test sign-in', maxTestCases: 3, ...pacing },
    resume: { _id: 'tpl-1', kind: 'resume', workspaceId: 'ws-1', variantId: 'var-1', maxTestCases: 4, ...pacing },
  }

  beforeEach(() => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(variant as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    vi.mocked(orchestrator.startTestRun).mockResolvedValue(undefined as never)
  })

  it.each(Object.entries(templates))('a scheduled %s run carries both pauses and matches the builder', async (_kind, template) => {
    vi.mocked(runTemplateRepo.findById).mockResolvedValue(template as never)

    await dispatchSchedule('sched-1')
    await flush()

    expect(orchestrator.startTestRun).toHaveBeenCalledOnce()
    const [sent] = vi.mocked(orchestrator.startTestRun).mock.calls[0]
    expect(sent.slowMotionMs).toBe(1000)
    expect(sent.interTestDelayMs).toBe(2000)
    // The whole request, not just the pauses: a field the builder sets
    // and the scheduler dropped is the defect this guards against.
    const direct = await buildRunRequest(sent.id, { templateId: 'tpl-1' })
    expect(sent).toEqual(direct.request)
  })

  it("fails the dispatch, releases the lease and starts no run when the settings belong to another variant", async () => {
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({ ...templates.replay, variantId: 'var-2' } as never)

    await expect(dispatchSchedule('sched-1')).rejects.toThrow("This schedule's run settings belong to a different variant")

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
    expect(runRepo.create).not.toHaveBeenCalled()
    expect(orchestrator.startTestRun).not.toHaveBeenCalled()
  })

  it.each([
    ['belongs to another variant', { _id: 's-other', workspaceId: 'ws-1', variantId: 'var-2', testCaseIds: ['tc-9'] }, 'belongs to a different variant'],
    ['is archived', { _id: 's-other', variantId: 'var-1', name: 'Old', workspaceId: 'ws-1', testCaseIds: ['tc-1'], archivedAt: new Date('2026-01-01') }, 'was archived'],
  ])('fails the dispatch, releases the lease and starts no run when the suite %s', async (_label, suite, message) => {
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({ _id: 'tpl-1', kind: 'replay', workspaceId: 'ws-1', variantId: 'var-1', suiteId: 's-other' } as never)
    vi.mocked(suiteRepo.findById).mockResolvedValue(suite as never)

    await expect(dispatchSchedule('sched-1')).rejects.toThrow(message)

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
    expect(runRepo.create).not.toHaveBeenCalled()
    expect(orchestrator.startTestRun).not.toHaveBeenCalled()
  })
})

// A schedule names a variant by id, and the variant is read without a
// workspace filter. The run is filed and billed under the variant's
// workspace, and the failure alert used to be addressed there too.
describe("dispatchSchedule — a variant in another workspace", () => {
  it("starts no run, and alerts once in the schedule's own workspace, when the variant is in another workspace", async () => {
    vi.mocked(scheduledRunRepo.listActiveDue).mockResolvedValue([{ _id: 'sched-1' }] as never)
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue({ ...variant, workspaceId: 'ws-2' } as never)

    await pollDueSchedules()

    expect(scheduledRunService.releaseLease).toHaveBeenCalledWith('sched-1', expect.any(String))
    expect(applicationRepo.findById).not.toHaveBeenCalled()
    expect(runRepo.create).not.toHaveBeenCalled()
    expect(orchestrator.startTestRun).not.toHaveBeenCalled()
    expect(notifications.notifyEvent).toHaveBeenCalledOnce()
    expect(notifications.notifyEvent).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-1',
      eventType: 'schedule.dispatch_failed',
      payload: expect.objectContaining({ scheduleName: 'Nightly replay', errorMessage: expect.stringContaining("variant wasn't found") }),
    }))
  })

  it('alerts the same way when the variant is gone', async () => {
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    vi.mocked(variantRepo.findById).mockResolvedValue(null as never)

    await dispatchSchedule('sched-1')

    expect(runRepo.create).not.toHaveBeenCalled()
    expect(notifications.notifyEvent).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-1' }))
  })

  it("addresses the failure alert to the schedule's own workspace, not its variant's", async () => {
    vi.mocked(scheduledRunRepo.listActiveDue).mockResolvedValue([{ _id: 'sched-1' }] as never)
    vi.mocked(scheduledRunService.claimNextRun).mockResolvedValue(claimedReplay as never)
    // The schedule's saved variant is elsewhere; the alert must not follow it.
    vi.mocked(scheduledRunRepo.findById).mockResolvedValue({ ...claimedReplay, variantId: 'var-elsewhere' } as never)
    vi.mocked(variantRepo.findById).mockImplementation((async (id: string) =>
      id === 'var-elsewhere' ? { ...variant, _id: id, workspaceId: 'ws-2' } : variant) as never)
    vi.mocked(applicationRepo.findById).mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' } as never)
    // Settings from another variant: the dispatch throws, and the poll alerts.
    vi.mocked(runTemplateRepo.findById).mockResolvedValue({
      _id: 'tpl-1', kind: 'replay', workspaceId: 'ws-1', variantId: 'var-2', testCaseIds: ['tc-1'],
    } as never)

    await pollDueSchedules()

    expect(runRepo.create).not.toHaveBeenCalled()
    expect(notifications.notifyEvent).toHaveBeenCalledOnce()
    expect(notifications.notifyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-1', eventType: 'schedule.dispatch_failed' }),
    )
  })
})
