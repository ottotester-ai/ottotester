/**
 * Per-event renderer tests. Renderers are pure functions
 * of the outbox row; the tests assert the rendered shape (title +
 * body + deepLinkPath) for each event type.
 *
 * No mocks needed — renderers don't touch any external state.
 */
import { describe, expect, it } from 'vitest'

import { getRenderer } from '../events/index.js'
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

function rowFor(eventType: NotificationOutboxRow['eventType'], overrides: Partial<NotificationOutboxRow> = {}): NotificationOutboxRow {
  return {
    _id: 'outbox-1',
    userId: 'u-1',
    eventType,
    transport: 'inApp',
    severity: 'info',
    payload: {},
    status: 'inFlight',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

describe('renderRunFailed', () => {
  it('renders crash phrasing when errorMessage is set', () => {
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { errorMessage: 'boom — DB unreachable' },
    }))

    expect(out.title).toMatch(/crashed/i)
    expect(out.body).toContain('boom')
    expect(out.deepLinkPath).toBe('/workspaces/w-1/variants/v-1/runs/r-1')
  })

  it('renders failure count phrasing when no errorMessage', () => {
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { failedCount: 3, totalCount: 12, applicationName: 'Acme' },
    }))

    expect(out.title).toContain('failed')
    expect(out.title).toContain('Acme')
    expect(out.body).toBe('3 of 12 tests failed')
  })

  it('says a sign-in or setup step failed, alone when no test failed', () => {
    const only = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1', variantId: 'v-1', runId: 'r-1',
      payload: { failedCount: 0, totalCount: 4, setupFailedCount: 1 },
    }))
    expect(only.title).toContain('failed')
    expect(only.body).toBe('A sign-in or setup step failed, so the tests that need it did not run.')

    const both = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1', variantId: 'v-1', runId: 'r-1',
      payload: { failedCount: 1, totalCount: 4, setupFailedCount: 2 },
    }))
    expect(both.body).toBe('1 of 4 tests failed. 2 sign-in or setup steps failed, so the tests that need them did not run.')
  })

  it('adds the not-written sentence after the counts', () => {
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1', variantId: 'v-1', runId: 'r-1',
      payload: { failedCount: 1, totalCount: 4, generationFailedCount: 2 },
    }))
    expect(out.body).toBe('1 of 4 tests failed. 2 tests were not written, so they did not run.')
  })

  it('says how many were not written after the crash reason too', () => {
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1', variantId: 'v-1', runId: 'r-1',
      payload: { errorMessage: 'The browser closed', generationFailedCount: 1 },
    }))
    expect(out.title).toContain('crashed')
    expect(out.body).toBe('The browser closed. 1 test was not written, so it did not run.')
  })

  it('truncates very long error messages', () => {
    const long = 'x'.repeat(200)
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { errorMessage: long },
    }))

    expect(out.body.length).toBeLessThanOrEqual(120)
    expect(out.body.endsWith('…')).toBe(true)
  })

  it('omits deepLinkPath when workspaceId is missing entirely', () => {
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      payload: { failedCount: 1, totalCount: 5 },
    }))
    expect(out.deepLinkPath).toBeUndefined()
  })

  it('falls back to /results when workspaceId is set but variantId/runId are not', () => {
    const out = getRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      payload: { failedCount: 1, totalCount: 5 },
    }))
    expect(out.deepLinkPath).toBe('/workspaces/w-1/results')
  })
})

describe('renderRunCompleted', () => {
  it('adds the setup sentence after the counts when a sign-in or setup step failed', () => {
    const out = getRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      payload: { passedCount: 0, failedCount: 0, skippedCount: 4, totalCount: 4, setupFailedCount: 1 },
    }))
    expect(out.body).toBe('0 passed, 0 failed of 4 tests. A sign-in or setup step failed, so the tests that need it did not run.')
  })

  it('adds the not-written sentence when a test was not written', () => {
    const out = getRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      payload: { passedCount: 4, failedCount: 0, skippedCount: 0, totalCount: 4, generationFailedCount: 1 },
    }))
    expect(out.body).toBe('4 passed, 0 failed of 4 tests. 1 test was not written, so it did not run.')
  })

  it('says only the counts when no setup step failed', () => {
    const out = getRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      payload: { passedCount: 4, failedCount: 0, skippedCount: 0, totalCount: 4 },
    }))
    expect(out.body).toBe('4 passed, 0 failed of 4 tests')
  })
})

