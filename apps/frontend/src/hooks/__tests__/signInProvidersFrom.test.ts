/**
 * Which Google, GitHub and Microsoft buttons the sign-in screens show, from
 * the public settings state. The screens' own tests cover the same rules
 * through the page; this pins the one branch they can't reach easily, a
 * server older than the field.
 */
import { describe, it, expect } from 'vitest'

import { signInProvidersFrom } from '@/hooks/usePublicSettings'

const email = { enabled: false }

describe('signInProvidersFrom', () => {
  it('shows exactly what the server turned on', () => {
    expect(signInProvidersFrom({ status: 'ready', settings: { email, signInProviders: ['github'] } })).toEqual(['github'])
    expect(signInProvidersFrom({ status: 'ready', settings: { email, signInProviders: [] } })).toEqual([])
  })

  it('shows none while loading or after a failure', () => {
    expect(signInProvidersFrom({ status: 'loading' })).toEqual([])
    expect(signInProvidersFrom({ status: 'error', retry: () => {} })).toEqual([])
  })

  it('shows all three for a server older than the field, as before it existed', () => {
    expect(signInProvidersFrom({ status: 'ready', settings: { email } })).toEqual(['google', 'github', 'microsoft'])
  })
})
