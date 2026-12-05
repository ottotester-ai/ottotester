/**
 * Shared browser configuration type. The legacy browser session machinery
 * (createSession / closeSession / custom tool provider) lived here until
 * the move to Playwright MCP — the MCP subprocess now owns the browser.
 */

export type BrowserType = 'chromium' | 'firefox' | 'webkit'

export interface BrowserConfig {
  type: BrowserType
  headless: boolean
  /** Optional override; defaults live in playwrightConfigGenerator.ts. */
  viewportWidth?: number
  /** Optional override; defaults live in playwrightConfigGenerator.ts. */
  viewportHeight?: number
  timeout: number
  /** The longest one browser action may take while an agent plans or
   * writes tests, in ms: each call the agent makes to the browser tool.
   * Unset leaves the browser tool's own limit, for a run that never plans
   * or writes. The run builder never sets it above `timeout`. */
  stepTimeout?: number
  /** Milliseconds Playwright pauses between actions.
   * Surfaces in the generated config as `launchOptions.slowMo`. Use
   * 0 / undefined for the fast path (no delay) and a small value
   * (~250–500ms) for sites whose backends rate-limit or anti-bot
   * reject rapid-fire automated traffic. The line is omitted from
   * the generated config when this is unset or 0 to keep the default
   * behavior unchanged for variants that don't need slowing down. */
  slowMotionMs?: number
}
