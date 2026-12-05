/**
 * `fill_login_step` tool — fills login form fields for one step.
 *
 * Agent identifies selectors by reading the live page and hands them in;
 * server looks up the credential by role and fills the mapped fields
 * with stored values (TOTP generated just-in-time). Agent never sees the
 * filled values. Multi-step flows (email → TOTP, identifier → password
 * → MFA) are MULTIPLE calls: observe the page, call, observe, call.
 *
 * AI-SDK-shaped exports (`fillLoginStepTool`, etc.) sit
 * alongside the legacy `getFillLoginStepTool()` factory. The factory
 * still returns the OpenAI `ChatCompletionTool` shape because the
 * auth-tools surface is consumed by `AgentRunner` (planner +
 * generator), which still takes tools in that shape. The AI-SDK shape
 * is ready for the planner/generator migration follow-ups; the
 * side-effect dispatcher (`handleFillLoginStep`) stays separate so it
 * can be reused by both `additionalToolHandler` and any future AI-SDK
 * `execute` binding.
 */
import { tool } from 'ai'
import { z } from 'zod'

import { fillLoginStep, type FillLoginStepResult } from '@server/infrastructure/auth/index.js'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { findCredentialByRole } from '@server/domain/credentials/credentialsRepository.js'

const FILL_LOGIN_STEP_DESCRIPTION =
  'Fill credential fields into a login form on the current page and optionally submit, so you ' +
  'can continue exploring the post-auth app. You identify locators by reading the page ' +
  '(browser_snapshot); the server fills the matched fields with stored credential values — you ' +
  'never see the values. Any Playwright locator string works: prefer role-based ' +
  '(`role=textbox[name="Email"]`), label-based (`text=/email/i`), or placeholder-based locators ' +
  'over raw CSS when the DOM has auto-generated ids — semantic locators survive page hash churn. ' +
  '**Multi-page logins (chain calls):** after each call, inspect the returned `url`. If still on ' +
  'the same IdP origin (e.g. landed on an MFA page after submitting email+password), call this ' +
  'tool AGAIN with locators for the new wall. Keep chaining until `url` is on the application\'s ' +
  'own origin. The result includes a `walk` object capturing the loginUrl, selectors, and submit ' +
  'locator you used — record those in your fixture TestCase\'s steps when you submit your plan, ' +
  'so the generator can reproduce the flow at runtime.'

const fillLoginStepSelectorsSchema = z
  .object({
    username: z.string().optional().describe('Locator for the username / email input.'),
    password: z.string().optional().describe('Locator for the password input.'),
    totp: z.string().optional().describe('Locator for the TOTP / 6-digit code input.'),
    token: z.string().optional().describe('Locator for a bearer-token / API-key input.'),
  })
  .strict()
  .describe(
    'Locators for fields visible on the CURRENT page. Omit any field whose input isn\'t on this step. Each value is any Playwright locator string (`role=textbox[name="Email"]`, `text=Password`, `input[autocomplete="current-password"]`, XPath, etc.). Locator is resolved with `.first()` — make it specific enough to match one element.',
  )

export const fillLoginStepInputSchema = z.object({
  role: z
    .string()
    .describe(
      'The credential role to log in as (e.g. "admin", "viewer"). Must match a credential `role` in Test Data for the current variant.',
    ),
  selectors: fillLoginStepSelectorsSchema,
  submit: z
    .string()
    .optional()
    .describe(
      'Locator for the submit button to click after filling (any Playwright locator string). Omit if the form auto-submits on Enter or advances some other way.',
    ),
  allowManualLogin: z
    .boolean()
    .optional()
    .describe(
      'Escape hatch. When a curated sign-in helper is already installed for this role, this tool is refused by default — the helper signs the role in automatically, so typing the form by hand would re-create a hand-recorded login. Set true ONLY for a sign-in provider with no curated helper that you must walk by hand. Leave unset otherwise.',
    ),
})

export type FillLoginStepInput = z.infer<typeof fillLoginStepInputSchema>

/** AI SDK tool object for the auth surface's `fill_login_step` call. */
export const fillLoginStepTool = tool({
  description: FILL_LOGIN_STEP_DESCRIPTION,
  inputSchema: fillLoginStepInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the
 * planner/generator agents keep working. Once `AgentRunner` takes
 * AI-SDK tools, delete this function and its callers' imports. */
export function getFillLoginStepTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'fill_login_step',
      description: FILL_LOGIN_STEP_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: 'The credential role to log in as (e.g. "admin", "viewer"). Must match a credential `role` in Test Data for the current variant.',
          },
          selectors: {
            type: 'object',
            description: 'Locators for fields visible on the CURRENT page. Omit any field whose input isn\'t on this step. Each value is any Playwright locator string (`role=textbox[name="Email"]`, `text=Password`, `input[autocomplete="current-password"]`, XPath, etc.). Locator is resolved with `.first()` — make it specific enough to match one element.',
            properties: {
              username: { type: 'string', description: 'Locator for the username / email input.' },
              password: { type: 'string', description: 'Locator for the password input.' },
              totp:     { type: 'string', description: 'Locator for the TOTP / 6-digit code input.' },
              token:    { type: 'string', description: 'Locator for a bearer-token / API-key input.' },
            },
            additionalProperties: false,
          },
          submit: {
            type: 'string',
            description: 'Locator for the submit button to click after filling (any Playwright locator string). Omit if the form auto-submits on Enter or advances some other way.',
          },
          allowManualLogin: {
            type: 'boolean',
            description: 'Escape hatch. When a curated sign-in helper is already installed for this role, this tool is refused by default — the helper signs the role in automatically, so typing the form by hand would re-create a hand-recorded login. Set true ONLY for a sign-in provider with no curated helper that you must walk by hand. Leave unset otherwise.',
          },
        },
        required: ['role', 'selectors'],
      },
    },
  }
}

