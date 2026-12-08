/**
 * `report_app_unavailable`: lets the planner or the generator stop the run
 * when the browser shows a page that sets up, installs or repairs the app
 * in place of the app it was asked to test.
 *
 * Without it an agent that met an installer filled it in: in one measured
 * run the planner made a new admin account on the app under test, and the
 * run failed later on a sign-in error that named the wrong cause.
 *
 * Stops the way a refused sign-in does: the handler records the first
 * report, the agent's `isCancelled` reads it (`stopped`) so its loop ends
 * after this call, and the agent then throws `error()`, an
 * `AppUnavailableError`, which the run saves as its reason. The tool, its
 * cleaning, the record and the error live here once, for both agents; each
 * agent decides only what happens to its own work (`planner.ts`,
 * `generator.ts`). Not a form of `done`: `done` means the work is finished,
 * and each agent's `done` runs checks a stop must skip.
 *
 * The rule is one sentence, `APP_UNAVAILABLE_RULE`. This tool's description
 * and the `shared.browserTools` block are both built from it, so they never
 * disagree, and an install whose block someone edited still reads the rule
 * here, because the tool list isn't an editable prompt.
 *
 * Custom (non-MCP-server) tool, dispatched in-process by each agent's
 * `additionalToolHandler`, like `read_test_mailbox` beside it.
 */

import type { LogFn } from '@server/application/agents/types.js'
import { logRunLine } from '@server/application/pipeline/runLogLines.js'

export const REPORT_APP_UNAVAILABLE_TOOL = 'report_app_unavailable'

/** When to stop, and what never to do. Used word for word by the tool's
 * description and by the browser tools block. */
export const APP_UNAVAILABLE_RULE =
  `If a page that sets up, installs or repairs the app itself appears in place of the app you were asked to test, such as an installer, a setup wizard for the app or its database, or a server error page, stop at once and call \`${REPORT_APP_UNAVAILABLE_TOOL}\` with a short description of what the page shows. ` +
  'This holds at any step, not only the first. Never fill in or submit such a page. ' +
  'A step of the app under test is different: a new user\'s sign-up, onboarding, or an error message the test means to check is the app working, so carry on.'

/** What the agent saw in place of the app, from a fixed list. The run's
 * reason and its log line are chosen by this, never built from the
 * agent's own words. */
export const APP_UNAVAILABLE_SEEN = ['unreachable', 'error-or-setup-page', 'sign-in-page'] as const
export type AppUnavailableSeen = typeof APP_UNAVAILABLE_SEEN[number]

/** The fixed reason for each thing the agent can have seen, and a general
 * one for a report that names none of them. Each says what to do next. */
export const APP_UNAVAILABLE_REASONS: Record<AppUnavailableSeen | 'other', string> = {
  unreachable: "The app couldn't be reached at its address, so the run stopped. Check that the app is running and its address is right, then run it again.",
  'error-or-setup-page': 'The app showed an error or setup page in place of the app, so the run stopped. Check that the app is running and set up, then run it again.',
  'sign-in-page': "The app kept going back to its sign-in page, so the run stopped. Check the test account's sign-in under Test Data, then run it again.",
  other: "The app wasn't there to test, so the run stopped. Check that the app is running and set up, then run it again.",
}

/** The kind a report named, or `other` for one outside the list. */
export function appUnavailableSeenOf(raw: unknown): AppUnavailableSeen | 'other' {
  return (APP_UNAVAILABLE_SEEN as readonly unknown[]).includes(raw) ? raw as AppUnavailableSeen : 'other'
}

/**
 * The run stopped because an agent found the app wasn't there to test. Its
 * message is the fixed reason for what the agent saw, which
 * `runFailureReason` saves as the run's reason: the plain sentence a tester
 * reads. What the agent said the page showed is never in it.
 */
export class AppUnavailableError extends Error {
  readonly seen: AppUnavailableSeen | 'other'
  constructor(seen: AppUnavailableSeen | 'other') {
    super(APP_UNAVAILABLE_REASONS[seen])
    this.name = 'AppUnavailableError'
    this.seen = seen
  }
}

/** The most of the page's description the run keeps. */
export const PAGE_SHOWS_MAX_CHARS = 200

