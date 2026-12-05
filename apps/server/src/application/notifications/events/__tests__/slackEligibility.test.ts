/**
 * Slack-eligibility filter — pins the recipient-scope rule that
 * decides which events appear in the per-channel subscription
 * editor + which default ON.
 *
 * The catalog at `metadata.ts` is the source of truth; this test
 * pins the EXPECTED Slack-eligible subset so a future scope change
 * to an existing event (e.g. moving an org-scoped event to
 * `workspace`) doesn't silently start posting to Slack channels
 * without a deliberate review.
 */
import { describe, it, expect } from 'vitest'
import {
  SLACK_ELIGIBLE_EVENT_TYPES,
  isSlackEligible,
  isSlackDefaultOn,
  listSlackEligibleEvents,
} from '../slackEligibility.js'
import { EVENT_METADATA } from '../metadata.js'

describe('SLACK_ELIGIBLE_EVENT_TYPES', () => {
  it('includes only workspace + creatorAndTeam (+ team) scoped events', () => {
    expect([...SLACK_ELIGIBLE_EVENT_TYPES].sort()).toEqual(
      [
        'run.failed',
        'run.regressed',
        'run.completed',
        'schedule.dispatch_failed',
      ].sort(),
    )
  })

  it('excludes the operator/org-scoped catalog entries', () => {
    expect(SLACK_ELIGIBLE_EVENT_TYPES).not.toContain('agent.budget_tripped')
    expect(SLACK_ELIGIBLE_EVENT_TYPES).not.toContain('member.invited')
  })

  it('excludes slack.integration_broken via the explicit denylist (Slack is what is broken)', () => {
    // The event is workspace-scoped so the scope filter alone would
    // make it eligible. The explicit denylist in `slackEligibility.ts`
    // is what excludes it — pin that here so a future denylist edit
    // surfaces in tests.
    expect(SLACK_ELIGIBLE_EVENT_TYPES).not.toContain('slack.integration_broken')
    expect(isSlackEligible(EVENT_METADATA['slack.integration_broken'])).toBe(false)
  })
})

describe('isSlackEligible', () => {
  it('agrees with the SLACK_ELIGIBLE_EVENT_TYPES list across the catalog', () => {
    for (const m of Object.values(EVENT_METADATA)) {
      const expected = SLACK_ELIGIBLE_EVENT_TYPES.includes(m.type)
      expect(isSlackEligible(m), m.type).toBe(expected)
    }
  })
})

describe('isSlackDefaultOn', () => {
  it('marks high-signal alerts as default ON, noisy completion as default OFF', () => {
    expect(isSlackDefaultOn('run.failed')).toBe(true)
    expect(isSlackDefaultOn('run.regressed')).toBe(true)
    expect(isSlackDefaultOn('schedule.dispatch_failed')).toBe(true)
    expect(isSlackDefaultOn('run.completed')).toBe(false)
  })
})

describe('listSlackEligibleEvents', () => {
  it('serializes the catalog rows with label, description, group, defaultOn', () => {
    const rows = listSlackEligibleEvents()
    const failed = rows.find((r) => r.type === 'run.failed')!
    expect(failed.label).toBe(EVENT_METADATA['run.failed'].label)
    expect(failed.description).toBe(EVENT_METADATA['run.failed'].description)
    expect(failed.group).toBe(EVENT_METADATA['run.failed'].group)
    expect(failed.defaultOn).toBe(true)
  })
})
