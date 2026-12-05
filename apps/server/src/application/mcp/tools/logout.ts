/**
 * `logout` tool — clears the agent's authenticated session in the MCP
 * browser.
 *
 * Required for clean role switches ("test that viewer can't access admin
 * page" needs to log out admin first; lingering cookies would cause the
 * subsequent login to land in a confusing partial state).
 *
 * Cookies via the MCP cookie tools are not wired in the test MCP variant.
 * Instead we use browser_run_code_unsafe to clear context state via Playwright's
 * BrowserContext APIs — covers cookies + localStorage + sessionStorage in
 * one call, no per-key enumeration. The cookie path is the only one that
 * matters for HttpOnly session cookies (which document.cookie cannot
 * touch).
 *
 * AI-SDK-shaped exports (`logoutTool`, etc.) sit alongside the
 * legacy `getLogoutTool()` factory. The factory still returns the
 * OpenAI `ChatCompletionTool` shape because the auth-tools surface is
 * consumed by `AgentRunner` (planner + generator), which still takes
 * tools in that shape. The AI-SDK shape is ready for the
 * planner/generator migration follow-ups; the side-effect dispatcher
 * (`handleLogout`) stays separate so it can be reused by both
 * `additionalToolHandler` and any future AI-SDK `execute` binding.
 */
import { tool } from 'ai'
import { z } from 'zod'

import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'

const LOGOUT_DESCRIPTION =
  'Clear the current authenticated session. Use this before logging in as a different role to avoid lingering cookies from the prior session affecting the new login.'

export const logoutInputSchema = z.object({})

export type LogoutInput = z.infer<typeof logoutInputSchema>

/** AI SDK tool object for the auth surface's `logout` call. */
export const logoutTool = tool({
  description: LOGOUT_DESCRIPTION,
  inputSchema: logoutInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the
 * planner/generator agents keep working. Once `AgentRunner` takes
 * AI-SDK tools, delete this function and its callers' imports. */
export function getLogoutTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'logout',
      description: LOGOUT_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  }
}

export interface HandleLogoutParams {
  mcpClient: PlaywrightMcpClient
}

export async function handleLogout({ mcpClient }: HandleLogoutParams): Promise<string> {
  const code = `async (page) => {
    const ctx = page.context()
    await ctx.clearCookies()
    await page.evaluate(() => {
      try { localStorage.clear() } catch {}
      try { sessionStorage.clear() } catch {}
    })
  }`
  const r = await mcpClient.callTool('browser_run_code_unsafe', { intent: 'logout: clear cookies + storage', code })
  if (r.isError) {
    return JSON.stringify({ cleared: 0, error: r.content.slice(0, 200) })
  }
  return JSON.stringify({ cleared: 1 })
}
