/**
 * Shared renderer for the `<agent>_setup_page` invocation that each agent
 * prompt embeds. Centralized here so that the project-name argument is
 * threaded through identically by every agent that calls a setup-page tool
 * — and a future fourth caller can't quietly re-introduce the
 * project-name bug already fixed for the planner and generator.
 *
 * Why this exists: the generated `playwright.config.ts` names the project
 * via `BROWSER_TO_PROJECT_NAME` ("Chromium" / "Firefox" / "WebKit"). The
 * Playwright MCP server matches that string exactly when an agent invokes
 * `<agent>_setup_page({ project: ... })`. With no anchor in the prompt the
 * LLM falls back to the lowercase form it has seen across Playwright docs
 * ("chromium") and the MCP server rejects with "Project chromium not
 * found". Each agent's prompt builder takes `projectName` as a required
 * positional and emits it through `setupPageInvocation` — there is no
 * safe default.
 */

/** Agents that drive a live MCP browser via a `<agent>_setup_page` tool.
 * The healer is intentionally absent — it operates on the test source via
 * `edit_test_file` and never opens a browser. */
export type SetupPageAgent = 'planner' | 'generator'

/** What the system prompt shows as the generator's `plan`, which differs
 * per test. The system prompt says in a sentence what goes there, and the
 * per-test prompt's call carries the test's real steps. */
export const GENERATOR_PLAN_PLACEHOLDER = "<this test's steps>"

/**
 * Render the canonical setup-page invocation an agent must emit, with the
 * project-name argument templated in. Callers wrap the returned string in
 * backticks (or whatever surrounding markup the prompt uses) at the call
 * site.
 *
 * `projectName` must come from `BROWSER_TO_PROJECT_NAME[browserConfig.type]`
 * at the agent's call site so casing matches the generated config exactly.
 *
 * The generator's tool requires a `plan`, the test's steps as text, so its
 * call takes one: the per-test prompt passes the test's real steps, and the
 * system prompt passes `GENERATOR_PLAN_PLACEHOLDER`. The planner's tool
 * takes no plan. The plan is written as a quoted string, so the example is
 * a call the tool accepts.
 *
 * @example
 *   setupPageInvocation('planner', 'Chromium')
 *   // → 'planner_setup_page({ project: "Chromium" })'
 *   setupPageInvocation('generator', 'Chromium', GENERATOR_PLAN_PLACEHOLDER)
 *   // → 'generator_setup_page({ plan: "<this test\'s steps>", project: "Chromium" })'
 */
export function setupPageInvocation(agent: 'planner', projectName: string): string
export function setupPageInvocation(agent: 'generator', projectName: string, plan: string): string
export function setupPageInvocation(agent: SetupPageAgent, projectName: string, plan?: string): string {
  if (agent === 'generator') return `generator_setup_page({ plan: ${JSON.stringify(plan ?? '')}, project: "${projectName}" })`
  return `planner_setup_page({ project: "${projectName}" })`
}
