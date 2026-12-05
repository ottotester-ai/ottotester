/**
 * Per-event email renderer smoke tests.
 *
 * Each renderer produces { subject, html, text }. Tests assert:
 *   - subject non-empty + matches the event's expected phrasing
 *   - html non-empty + contains the deep link
 *   - text non-empty (plain-text fallback for HTML-stripping clients)
 *
 * Renderers are async because the React Email render helper produces
 * html + text in parallel.
 */
import { describe, expect, it } from 'vitest'

import { getEmailRenderer } from '../events/email/index.js'
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

function rowFor(eventType: NotificationOutboxRow['eventType'], overrides: Partial<NotificationOutboxRow> = {}): NotificationOutboxRow {
  return {
    _id: 'outbox-1',
    userId: 'u-1',
    eventType,
    transport: 'email',
    severity: 'warning',
    payload: {},
    status: 'inFlight',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

const APP_URL = 'https://app.example.com'

describe('email: run.failed', () => {
  it('renders crash phrasing with errorMessage', async () => {
    const out = await getEmailRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { errorMessage: 'boom — DB unreachable', applicationName: 'Acme' },
    }), { appUrl: APP_URL })

    expect(out.subject).toMatch(/crashed/i)
    expect(out.subject).toContain('Acme')
    expect(out.html).toContain('boom')
    expect(out.html).toContain(`${APP_URL}/workspaces/w-1/variants/v-1/runs/r-1`)
    expect(out.text.length).toBeGreaterThan(0)
  })

  it('renders failure-count phrasing without errorMessage', async () => {
    const out = await getEmailRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { failedCount: 3, totalCount: 12 },
    }), { appUrl: APP_URL })

    expect(out.subject).toMatch(/failed/i)
    expect(out.html).toMatch(/3 of 12/)
  })

  it('says a sign-in or setup step failed instead of "0 of 4 tests failed"', async () => {
    const out = await getEmailRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { failedCount: 0, totalCount: 4, setupFailedCount: 1 },
    }), { appUrl: APP_URL })

    expect(out.text).toContain('A sign-in or setup step failed, so the tests that need it did not run.')
    expect(out.text).not.toContain('0 of 4')
  })

  it('says how many were not written after the crash reason too', async () => {
    const out = await getEmailRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { errorMessage: 'The browser closed.', generationFailedCount: 1 },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('crashed')
    expect(out.text).toContain('The browser closed. 1 test was not written, so it did not run.')
  })

  it('adds the not-written sentence after the counts', async () => {
    const out = await getEmailRenderer('run.failed')(rowFor('run.failed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { failedCount: 1, totalCount: 4, generationFailedCount: 1 },
    }), { appUrl: APP_URL })

    expect(out.text).toContain('1 of 4 tests failed in this run. 1 test was not written, so it did not run.')
  })
})

describe('email: run.completed', () => {
  it('renders the issues counts line when the run captured events', async () => {
    const out = await getEmailRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: {
        passedCount: 8,
        failedCount: 1,
        skippedCount: 0,
        totalCount: 9,
        applicationName: 'Acme',
        issues: { console: 3, network: 1, tests: 2 },
      },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('Acme')
    expect(out.html).toContain('Issues found: 3 console, 1 network across 2 tests.')
  })

  it('omits the issues line when nothing was captured', async () => {
    const out = await getEmailRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { passedCount: 9, failedCount: 0, skippedCount: 0, totalCount: 9 },
    }), { appUrl: APP_URL })

    expect(out.html).not.toMatch(/Issues found/)
  })

  it('says a sign-in or setup step failed, and never "all passing", when one did', async () => {
    const out = await getEmailRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { passedCount: 4, failedCount: 0, skippedCount: 0, totalCount: 4, setupFailedCount: 1 },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('sign-in or setup failed')
    expect(out.subject).not.toContain('all passing')
    expect(out.text).toContain('A sign-in or setup step failed, so the tests that need it did not run.')
  })

  it('says how many were not written, and never "all passing", when a test was not written', async () => {
    const out = await getEmailRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { passedCount: 4, failedCount: 0, skippedCount: 0, totalCount: 4, generationFailedCount: 2 },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('2 not written')
    expect(out.subject).not.toContain('all passing')
    expect(out.text).toContain('2 tests were not written, so they did not run.')
  })

  it('keeps "all passing" and no setup sentence when no setup step failed', async () => {
    const out = await getEmailRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { passedCount: 4, failedCount: 0, skippedCount: 0, totalCount: 4 },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('all passing')
    expect(out.text).not.toMatch(/sign-in or setup/)
  })

  it('drops a kind that is zero (network-only run)', async () => {
    const out = await getEmailRenderer('run.completed')(rowFor('run.completed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: {
        passedCount: 9,
        failedCount: 0,
        skippedCount: 0,
        totalCount: 9,
        issues: { console: 0, network: 2, tests: 1 },
      },
    }), { appUrl: APP_URL })

    expect(out.html).toContain('Issues found: 2 network across 1 test.')
    expect(out.html).not.toMatch(/console/)
  })
})

