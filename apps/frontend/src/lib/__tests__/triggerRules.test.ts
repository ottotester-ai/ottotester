/**
 * Shared trigger-rule display helpers. Three call
 * sites in the codebase rely on these for the row body / pill
 * rendering — keep them pinned so a future refactor can't silently
 * regress the customer-facing copy. Every rule today is a
 * `deployment_status` rule; the assertions cover the with-environment
 * and without-environment shapes.
 */
import { describe, it, expect } from 'vitest'
import {
  eventPillClass,
  eventPillLabel,
  ruleEventDescription,
  ruleEventFragments,
} from '../triggerRules'
import type { TriggerRule } from '@/types'

const DEPLOY_PREVIEW: TriggerRule = {
  id: 'r1',
  provider: 'github',
  workspaceId: 'ws-1',
  integrationId: 'integ-1',
  repoIdentifier: 'acme/checkout',
  templateId: 'tpl-1',
  eventType: 'deployment_status',
  environment: 'Preview',
} as unknown as TriggerRule

const DEPLOY_PRODUCTION: TriggerRule = {
  ...DEPLOY_PREVIEW,
  id: 'r2',
  environment: 'Production',
} as unknown as TriggerRule

const DEPLOY_ANY: TriggerRule = {
  ...DEPLOY_PREVIEW,
  id: 'r3',
  environment: undefined,
} as unknown as TriggerRule

const DEPLOY_BLANK_ENV: TriggerRule = {
  ...DEPLOY_PREVIEW,
  id: 'r4',
  environment: '   ',
} as unknown as TriggerRule

describe('eventPillLabel', () => {
  it('returns "Deploy" for every deployment_status rule', () => {
    expect(eventPillLabel(DEPLOY_PREVIEW)).toBe('Deploy')
    expect(eventPillLabel(DEPLOY_ANY)).toBe('Deploy')
  })
})

describe('eventPillClass', () => {
  it('returns purple tones for the Deploy pill', () => {
    expect(eventPillClass(DEPLOY_PREVIEW)).toContain('purple')
  })
})

describe('ruleEventDescription', () => {
  it('describes a deploy to a specific environment', () => {
    expect(ruleEventDescription(DEPLOY_PREVIEW)).toBe(
      'On successful deployments to Preview',
    )
  })
  it('describes a deploy to any environment when the filter is unset', () => {
    expect(ruleEventDescription(DEPLOY_ANY)).toBe('On every successful deployment')
  })
  it('treats whitespace-only environment as no filter', () => {
    expect(ruleEventDescription(DEPLOY_BLANK_ENV)).toBe('On every successful deployment')
  })
})

describe('ruleEventFragments', () => {
  it('separates the environment fragment so callers can wrap it in <em>', () => {
    expect(ruleEventFragments(DEPLOY_PREVIEW)).toEqual([
      'On successful deployments to ',
      'Preview',
      '',
    ])
  })
  it('returns the Production environment unchanged from the rule payload', () => {
    expect(ruleEventFragments(DEPLOY_PRODUCTION)).toEqual([
      'On successful deployments to ',
      'Production',
      '',
    ])
  })
  it('returns null for the environment fragment when the rule matches any environment', () => {
    expect(ruleEventFragments(DEPLOY_ANY)).toEqual([
      'On every successful deployment',
      null,
      '',
    ])
  })
})
