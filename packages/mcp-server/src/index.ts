/**
 * The tools a coding agent (Claude Code, Cursor and the like) uses to work
 * with OttoTester over MCP, the standard way such an agent calls outside
 * tools.
 *
 * A package of its own, not part of the server, because it is a client of
 * OttoTester's API and nothing more: every tool calls the API with the
 * caller's own token, so what an agent may do is whatever the API lets that
 * person do. It must not import from, or depend on, the server; a test in
 * `__tests__/` holds that line. The server hosts it at `/mcp`, where the door
 * signs the caller in and hands their token here.
 *
 * Tools come in groups, one file per group. Adding a group is one import and
 * one line in `GROUPS`. Each group gets the same context: an API client
 * signed in as the caller, and the values to mask in every reply.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApiClient, type ApiClient } from './apiClient.js'
import { registerAppTools } from './apps.js'
import { registerChatTools } from './chat.js'
import { registerCiTools } from './ci.js'
import { registerProposedTestTools } from './proposedTests.js'
import { registerReferenceTools } from './references.js'
import { registerReportTools } from './reports.js'
import { registerRunFileTools } from './runFiles.js'
import { registerRunTools } from './runs.js'
import { registerScheduleTools } from './schedules.js'
import { registerSuiteTools } from './suites.js'
import { registerTestTools } from './tests.js'
import { registerTrackerTools } from './trackers.js'

export interface ToolContext {
  /** Calls the API as the person whose token the agent sent. */
  api: ApiClient
  /** Exact values masked wherever they appear in a reply. The caller's own
   * token is one, so a tool can never echo it back. */
  secrets: readonly string[]
  /** Where a person opens OttoTester's screens, for a tool that points the
   * agent at a page only a person can use. Absent, a tool gives the page's
   * path alone. */
  appUrl?: string
}

/** Registers one group of tools on the server. */
export type ToolGroup = (server: McpServer, ctx: ToolContext) => void

const GROUPS: readonly ToolGroup[] = [
  registerAppTools,
  registerRunTools,
  registerReferenceTools,
  registerTrackerTools,
  registerProposedTestTools,
  registerTestTools,
  registerSuiteTools,
  registerScheduleTools,
  registerCiTools,
  registerChatTools,
  registerReportTools,
  registerRunFileTools,
]

/** What the agent is told about the server as a whole, before it picks a
 * tool. It is the agent's map: where to start and which tools follow each
 * other. When you add, rename or remove a tool, read this again and add a
 * line if the new tool starts or changes a common path. A test checks that
 * every tool named here exists. */
const INSTRUCTIONS = [
  'OttoTester writes and runs browser tests for web apps.',
  'Everything here acts as the person whose access token you were given, with exactly their permissions.',
  'Start with list_workspaces, then list_apps and list_variants to find what to work on.',
  'A variant is one place the app runs, such as staging or production. A run setup says which tests to run on a variant, and how.',
  'start_run returns a run id at once. Check on it with get_run_status until it has ended.',
  'To get from a requirement to a test: add it as a reference or import it from the issue tracker, look at the proposed tests, then create_tests_from_proposed; or use create_test_from_description in one step.',
  'list_references shows what each reference counts as and which kinds of tests it suggests; edit_reference changes either, and delete_reference removes one after you confirm with the person.',
  'To run tests together, put them in a suite with create_suite; run it at set times with create_schedule, or on each deployment with create_run_setup then create_trigger_rule.',
  'For how a variant is doing over time, use get_pass_rate_trend, get_test_triage and get_coverage. To see why a test failed, list_run_files and get_screenshot.',
].join(' ')

export interface McpServerOptions {
  /** Where OttoTester's API answers, such as `http://127.0.0.1:3001`. */
  apiUrl: string
  /** The caller's personal access token. */
  token: string
  /** Where a person opens OttoTester's screens, such as
   * `https://app.example.com`. */
  appUrl?: string
  /** The version shown to the agent. */
  version?: string
  /** For tests. */
  fetchImpl?: typeof fetch
}

/** An MCP server with every tool registered, for one caller. The server
 * keeps nothing of its own: each tool call is an API call with the token. */
export function createMcpServer(opts: McpServerOptions): McpServer {
  const server = new McpServer(
    { name: 'OttoTester', version: opts.version || 'dev' },
    { instructions: INSTRUCTIONS },
  )
  const ctx: ToolContext = {
    api: createApiClient({ token: opts.token, baseUrl: opts.apiUrl, fetchImpl: opts.fetchImpl }),
    secrets: [opts.token],
    ...(opts.appUrl ? { appUrl: opts.appUrl } : {}),
  }
  for (const register of GROUPS) register(server, ctx)
  return server
}

export { pathProblem, refusalMessage } from './apiClient.js'
export { cleanText, MAX_LOG_LINES, MAX_TEXT } from './output.js'
