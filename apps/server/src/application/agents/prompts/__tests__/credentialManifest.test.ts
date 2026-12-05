/**
 * The credential manifest's role lines, which the planner and generator
 * prompts share.
 *
 * Each role gets its own line, so an agent looking one up finds it, and a
 * login with several roles says they are one login, so the agent signs in
 * once rather than once per role.
 */
import { describe, it, expect } from 'vitest'
import { credentialRoleLines } from '../credentialManifest.js'

describe('credentialRoleLines', () => {
  it('writes one line for a login with one role, as before', () => {
    expect(credentialRoleLines({ roles: ['Applicant'] })).toEqual(['- role=Applicant'])
    expect(credentialRoleLines({ roles: ['Applicant'], label: 'Grants applicant' })).toEqual(['- role=Applicant · Grants applicant'])
  })

  it('names a login with no role by its display name', () => {
    expect(credentialRoleLines({ roles: [], label: 'Service account' })).toEqual(['- role=Service account'])
    expect(credentialRoleLines({})).toEqual(['- role=(unnamed)'])
  })

  it('writes one line per role, then says they share one login and sign-in', () => {
    expect(credentialRoleLines({ roles: ['Workspace Admin', 'Workspace Member'], label: 'QA account' })).toEqual([
      '- role=Workspace Admin · QA account',
      '- role=Workspace Member · QA account',
      '  (these 2 roles are one login: they share its sign-in and the steps below)',
    ])
  })
})