export interface HandleFillLoginStepParams {
  args: Record<string, unknown>
  variantId: string
  mcpClient: PlaywrightMcpClient
  /** Sink invoked with the role and the full result whenever a
   * fill succeeds and produced a captured walk. The planner accumulates
   * these per role into a replayable `signInWalk` (foundation for the
   * saved-sign-in replay path). Optional: only the planner supplies it; the
   * generator's auth surface does not capture walks. */
  onWalkCaptured?: (role: string, result: FillLoginStepResult) => void
  /** Sink invoked when the app under test turned the saved login down for
   * a role (`result.refused`). The planner uses it to stop at once, since
   * no locator change can fix a wrong password and each retry spends one of
   * the account's sign-in attempts. Optional: only the planner supplies it. */
  onLoginRefused?: (role: string, refusalText: string) => void
}

/** Agent-facing tool error for a login the app turned down. Names the
 * cause (the saved credential, not the locator) so the agent stops instead
 * of trying other submit buttons. Shared with the saved-login replay in
 * `sign_in_resolver`, which hits the same refusal. */
export function loginRefusedToolError(role: string, refusalText: string | undefined): string {
  return (
    `The app refused the saved login for role "${role}"` +
    (refusalText ? `. The page said: "${refusalText}"` : '') +
    '. The saved username or password for this role is wrong. Do not try other locators or submit ' +
    'again: that cannot fix it and may lock the account. Stop signing in as this role.'
  )
}

/** Refusal returned when a curated sign-in helper is already installed for
 * the role (ADR 0021). Hard gate: a helper signs the role in
 * automatically and lockout-safely, so hand-typing the sign-in form would
 * re-create the hand-recorded login this work exists to kill. Names the
 * right next move + the documented override so the agent redirects rather
 * than retrying. Agent-facing tool result; plainly worded. */
export const CURATED_HELPER_INSTALLED_REJECTION =
  'A curated sign-in helper is already set up for this role and signs it in for you. ' +
  'Do not type into the sign-in form. To continue as a signed-in user, re-run the helper ' +
  'by calling setup_page with this role\'s setup script, then keep exploring. (If this is a ' +
  'sign-in provider with no curated helper and you truly must fill the form by hand, call ' +
  'this tool again with allowManualLogin set to true.)'

export async function handleFillLoginStep(p: HandleFillLoginStepParams): Promise<string> {
  const role = typeof p.args.role === 'string' ? p.args.role : ''
  const submit = typeof p.args.submit === 'string' ? p.args.submit : undefined
  const selectors = isSelectorMap(p.args.selectors) ? p.args.selectors : {}
  const allowManualLogin = p.args.allowManualLogin === true

  if (!role || !Object.keys(selectors).length) {
    return jsonResult({
      ok: false, url: '', pageTitle: '',
      error: 'fill_login_step requires role and at least one selector',
    })
  }

  // Hard gate. Refuse hand-typing the sign-in form whenever a
  // curated helper is installed for this role (a fixture plan carrying a
  // `sourceLibraryId`). The login-wall observer's tool-precondition already
  // blocks the raw fill primitives while the planner sits on the matched
  // IdP; this is the defense-in-depth seam at the auth tool itself, so the
  // refusal holds regardless of which page the agent is on. The explicit
  // `allowManualLogin` flag is the documented escape hatch for a future
  // non-catalog provider.
  if (!allowManualLogin) {
    const plan = await testCaseRepo.findFixturePlanByRole(p.variantId, role)
    if (plan?.sourceLibraryId) {
      return jsonResult({
        ok: false, url: '', pageTitle: '',
        error: CURATED_HELPER_INSTALLED_REJECTION,
      })
    }
  }

  const result = await fillLoginStep({
    mcp: p.mcpClient,
    variantId: p.variantId,
    role,
    selectors,
    submit,
    findLogin: findCredentialByRole,
  })
  // Hand a successful wall to the planner's walk accumulator. Only
  // on success-with-walk: a failed fill is not a step worth replaying.
  if (result.ok && result.walk) p.onWalkCaptured?.(role, result)
  if (result.refused) {
    p.onLoginRefused?.(role, result.refusalText ?? '')
    return jsonResult({ ...result, error: loginRefusedToolError(role, result.refusalText) })
  }
  return jsonResult(result)
}

function isSelectorMap(v: unknown): v is { username?: string; password?: string; totp?: string; token?: string } {
  if (!v || typeof v !== 'object') return false
  const allowed = ['username', 'password', 'totp', 'token']
  return Object.entries(v).every(([k, val]) => allowed.includes(k) && (val === undefined || typeof val === 'string'))
}

function jsonResult(r: FillLoginStepResult): string {
  return JSON.stringify(r)
}
