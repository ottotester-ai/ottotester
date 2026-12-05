/**
 * Slack composer tests — one block per event type. Pins the Block Kit
 * shape (header text + context section + summary + action button URL)
 * so a stray edit that drops or reshuffles a block surfaces in tests.
 *
 * Composers are pure functions of the outbox row + frontend URL; no
 * mocks needed.
 */
import { describe, it, expect } from 'vitest'
import type { SlackOutboxRow } from '@server/db/models/SlackOutbox.js'
import { composeRunFailedSlack } from '../run.failed.js'
import { composeRunRegressedSlack } from '../run.regressed.js'
import { composeRunCompletedSlack } from '../run.completed.js'
import { composeScheduleDispatchFailedSlack } from '../schedule.dispatch_failed.js'
import { getSlackComposer } from '../index.js'

const FRONTEND = 'https://app.ottotester.ai'

function rowFor(
  overrides: Partial<SlackOutboxRow> = {},
): SlackOutboxRow {
  return {
    _id: 'sout-1',
    transport: 'slack',
    workspaceId: 'ws-1',
    integrationId: 'int-1',
    eventType: 'run.failed',
    applicationId: 'app-1',
    variantId: 'var-1',
    severity: 'warning',
    payload: {},
    status: 'inFlight',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

/** Pluck the first block of the given `type` from a composed message,
 * so assertions don't have to hardcode array indices. */
function findBlock(blocks: unknown[], type: string): Record<string, unknown> {
  const block = (blocks as Array<Record<string, unknown>>).find(
    (b) => b.type === type,
  )
  if (!block) throw new Error(`expected a ${type} block`)
  return block
}

describe('composeRunFailedSlack', () => {
  it('renders the failure-count summary with a danger View run button', () => {
    const row = rowFor({
      runId: 'r-1',
      payload: {
        failedCount: 3,
        totalCount: 12,
        applicationName: 'Acme Web',
        variantName: 'production',
        workspaceName: 'QA Team',
      },
    })
    const msg = composeRunFailedSlack(row, { frontendUrl: FRONTEND })

    const header = findBlock(msg.blocks, 'header')
    expect((header.text as { text: string }).text).toContain('🔴')
    expect((header.text as { text: string }).text).toContain('Acme Web')

    const context = findBlock(msg.blocks, 'context')
    const ctxText = (context.elements as Array<{ text: string }>)[0]!.text
    // mrkdwn formatting wraps the labels in asterisks. Assert on the
    // substrings the customer reads, not the raw delimiters.
    expect(ctxText).toContain('QA Team')
    expect(ctxText).toContain('Acme Web')
    expect(ctxText).toContain('production')

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('3 of 12 tests failed in this run.')

    const actions = findBlock(msg.blocks, 'actions')
    const button = (actions.elements as Array<Record<string, unknown>>)[0]!
    expect(button.style).toBe('danger')
    expect(button.url).toBe(`${FRONTEND}/workspaces/ws-1/variants/var-1/runs/r-1`)

    // Fallback text contains both the headline and summary
    expect(msg.text).toContain('Test run failed')
    expect(msg.text).toContain('3 of 12')
  })

  it('says a sign-in or setup step failed instead of "0 of 4 tests failed"', () => {
    const msg = composeRunFailedSlack(
      rowFor({ runId: 'r-1', payload: { failedCount: 0, totalCount: 4, setupFailedCount: 1, applicationName: 'Acme Web' } }),
      { frontendUrl: FRONTEND },
    )
    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('A sign-in or setup step failed, so the tests that need it did not run.')
    expect(msg.text).not.toContain('0 of 4')
  })

  it('adds the not-written sentence after the counts', () => {
    const msg = composeRunFailedSlack(
      rowFor({ runId: 'r-1', payload: { failedCount: 1, totalCount: 4, generationFailedCount: 1, applicationName: 'Acme Web' } }),
      { frontendUrl: FRONTEND },
    )
    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('1 of 4 tests failed in this run. 1 test was not written, so it did not run.')
  })

  it('says how many were not written after the crash reason too', () => {
    const msg = composeRunFailedSlack(
      rowFor({ runId: 'r-1', payload: { errorMessage: 'The browser closed', generationFailedCount: 1, applicationName: 'Acme Web' } }),
      { frontendUrl: FRONTEND },
    )
    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('The browser closed. 1 test was not written, so it did not run.')
  })

  it('renders the crashed phrasing when errorMessage is set', () => {
    const row = rowFor({
      runId: 'r-1',
      severity: 'critical',
      payload: {
        errorMessage: 'DB unreachable',
        applicationName: 'Acme Web',
      },
    })
    const msg = composeRunFailedSlack(row, { frontendUrl: FRONTEND })
    const header = findBlock(msg.blocks, 'header')
    expect((header.text as { text: string }).text).toContain('crashed')

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('DB unreachable')
  })

  it('truncates very long error messages to keep mobile push readable', () => {
    const long = 'x'.repeat(400)
    const row = rowFor({
      runId: 'r-1',
      payload: { errorMessage: long, applicationName: 'Acme' },
    })
    const msg = composeRunFailedSlack(row, { frontendUrl: FRONTEND })
    const section = findBlock(msg.blocks, 'section')
    const summary = (section.text as { text: string }).text
    expect(summary.length).toBeLessThanOrEqual(200)
    expect(summary.endsWith('…')).toBe(true)
  })
})

describe('composeRunRegressedSlack', () => {
  it('renders the regression count + a non-danger View run button', () => {
    const row = rowFor({
      eventType: 'run.regressed',
      runId: 'r-2',
      payload: {
        regressedCount: 2,
        applicationName: 'Acme Web',
        variantName: 'staging',
        workspaceName: 'QA Team',
      },
    })
    const msg = composeRunRegressedSlack(row, { frontendUrl: FRONTEND })

    const header = findBlock(msg.blocks, 'header')
    expect((header.text as { text: string }).text).toContain('🟡')
    expect((header.text as { text: string }).text).toContain('Acme Web')

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toContain('2 tests')

    const actions = findBlock(msg.blocks, 'actions')
    const button = (actions.elements as Array<Record<string, unknown>>)[0]!
    // No danger style for a regression — a regression is less urgent
    // than a fresh failure visually.
    expect(button.style).toBeUndefined()
    expect(button.url).toBe(`${FRONTEND}/workspaces/ws-1/variants/var-1/runs/r-2`)
  })

  it('handles singular vs plural test wording', () => {
    const row1 = rowFor({
      eventType: 'run.regressed',
      runId: 'r-x',
      payload: { regressedCount: 1 },
    })
    const msg = composeRunRegressedSlack(row1, { frontendUrl: FRONTEND })
    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toContain('1 test ')
  })
})

describe('composeRunCompletedSlack', () => {
  it('renders the pass/fail counts with a green ✅ headline', () => {
    const row = rowFor({
      eventType: 'run.completed',
      runId: 'r-3',
      severity: 'info',
      payload: {
        passedCount: 10,
        failedCount: 2,
        totalCount: 12,
        applicationName: 'Acme Web',
      },
    })
    const msg = composeRunCompletedSlack(row, { frontendUrl: FRONTEND })

    const header = findBlock(msg.blocks, 'header')
    expect((header.text as { text: string }).text).toContain('✅')
    expect((header.text as { text: string }).text).toContain('Acme Web')

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('10 passed, 2 failed of 12 tests.')

    const actions = findBlock(msg.blocks, 'actions')
    const button = (actions.elements as Array<Record<string, unknown>>)[0]!
    expect(button.url).toBe(`${FRONTEND}/workspaces/ws-1/variants/var-1/runs/r-3`)
  })

  it('adds the setup sentence after the counts when a sign-in or setup step failed', () => {
    const row = rowFor({
      eventType: 'run.completed',
      runId: 'r-4',
      severity: 'info',
      payload: { passedCount: 4, failedCount: 0, totalCount: 4, setupFailedCount: 2 },
    })
    const msg = composeRunCompletedSlack(row, { frontendUrl: FRONTEND })

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text)
      .toBe('4 passed, 0 failed of 4 tests. 2 sign-in or setup steps failed, so the tests that need them did not run.')
    expect(msg.text).toContain('2 sign-in or setup steps failed')
  })

  it('adds the not-written sentence after the counts when a test was not written', () => {
    const row = rowFor({
      eventType: 'run.completed',
      runId: 'r-5',
      severity: 'info',
      payload: { passedCount: 4, failedCount: 0, totalCount: 4, generationFailedCount: 2 },
    })
    const msg = composeRunCompletedSlack(row, { frontendUrl: FRONTEND })

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('4 passed, 0 failed of 4 tests. 2 tests were not written, so they did not run.')
  })
})

describe('composeScheduleDispatchFailedSlack', () => {
  it('renders the schedule-name + Open results button to the workspace results page', () => {
    const row = rowFor({
      eventType: 'schedule.dispatch_failed',
      severity: 'critical',
      payload: {
        scheduleName: 'Nightly Regression',
        errorMessage: 'variant not found',
      },
    })
    const msg = composeScheduleDispatchFailedSlack(row, { frontendUrl: FRONTEND })

    const header = findBlock(msg.blocks, 'header')
    expect((header.text as { text: string }).text).toContain('⚠️')
    expect((header.text as { text: string }).text).toContain('Nightly Regression')

    const section = findBlock(msg.blocks, 'section')
    expect((section.text as { text: string }).text).toBe('variant not found')

    const actions = findBlock(msg.blocks, 'actions')
    const button = (actions.elements as Array<Record<string, unknown>>)[0]!
    expect(button.url).toBe(`${FRONTEND}/workspaces/ws-1/results`)
    expect(button.text).toEqual(expect.objectContaining({ text: 'Open results' }))
  })
})

describe('getSlackComposer registry', () => {
  it('exposes a composer for every Slack-eligible event type', () => {
    expect(getSlackComposer('run.failed')).toBe(composeRunFailedSlack)
    expect(getSlackComposer('run.regressed')).toBe(composeRunRegressedSlack)
    expect(getSlackComposer('run.completed')).toBe(composeRunCompletedSlack)
    expect(getSlackComposer('schedule.dispatch_failed')).toBe(composeScheduleDispatchFailedSlack)
  })

  it('returns null for non-Slack-eligible event types', () => {
    expect(getSlackComposer('agent.budget_tripped')).toBeNull()
    expect(getSlackComposer('member.invited')).toBeNull()
    expect(getSlackComposer('slack.integration_broken')).toBeNull()
  })
})
