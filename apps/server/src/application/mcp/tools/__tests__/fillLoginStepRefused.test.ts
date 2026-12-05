/**
 * `fill_login_step` when the app turns the saved login down.
 *
 * The tool's answer to the agent names the saved credential as the cause,
 * so it stops instead of trying other submit buttons, and the planner's
 * sink hears about it. Any other failure keeps its own message and does not
 * reach the sink. The form fill itself is mocked: its detection is tested
 * against a real browser in the auth module's tests.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { fillLoginStep } = vi.hoisted(() => ({ fillLoginStep: vi.fn() }))

vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: { findFixturePlanByRole: async () => null },
}))
vi.mock('@server/infrastructure/auth/index.js', () => ({ fillLoginStep }))

import { handleFillLoginStep, loginRefusedToolError } from '../fillLoginStep.js'

const args = { role: 'admin', selectors: { username: '#u', password: '#p' }, submit: '#go' }
const mcpClient = {} as never

beforeEach(() => {
  fillLoginStep.mockReset()
})

describe('fill_login_step when the app refuses the login', () => {
  it('tells the agent the saved login is wrong, not the locator, and tells the planner', async () => {
    fillLoginStep.mockResolvedValue({
      ok: false, url: 'https://app.example/login', pageTitle: 'Sign in',
      refused: true, refusalText: 'Invalid email or password.',
      error: 'the app refused the login for role "admin". The page said: "Invalid email or password."',
    })
    const onLoginRefused = vi.fn()

    const out = JSON.parse(await handleFillLoginStep({ args, variantId: 'v1', mcpClient, onLoginRefused }))

    expect(out.ok).toBe(false)
    expect(out.refused).toBe(true)
    expect(out.error).toBe(loginRefusedToolError('admin', 'Invalid email or password.'))
    expect(out.error).toMatch(/Do not try other locators or submit again/)
    expect(out.error).not.toMatch(/Try a more specific locator/)
    expect(onLoginRefused).toHaveBeenCalledWith('admin', 'Invalid email or password.')
  })

  it('keeps the wrong-locator message for any other failure, and the planner hears nothing', async () => {
    const error = 'submit did not advance the page — still at https://app.example/login after clicking "#go".'
    fillLoginStep.mockResolvedValue({ ok: false, url: 'https://app.example/login', pageTitle: 'Sign in', error })
    const onLoginRefused = vi.fn()

    const out = JSON.parse(await handleFillLoginStep({ args, variantId: 'v1', mcpClient, onLoginRefused }))

    expect(out.error).toBe(error)
    expect(onLoginRefused).not.toHaveBeenCalled()
  })

  it('leaves out the quote when the app said nothing usable', () => {
    expect(loginRefusedToolError('admin', '')).toMatch(/^The app refused the saved login for role "admin"\. The saved username/)
  })
})