describe('email: run.regressed', () => {
  it('renders regression count with deep link', async () => {
    const out = await getEmailRenderer('run.regressed')(rowFor('run.regressed', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { regressedCount: 5, applicationName: 'Acme' },
    }), { appUrl: APP_URL })

    expect(out.subject).toMatch(/Regression/i)
    expect(out.html).toContain('5 tests')
    expect(out.html).toContain(`${APP_URL}/workspaces/w-1/variants/v-1/runs/r-1`)
  })
})

describe('email: schedule.dispatch_failed', () => {
  it('renders schedule name + error in subject/body', async () => {
    const out = await getEmailRenderer('schedule.dispatch_failed')(rowFor('schedule.dispatch_failed', {
      workspaceId: 'w-1',
      payload: { scheduleName: 'Nightly Smoke', errorMessage: 'template missing' },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('Nightly Smoke')
    expect(out.html).toContain('template missing')
    expect(out.html).toContain(`${APP_URL}/workspaces/w-1/results`)
  })
})

describe('email: agent.budget_tripped', () => {
  it('renders agent + budget type + numbers', async () => {
    const out = await getEmailRenderer('agent.budget_tripped')(rowFor('agent.budget_tripped', {
      workspaceId: 'w-1',
      variantId: 'v-1',
      runId: 'r-1',
      payload: { agentName: 'generator', budgetType: 'iterations', observed: 50, limit: 50 },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('generator')
    expect(out.subject).toContain('iterations')
    expect(out.html).toContain('50')
    expect(out.html).toContain(`${APP_URL}/workspaces/w-1/variants/v-1/runs/r-1`)
  })
})

describe('email: model.health_failed', () => {
  it('renders model name + fix message + Models deep link', async () => {
    const out = await getEmailRenderer('model.health_failed')(rowFor('model.health_failed', {
      payload: {
        displayName: 'Planner',
        modelId: 'openai:gpt-5.4-mini',
        fixMessage: 'The API key was rejected — check OPENAI_API_KEY.',
      },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('Planner')
    expect(out.html).toContain('openai:gpt-5.4-mini')
    expect(out.html).toContain('OPENAI_API_KEY')
    expect(out.html).toContain(`${APP_URL}/admin/models/assignment`)
    expect(out.text.length).toBeGreaterThan(0)
  })
})

describe('email: schedule.job_failed', () => {
  it('renders job name + error summary + job-detail deep link', async () => {
    const out = await getEmailRenderer('schedule.job_failed')(rowFor('schedule.job_failed', {
      payload: {
        jobId: 'verifyAllModels',
        jobName: 'Model health check',
        status: 'failed',
        errorSummary: '2 of 8 model targets are not working',
      },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('Model health check')
    expect(out.html).toContain('2 of 8 model targets are not working')
    expect(out.html).toContain(`${APP_URL}/admin/scheduled-jobs/verifyAllModels`)
    expect(out.text.length).toBeGreaterThan(0)
  })

  it('renders timed-out phrasing', async () => {
    const out = await getEmailRenderer('schedule.job_failed')(rowFor('schedule.job_failed', {
      payload: { jobId: 'pricingRefresh', jobName: 'Pricing refresh', status: 'timed-out' },
    }), { appUrl: APP_URL })
    expect(out.subject).toMatch(/out of time/i)
  })
})

describe('email: member.invited', () => {
  it('renders invitee + org + org-scoped settings deep link', async () => {
    const out = await getEmailRenderer('member.invited')(rowFor('member.invited', {
      payload: {
        invitedEmail: 'bob@example.com',
        invitedBy: 'alice@example.com',
        workspaceName: 'Eng',
        orgId: 'org-1',
      },
    }), { appUrl: APP_URL })

    expect(out.subject).toContain('bob@example.com')
    expect(out.subject).toContain('Eng')
    expect(out.html).toContain('alice@example.com')
    expect(out.html).toContain(`${APP_URL}/orgs/org-1/settings`)
  })

  it('falls back to /account when orgId is missing', async () => {
    const out = await getEmailRenderer('member.invited')(rowFor('member.invited', {
      payload: { invitedEmail: 'bob@example.com' },
    }), { appUrl: APP_URL })
    expect(out.html).toContain(`${APP_URL}/account`)
  })
})
