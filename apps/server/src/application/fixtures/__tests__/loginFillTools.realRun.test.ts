/**
 * The sign-in guard's tool names against the real browser server.
 *
 * While the planner is on an installed sign-in provider's page, the guard
 * refuses the tools in `LOGIN_FILL_TOOLS`, looked up by exact name. A name
 * that matches no tool blocks nothing and fails nowhere else, so this
 * starts the same `playwright run-test-mcp-server` the planner starts and
 * reads the tools it reports. A rename in Playwright then fails here. It
 * only lists the tools, so no browser opens and it runs without Chromium.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { openAgentBrowser, removeRunFolders } from '@server/infrastructure/playwright/__tests__/agentBrowserHarness.js'
import { LOGIN_FILL_TOOLS } from '../loginWallObserver.js'
import { PLANNER_MCP_ALLOWLIST } from '@server/application/agents/planner.js'

afterAll(() => removeRunFolders())

describe('the sign-in guard and the real browser server', () => {
  it('blocks only tools the server reports and the planner keeps', async () => {
    const { client } = await openAgentBrowser('login-fill-tools')
    try {
      const reported = new Set(client.getSdkToolSchemas().map(t => ('function' in t ? t.function.name : '')))
      // A sanity check that the list is the real one, not empty.
      expect(reported.has('planner_setup_page')).toBe(true)
      for (const tool of LOGIN_FILL_TOOLS) {
        expect(reported.has(tool), `${tool} is not a tool the browser server reports`).toBe(true)
        expect(PLANNER_MCP_ALLOWLIST.has(tool), `${tool} is not one of the planner's tools`).toBe(true)
      }
    } finally {
      await client.close()
    }
  }, 120_000)
})
