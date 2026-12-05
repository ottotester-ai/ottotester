/**
 * The /auth/signup route as the app mounts it, with the real identity
 * provider. Signup reads the identity context, so a route that forgets
 * the provider crashes the screen before the form appears. The screen's
 * own tests mock that hook and cannot catch it.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    publicSettingsAPI: { get: vi.fn().mockResolvedValue({ email: { enabled: false } }) },
    identityAPI: { ...actual.identityAPI, me: vi.fn().mockResolvedValue(null) },
  }
})

const { default: App } = await import('@/App')

describe('/auth/signup route', () => {
  it('renders the signup form', async () => {
    render(
      <MemoryRouter initialEntries={['/auth/signup']}>
        <App />
      </MemoryRouter>,
    )

    expect(await screen.findByRole('form', { name: 'Sign up form' })).toBeInTheDocument()
  })
})
