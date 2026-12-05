/**
 * The auth-tool dispatcher hands the planner's refused-login sink to both
 * tools that sign in with a saved login: `fill_login_step`, and
 * `sign_in_resolver`'s saved-login replay. Dropping it from either leaves
 * that path retrying a wrong password instead of stopping planning.
 */
import { describe, it, expect, vi } from 'vitest'

const handlers = vi.hoisted(() => ({
  handleFillLoginStep: vi.fn(async () => '{}'),
  handleSignInResolver: vi.fn(async () => '{}'),
}))

vi.mock('../fillLoginStep.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../fillLoginStep.js')
  return { ...actual, handleFillLoginStep: handlers.handleFillLoginStep }
})
vi.mock('../signInResolver.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../signInResolver.js')
  return { ...actual, handleSignInResolver: handlers.handleSignInResolver }
})

const { dispatchAuthTool } = await import('../index.js')

describe('the refused-login sink reaches every saved-login path', () => {
  it.each([
    ['fill_login_step', handlers.handleFillLoginStep],
    ['sign_in_resolver', handlers.handleSignInResolver],
  ] as const)('%s', async (name, handler) => {
    const onLoginRefused = vi.fn()
    await dispatchAuthTool(name, { role: 'admin' }, { variantId: 'v1', mcpClient: {} as never, onLoginRefused })
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ onLoginRefused }))
  })
})
