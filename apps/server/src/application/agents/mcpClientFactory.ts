/**
 * Single seam for spawning the Playwright MCP subprocess from any
 * agent-phase call site. The planner, generator, and orchestrator's
 * planning-section all need the same baseline MCP wiring: configPath,
 * cwd, headless, timeout, and AUTH_* env vars
 * so fixture specs run as seedFiles can authenticate.
 *
 * Before this helper existed each call site spelled out the same
 * options object three times. The duplication was harmless until a change
 * needed to add `env` to all three — the moment a future common arg
 * surfaces, three places have to change in lockstep or the divergence
 * silently breaks one of the phases. Single seam closes that gap.
 */
import * as path from 'path'
import { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'
import type { AgentContext } from './types.js'
import { resolveInlineActionSnapshots } from './resolveAgentConfig.js'

/** Optional overrides for the per-agent MCP client. Most callers use
 * defaults; a phase that needs a non-default `project` or `headless`
 * for some reason can pass it. */
export interface CreateAgentMcpClientOverrides {
  /** Playwright project name to pass via `--project` at server-spawn
   * time. Almost always undefined — agents emit
   * `<agent>_setup_page({ project })` after the server is running
   * rather than fixing the project at boot. Left here for symmetry
   * with the underlying `PlaywrightMcpClient` API. */
  project?: string
  /** Settled-navigation observer. Threaded straight through to
   * `PlaywrightMcpClient`'s injected `onNavigation` hook. Only the
   * planner passes one (the login-wall login-helper installer); the
   * generator and other callers omit it. This is the application-layer
   * end of the two-part seam that keeps `infrastructure/` ignorant of
   * the fixture concern — the client invokes this callback, the callback
   * lives in `application/fixtures/loginWallObserver.ts`. */
  onNavigation?: (
    resolvedUrl: string,
    requestedUrl: string | undefined,
    /** The parsed action that caused the navigation, when it matched
     * the recorded-step allowlist. */
    ranStep?: import('@server/types/index.js').RecordedSignInStep | null,
  ) => Promise<import('@server/infrastructure/playwright/index.js').NavigationObservation | void>
  /** The subprocess environment for this one session, in place of
   * `ctx.authEnv`. The generator's exploration setup passes the run's data
   * environment with its own pass (ADR 0041); the environment is fixed when
   * the session starts, so each setup gets a session of its own. */
  env?: Record<string, string>
}

/** Spawn the agent-phase Playwright MCP subprocess using the standard
 * runDir + AUTH env from `ctx`. Threads `ctx.authEnv` (which carries
 * `AUTH_<ROLE>_<FIELD>` keys composed at run start from the variant's
 * credentials) into the subprocess env so fixture specs invoked as
 * seedFiles via `generator_setup_page` / `planner_setup_page` can
 * call `assertCredentialEnv` and read `process.env.AUTH_*`. */
export async function createAgentMcpClient(
  ctx: AgentContext,
  overrides?: CreateAgentMcpClientOverrides,
): Promise<PlaywrightMcpClient> {
  return PlaywrightMcpClient.create({
    configPath: path.join(ctx.runDir, 'playwright.config.ts'),
    cwd: ctx.runDir,
    runUser: ctx.runUser,
    headless: ctx.browserConfig.headless,
    timeout: ctx.browserConfig.timeout || 30000,
    // The run's "Time limit per browser action": every call the agent
    // makes to the browser tool. A call that names its own limit, like
    // the writer's setup step, keeps it.
    ...(ctx.browserConfig.stepTimeout !== undefined ? { stepTimeout: ctx.browserConfig.stepTimeout } : {}),
    env: overrides?.env ?? ctx.authEnv,
    ...(overrides?.project !== undefined ? { project: overrides.project } : {}),
    ...(overrides?.onNavigation !== undefined ? { onNavigation: overrides.onNavigation } : {}),
    // Read here, once for every agent that drives the browser, so the
    // planner and both generator paths agree.
    inlineActionSnapshots: resolveInlineActionSnapshots(),
  })
}
