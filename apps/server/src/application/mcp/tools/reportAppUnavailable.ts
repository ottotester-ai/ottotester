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

export const REPORT_APP_UNAVAILABLE_TOOL = 'report_app_unavailable'

/** When to stop, and what never to do. Used word for word by the tool's
 * description and by the browser tools block. */
export const APP_UNAVAILABLE_RULE =
  `If a page that sets up, installs or repairs the app itself appears in place of the app you were asked to test, such as an installer, a setup wizard for the app or its database, or a server error page, stop at once and call \`${REPORT_APP_UNAVAILABLE_TOOL}\` with a short description of what the page shows. ` +
  'This holds at any step, not only the first. Never fill in or submit such a page. ' +
  'A step of the app under test is different: a new user\'s sign-up, onboarding, or an error message the test means to check is the app working, so carry on.'

/**
 * The run stopped because an agent found a page that sets up, installs or
 * repairs the app in place of the app. `runFailureReason` gives its
 * message as the run's saved reason, so the message is the plain sentence
 * a tester reads.
 */
export class AppUnavailableError extends Error {
  constructor(pageShows: string) {
    super(
      'The app showed a setup or error page instead of the app, so the run stopped' +
        (pageShows ? `. The page showed: "${pageShows.replace(/[\s.!]+$/, '')}"` : '') +
        '. Check that the app is running and set up, then run again.',
    )
    this.name = 'AppUnavailableError'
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
          pageShows: {
            type: 'string',
            description: 'What the page shows, in a few words, such as "the app\'s installer, asking for a database name". No passwords, codes or page dumps.',
          },
        },
        required: ['pageShows'],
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
 */
export function appUnavailableForRun(opts: { hide: (text: string) => string; log?: (level: 'error', msg: string) => void }): {
  tool: ReturnType<typeof getReportAppUnavailableTool>
  handle: (args: Record<string, unknown>) => string
  stopped: () => boolean
  error: () => AppUnavailableError | null
} {
  let first: string | null = null
  return {
    tool: getReportAppUnavailableTool(),
    handle: (args) => {
      if (first === null) {
        first = cleanPageShows(args.pageShows, opts.hide)
        opts.log?.('error', `The agent reported that the app isn't there to test: "${first}". Stopping the run.`)
      }
      return 'Stopped. The run ends here and says what the page showed. Make no more calls.'
    },
    stopped: () => first !== null,
    error: () => (first === null ? null : new AppUnavailableError(first)),
  }
}