describe('renderRunRegressed', () => {
  it('pluralizes correctly', () => {
    const out1 = getRenderer('run.regressed')(rowFor('run.regressed', {
      workspaceId: 'w-1',
      runId: 'r-1',
      payload: { regressedCount: 1 },
    }))
    expect(out1.body).toContain('1 test that')

    const outN = getRenderer('run.regressed')(rowFor('run.regressed', {
      workspaceId: 'w-1',
      runId: 'r-1',
      payload: { regressedCount: 5 },
    }))
    expect(outN.body).toContain('5 tests that')
  })

  it('deep-links to the variant-scoped run detail', () => {
    const out = getRenderer('run.regressed')(rowFor('run.regressed', {
      workspaceId: 'w-1', variantId: 'v-1', runId: 'r-1', payload: { regressedCount: 1 },
    }))
    expect(out.deepLinkPath).toBe('/workspaces/w-1/variants/v-1/runs/r-1')
  })
})

describe('renderScheduleDispatchFailed', () => {
  it('includes the schedule name and a workspace deep-link', () => {
    const out = getRenderer('schedule.dispatch_failed')(rowFor('schedule.dispatch_failed', {
      workspaceId: 'w-1',
      payload: { scheduleName: 'Nightly', errorMessage: 'template missing' },
    }))

    expect(out.title).toContain('Nightly')
    expect(out.body).toContain('template missing')
    expect(out.deepLinkPath).toBe('/workspaces/w-1/results')
  })
})

describe('renderAgentBudgetTripped', () => {
  it('formats budget/observed/limit', () => {
    const out = getRenderer('agent.budget_tripped')(rowFor('agent.budget_tripped', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { agentName: 'Generator', budgetType: 'tokens', observed: 12000, limit: 10000 },
    }))

    expect(out.title).toBe('Generator hit its tokens budget')
    expect(out.body).toContain('12000')
    expect(out.body).toContain('10000')
    expect(out.deepLinkPath).toBe('/workspaces/w-1/variants/v-1/runs/r-1')
  })
})

describe('renderModelHealthFailed', () => {
  it('uses the fix message as the body and deep-links to the Models page', () => {
    const out = getRenderer('model.health_failed')(rowFor('model.health_failed', {
      payload: {
        displayName: 'Planner',
        modelId: 'openai:gpt-5.4-mini',
        fixMessage: 'The API key was rejected — check OPENAI_API_KEY.',
      },
    }))

    expect(out.title).toContain('Planner')
    expect(out.body).toBe('The API key was rejected — check OPENAI_API_KEY.')
    expect(out.deepLinkPath).toBe('/admin/models/assignment')
  })

  it('falls back to the model id when no fix message is present', () => {
    const out = getRenderer('model.health_failed')(rowFor('model.health_failed', {
      payload: { displayName: 'Embedding model', modelId: 'openai:text-embedding-3-small' },
    }))
    expect(out.body).toContain('openai:text-embedding-3-small')
  })
})

describe('renderScheduleJobFailed', () => {
  it('renders failure phrasing + a job-detail deep link', () => {
    const out = getRenderer('schedule.job_failed')(rowFor('schedule.job_failed', {
      payload: {
        jobId: 'verifyAllModels',
        jobName: 'Model health check',
        status: 'failed',
        errorSummary: '2 of 8 model targets are not working',
      },
    }))

    expect(out.title).toBe('Model health check failed')
    expect(out.body).toBe('2 of 8 model targets are not working')
    expect(out.deepLinkPath).toBe('/admin/scheduled-jobs/verifyAllModels')
  })

  it('renders timed-out phrasing distinctly', () => {
    const out = getRenderer('schedule.job_failed')(rowFor('schedule.job_failed', {
      payload: { jobId: 'pricingRefresh', jobName: 'Pricing refresh', status: 'timed-out' },
    }))
    expect(out.title).toMatch(/out of time/i)
    expect(out.body).toMatch(/time limit/i)
  })
})

describe('renderMemberInvited', () => {
  it('renders email + inviter + org settings deep link', () => {
    const out = getRenderer('member.invited')(rowFor('member.invited', {
      payload: {
        invitedEmail: 'bob@example.com',
        invitedBy: 'alice@example.com',
        workspaceName: 'Eng',
        orgId: 'org-1',
      },
    }))

    expect(out.title).toContain('bob@example.com')
    expect(out.title).toContain('Eng')
    expect(out.body).toContain('alice@example.com')
    expect(out.deepLinkPath).toBe('/orgs/org-1/settings')
  })

  it('falls back to /account when orgId is missing', () => {
    const out = getRenderer('member.invited')(rowFor('member.invited', {
      payload: { invitedEmail: 'bob@example.com' },
    }))
    expect(out.deepLinkPath).toBe('/account')
  })
})