export function getReportAppUnavailableTool() {
  return {
    type: 'function' as const,
    function: {
      name: REPORT_APP_UNAVAILABLE_TOOL,
      description: `Stop the run because the app isn't there to test. ${APP_UNAVAILABLE_RULE} After this call the run ends: make no more calls.`,
      parameters: {
        type: 'object',
        properties: {
          seen: {
            type: 'string',
            enum: [...APP_UNAVAILABLE_SEEN],
            description: 'What you saw in place of the app: "unreachable" when the browser couldn\'t load it at all (its address didn\'t resolve, or the connection was refused or timed out), "error-or-setup-page" for a server error page, an installer or a setup wizard, "sign-in-page" when the app keeps going back to its sign-in page.',
          },
          pageShows: {
            type: 'string',
            description: 'What the page shows, in a few words, such as "the app\'s installer, asking for a database name". No passwords, codes or page dumps.',
          },
        },
        required: ['seen', 'pageShows'],
        additionalProperties: false,
      },
    },
  }
}

/**
 * The page's description as the run may keep it: hidden values replaced
 * (`hide`), every query and every fragment that holds a value dropped,
 * spaces collapsed, and cut to `PAGE_SHOWS_MAX_CHARS`. Hidden values
 * first, so a cut can't leave part of one behind. The reason is saved on
 * the run and also sent in notifications, so it carries no secret and no
 * copy of the page.
 *
 * Any address counts, whole or not (`/setup?token=…`, or one in quotes or
 * brackets): from its `?` or `#` to its end, when that part holds a `=`.
 * A `?` that ends a question holds none and stays. Not the URL reader in
 * `scriptProcessing/urlChecks.ts`: it reads the parts of an address once
 * found, and here the address has to be found in a sentence first, then
 * only cut.
 */
/** A `?` or `#` and the rest of the address it is in, when that rest holds
 * a `=`. An address ends at a space, a quote or a bracket. */
const ADDRESS_VALUES = /[?#][^\s"'`<>()[\]{}]*=[^\s"'`<>()[\]{}]*/g

export function cleanPageShows(raw: unknown, hide: (text: string) => string): string {
  const text = hide(typeof raw === 'string' ? raw : '')
    .replace(ADDRESS_VALUES, (cut) => cut.match(/[,.;:!?]+$/)?.[0] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > PAGE_SHOWS_MAX_CHARS ? `${text.slice(0, PAGE_SHOWS_MAX_CHARS - 1).trimEnd()}…` : text
}

/**
 * The tool for one agent run, and what it was told. `stopped()` is true
 * once a report came in, for the agent's `isCancelled`; `error()` is the
 * error to throw for it, or null. Only the first report counts.
 *
 * The run log gets one line, `<stage> · app-down · <fixed reason>`. What
 * the agent said the page showed goes only to the agent's debug file on
 * the server's disk (`diagnose`): it's the AI's own words, and every line
 * of the run log, debug lines too, is returned to whoever can open the run.
 */
export function appUnavailableForRun(opts: {
  hide: (text: string) => string
  /** The stage of the agent the tool is for: `plan` or `write`. */
  stage: 'plan' | 'write'
  log?: LogFn
  /** Keep text in the agent's server-only debug file (`AgentRunner.diagnose`). */
  diagnose?: (label: string, text: string) => void
}): {
  tool: ReturnType<typeof getReportAppUnavailableTool>
  handle: (args: Record<string, unknown>) => string
  stopped: () => boolean
  error: () => AppUnavailableError | null
} {
  let first: AppUnavailableSeen | 'other' | null = null
  return {
    tool: getReportAppUnavailableTool(),
    handle: (args) => {
      if (first === null) {
        first = appUnavailableSeenOf(args.seen)
        if (opts.log) logRunLine(opts.log, 'error', { stage: opts.stage, result: 'app-down', said: [APP_UNAVAILABLE_REASONS[first]] })
        const pageShows = cleanPageShows(args.pageShows, opts.hide)
        if (pageShows) opts.diagnose?.('WHAT THE AGENT SAID THE PAGE SHOWED', pageShows)
      }
      return 'Stopped. The run ends here. Make no more calls.'
    },
    stopped: () => first !== null,
    error: () => (first === null ? null : new AppUnavailableError(first)),
  }
}
