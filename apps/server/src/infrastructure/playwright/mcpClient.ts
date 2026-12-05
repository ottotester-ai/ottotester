/**
 * PlaywrightMcpClient — MCP client for Playwright's test server.
 *
 * Spawns `npx playwright run-test-mcp-server` as a subprocess and connects
 * via StdioClientTransport. Provides access to generator_*, test_*, and
 * browser_* tools with `locator.normalize()` for accurate selectors.
 *
 * Usage:
 *   const client = await PlaywrightMcpClient.create({
 *     configPath: '/path/to/playwright.config.ts',
 *     cwd: '/path/to/runDir',
 *     headless: true,
 *   });
 *   const tools = await client.listTools();
 *   const result = await client.callTool('browser_snapshot', {});
 *   await client.close();
 */
import * as fs from 'fs'
import * as path from 'path'
import { Client } from '@modelcontextprotocol/sdk/client'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { ChatCompletionFunctionTool, ChatCompletionTool } from 'openai/resources/chat/completions'
import type { RecordedSignInStep } from '@server/types/index.js'
import { parseRecordedSignInStep } from './signInStepParser.js'
import { playwrightProcessEnv } from './executor.js'
import { prepareTestLaunch, type RunUserLease } from './testUser.js'
import { runOutputDir } from './runFolderNames.js'
import { PARSED_FILE_LIMIT_BYTES, readFileUnder, removeUnder } from '../pathSafety.js'
import { SEED_SPEC_PATH } from '@server/db/models/reservedSpecFile.js'

export interface PlaywrightMcpOptions {
  /** Path to playwright.config.ts */
  configPath?: string
  /** Working directory for Playwright (usually runDir) */
  cwd: string
  /** The system user the browser tool runs as: the run's own
   * (`reserveRunUser`), so the files it writes are the run's. */
  runUser: RunUserLease
  /** Run browser in headless mode (default: true) */
  headless?: boolean
  /** Project name from Playwright config (default: 'chromium') */
  project?: string
  /** Connection timeout in ms (default: 30000) */
  timeout?: number
  /** The longest one tool call may take, in ms, unless the call names its
   * own (`callTool`'s `timeoutMs`). Unset keeps the MCP SDK's default of 60
   * seconds. A call that runs past it comes back with `isTimeout`. */
  stepTimeout?: number
  /** Additional env vars merged into the subprocess env. Used by
   * the agent phases to thread
   * `AUTH_<ROLE>_<FIELD>` credentials from `agentCtx.authEnv` into
   * the MCP subprocess so fixture specs run as seedFiles can call
   * `assertCredentialEnv` and read `process.env.AUTH_*`. Pre-fix the
   * MCP subprocess only inherited the server's `process.env`, which
   * does not contain AUTH_* keys — those live in Mongo and are
   * composed via `composeCredentialEnv(credentials)`. */
  env?: Record<string, string>
  /**
   * Settled-navigation observer. INJECTED from the application
   * layer; this file is `infrastructure/` and must not import
   * `application/` (one-directional layering, see CLAUDE.md). Whenever a
   * tool result reports a settled page URL (read from its `- Page URL:`
   * line), that resolved post-redirect URL is handed to this callback.
   * The application-side implementation runs the curated sign-in-helper
   * match + materialization (the login-wall fix); this layer knows
   * nothing about fixtures — only "a navigation settled, here is where
   * the browser ended up, here is optional text to append to what the
   * agent sees."
   *
   * The trigger is the settled URL, not the tool that produced
   * it: a click that redirects into an identity provider must observe
   * exactly like an explicit `browser_navigate`. See
   * `readSettledNavigation`.
   *
   * Deliberately generic: the callback returns an optional
   * `NavigationObservation`, and when it carries a `fact`, that text is
   * appended to the tool result the agent reads (the hard "a curated
   * sign-in helper is installed; do not record login steps"
   * instruction). Best-effort — a throwing observer never breaks the
   * underlying tool call.
   *
   * The callback receives TWO urls: the RESOLVED post-redirect
   * url (`page.url()` after the navigation settles, the catalog-match
   * input) and the REQUESTED pre-redirect url (the `url` arg the call
   * supplied). This file forwards both as plain strings and stays
   * ignorant of why they differ — the application-side observer treats
   * the requested url as the app's sign-in ENTRY (which re-mints a fresh
   * OIDC transaction and returns to the app), distinct from the one-time
   * IdP authorize url the resolved url often is. The requested url is
   * undefined whenever the call named no destination (a click, or a
   * navigate with no string `url` arg); the observer handles that.
   */
  onNavigation?: (
    resolvedUrl: string,
    requestedUrl: string | undefined,
    /** The parsed action that caused this navigation, or null when it
     * did not match the recorded-step allowlist. Optional so existing
     * implementations that only care about urls stay valid. */
    ranStep?: RecordedSignInStep | null,
  ) => Promise<NavigationObservation | void>
  /** Put an action's page snapshot in its reply. The browser tool writes
   * an action's snapshot to a file and replies with a link the agent can't
   * open (`inlineSnapshotLinks`). On, the client reads that file and puts
   * the snapshot in the reply, as `browser_snapshot` would show it. Off
   * (the default), replies are as the tool sent them. */
  inlineActionSnapshots?: boolean
  /** Stop starting the server. When it fires before `create` returns,
   * the server is closed and `create` rejects. */
  signal?: AbortSignal
}

/** Result of the injected settled-navigation observer. Generic
 * by design — infrastructure knows nothing of the application concern
 * that produces it. `fact`, when present, is appended to whichever tool
 * result carried the settled URL. */
export interface NavigationObservation {
  fact?: string
}

/** Whether a tool is a `<agent>_setup_page`, which opens the page an agent
 * explores by running a test file, its seed. */
function isSetupPageTool(name: string): boolean {
  return name.endsWith('_setup_page')
}

/**
 * A `<agent>_setup_page` call's arguments, with the run's own seed as the
 * file to open the page with, whatever the call names. Left to itself,
 * Playwright takes the first test file whose name contains "seed", and its
 * own example names `tests/seed.spec.ts`: either can be a person's test,
 * which would run, and its page would be the one explored. The pipeline's
 * own setup, which writes its seed first, keeps it (`ownSeed`). Any other
 * tool's call, or one in a folder with no seed, is unchanged.
 */
export function withRunSeed(name: string, args: Record<string, unknown>, cwd: string, ownSeed = false): Record<string, unknown> {
  if (!isSetupPageTool(name) || (ownSeed && args.seedFile)) return args
  return fs.existsSync(path.join(cwd, SEED_SPEC_PATH)) ? { ...args, seedFile: SEED_SPEC_PATH } : args
}

/** A tool's parameters as an agent sees them: a setup page's seed file is
 * never the agent's to name, so it isn't offered (`withRunSeed`). */
export function agentParameters(tool: Pick<Tool, 'name' | 'inputSchema'>): Record<string, unknown> {
  const schema = tool.inputSchema as Record<string, unknown>
  const properties = schema?.properties as Record<string, unknown> | undefined
  if (!isSetupPageTool(tool.name) || !properties || !('seedFile' in properties)) return schema
  const { seedFile: _seedFile, ...rest } = properties
  return { ...schema, properties: rest }
}

/** Extract the resolved post-redirect URL from a tool result. Playwright's
 * test MCP backend emits `- Page URL: <url>` from `page.url()` AFTER the
 * navigation settles, so this is the post-redirect address — exactly what
 * the login-wall matcher needs (a redirect IdP like Login.gov is invisible
 * in the requested URL). Same `Page URL:` shape the snapshot trimmer reads
 * in `agentRunner`. Returns null when the line is absent (older server,
 * error result). */
export function extractResolvedPageUrl(content: string): string | null {
  const m = content.match(/Page URL:\s*(\S+)/)
  return m ? m[1] : null
}

/**
 * Decide whether a tool result reports a settled navigation to observe,
 * and with which urls.
 *
 * The trigger is the OUTCOME — "the browser settled on a resolved page
 * url" — NOT which tool produced it. The first version gated the observer
 * on `browser_navigate`, which silently missed every federated sign-in
 * reached by CLICKING a link that redirects (the app → IdP hop the
 * curated-helper install exists to catch): the browser lands on the
 * provider, but no `browser_navigate` ever ran, so no helper was installed
 * and the planner was free to hand-record the login. Keying on the
 * resolved url instead makes the observer tool-name-independent — a click,
 * a form submit, or any future navigation-causing tool all qualify.
 *
 * `requestedUrl` (the pre-redirect address, which the observer stamps as
 * the app's sign-in ENTRY) is only meaningful when the CALL ITSELF named a
 * destination — `browser_navigate`'s `url` arg. A click names none, so it
 * is left undefined and the observer falls back to the operator-supplied
 * sign-in address. Read generically off `args.url` rather than
 * branching on the tool name, so this stays tool-agnostic.
 *
 * Returns null when the result exposes no resolved url — the deliberate
 * no-guess rule: never fall back to the requested url, which
 * for a redirect IdP names the wrong host entirely.
 */
export function readSettledNavigation(
  args: Record<string, unknown>,
  content: string,
): { resolvedUrl: string; requestedUrl: string | undefined; ranStep: RecordedSignInStep | null } | null {
  const resolvedUrl = extractResolvedPageUrl(content)
  if (!resolvedUrl) return null
  return {
    resolvedUrl,
    requestedUrl: typeof args.url === 'string' ? args.url : undefined,
    // The ACTION that produced this navigation, parsed from the
    // Playwright code the server echoes back. Null when the result carries no
    // recognized action, which the observer must treat as a gap rather than
    // as "no action happened" (see `BufferedAction`). This is the only place
    // the tool-result body is in scope, which is why it is read here rather
    // than in the observer.
    ranStep: parseRecordedSignInStep(content),
  }
}

/** The folder the agents' browser saves its files in, under its working
 * folder: page snapshots, logs, and every file the app downloads. */
const BROWSER_OUTPUT_FOLDER = '.playwright-mcp'

/** A path the browser wrote in a tool result, as a full path, when it is
 * directly inside its output folder (`folder`, by default the one under
 * `cwd`); otherwise null, so a result can never name anything else. */
function inOutputFolder(written: string, cwd: string, folder = path.resolve(cwd, BROWSER_OUTPUT_FOLDER)): string | null {
  // The browser writes the path with its own platform's separator; a
  // saved file's name never holds a backslash, so either one splits.
  const full = path.resolve(cwd, written.replace(/\\/g, '/'))
  // Directly inside this browser's own output folder, and nowhere else:
  // a folder elsewhere that happens to share the name doesn't count.
  const inside = path.relative(folder, full)
  return inside !== '' && !inside.includes(path.sep) && inside !== '..' && !path.isAbsolute(inside) ? full : null
}

/** One `- [Label](path)` line in a tool result: its label, the path as the
 * browser wrote it, that path in full when it is directly inside the
 * browser's own output folder (`inOutputFolder`), else null, and where the
 * line sits in the result. The one parser for the browser's file links. */
export interface BrowserLink {
  label: string
  written: string
  full: string | null
  start: number
  end: number
}

export function browserLinksIn(content: string, cwd: string, folder?: string): BrowserLink[] {
  return [...content.matchAll(/^\s*- \[([^\]\r\n]*)\]\(([^)\r\n]+)\)\s*$/gm)].map((m) => ({
    label: m[1],
    written: m[2],
    full: inOutputFolder(m[2], cwd, folder),
    start: m.index!,
    // Up to the line's last character: the pattern's trailing `\s*` can
    // take the newline after it, which a replacement must keep.
    end: m.index! + m[0].replace(/\s+$/, '').length,
  }))
}

/**
 * The files a tool result names as the browser's own, as full paths: the
 * page snapshots, screenshots and other files it links
 * (`- [Snapshot](.playwright-mcp/page-….yml)`), and the console log it
 * points to (`- New console entries: .playwright-mcp/console-….log#L1-L4`).
 * Only files directly inside its output folder count.
 */
export function browserOwnFilesIn(content: string, cwd: string, folder?: string): string[] {
  const found = browserLinksIn(content, cwd, folder).flatMap((link) => (link.full ? [link.full] : []))
  for (const m of content.matchAll(/^\s*- New [^:\r\n]+ entries: (\S+?)(?:#L\d+(?:-L\d+)?)?\s*$/gm)) {
    const full = inOutputFolder(m[1], cwd, folder)
    if (full) found.push(full)
  }
  return found
}

/**
 * A tool result with each `Snapshot` link to the browser's own output
 * folder replaced by the snapshot it links, as a fenced yaml block: the
 * shape a `browser_snapshot` reply uses, under the same `### Snapshot`
 * heading. Only `Snapshot` links: a screenshot, a download or a console
 * log stays a link. A file that can't be read leaves its link as it was,
 * with nothing added, so a reply is never worse than the tool's own.
 *
 * Why: the browser tool writes an action's snapshot to a file unless the
 * snapshot was asked for directly, and the test server it runs as doesn't
 * let that be changed. The agent can't open the file, so without this it
 * needs a `browser_snapshot` call after almost every action.
 */
export function inlineSnapshotLinks(content: string, cwd: string, folder = path.resolve(cwd, BROWSER_OUTPUT_FOLDER)): string {
  let out = content
  for (const link of browserLinksIn(content, cwd, folder).reverse()) {
    if (link.label !== 'Snapshot' || !link.full) continue
    let snapshot: string
    try {
      snapshot = readFileUnder(path.dirname(folder), link.full, PARSED_FILE_LIMIT_BYTES, 'utf-8').replace(/\s+$/, '')
    } catch {
      continue
    }
    out = `${out.slice(0, link.start)}\`\`\`yaml\n${snapshot}\n\`\`\`${out.slice(link.end)}`
  }
  return out
}

/** How the browser turns an app's suggested name into the file it saves,
 * copied from playwright-core's `sanitizeForFilePath` for downloads: runs
 * of most punctuation become `-`, around the last dot. A test pins it
 * against the browser's own result for a real download. */
export function savedDownloadName(suggested: string): string {
  const clean = (s: string) => s.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-')
  const dot = suggested.lastIndexOf('.')
  return dot === -1 ? clean(suggested) : `${clean(suggested.slice(0, dot))}.${clean(suggested.slice(dot + 1))}`
}

/** The files a tool result says the browser started downloading, as full
 * paths in its output folder, from `- Downloading file <name> ...`. */
export function startedDownloadsIn(content: string, cwd: string, folder = path.resolve(cwd, BROWSER_OUTPUT_FOLDER)): string[] {
  const found: string[] = []
  for (const match of content.matchAll(/^- Downloading file (.+) \.\.\.\s*$/gm)) {
    const full = inOutputFolder(path.join(folder, savedDownloadName(match[1])), cwd, folder)
    if (full) found.push(full)
  }
  return found
}

/** What the sessions working in one output folder know about its files. */
interface FolderRecord {
  /** Sessions open in the folder now. */
  openSessions: number
  /** What was in the folder when the first of these sessions started,
   * each with its size and last change (`fileStamp`). No sweep touches
   * one of these while it is unchanged. */
  filesAtStart: Map<string, string>
  /** Files a browser named as its own in a tool result. */
  ownFiles: Set<string>
  /** Files a browser named as downloads. */
  downloadFiles: Set<string>
}

/**
 * One record per output folder, shared by every session in it, so no
 * session's sweep deletes another's snapshot. A record lasts while any of
 * the sessions that overlapped in the folder is open. A session that starts
 * later joins it while one is still open, or finds the files already there
 * and leaves them as files present at its start.
 */
const recordsByFolder = new Map<string, FolderRecord>()

/**
 * The files a tool result says the agents' browser downloaded, as full
 * paths. The browser saves every download the app starts, and reports
 * each one as `Downloaded file <name> to "<path>"`, with the path relative
 * to its working folder. Only files directly inside its output folder,
 * under `cwd`, are returned, so a result can never name anything else to
 * delete.
 */
export function downloadedFilesIn(content: string, cwd: string, folder?: string): string[] {
  const found: string[] = []
  for (const match of content.matchAll(/^- Downloaded file .+ to "([^"\r\n]+)"\s*$/gm)) {
    const full = inOutputFolder(match[1], cwd, folder)
    if (full) found.push(full)
  }
  return found
}

/** JSON-RPC error code the Playwright MCP server emits when a tool call times out */
export const MCP_REQUEST_TIMEOUT = -32001

export interface McpToolResult {
  content: string
  isError: boolean
  /** True when the MCP server returned a -32001 Request timed out error */
  isTimeout?: boolean
  /** Raw result from MCP callTool - type varies by SDK version */
  raw?: unknown
}

export class PlaywrightMcpClient {
  private transport: StdioClientTransport
  private client: Client
  private tools: Tool[] = []
  // We only ever build function-style tools (vs OpenAI v6's new
  // custom-tool variant). Type the field accordingly so .function
  // access doesn't need a guard at every call site. getSdkToolSchemas()
  // still returns the wider ChatCompletionTool[] for caller flexibility.
  private sdkToolSchemas: ChatCompletionFunctionTool[] = []
  private toolNames: Set<string> = new Set()
  /** Default limit per tool call (`PlaywrightMcpOptions.stepTimeout`). */
  private stepTimeout?: number
  /** `PlaywrightMcpOptions.inlineActionSnapshots`. */
  private inlineActionSnapshots = false
  /** The last call that ran past its limit and nobody has asked about yet
   * (`takeTimedOutCall`). */
  private timedOutCall: string | null = null
  /** The browser's working folder, which its reported paths are relative
   * to: the run's output folder (`runOutputDir`), the one place its test
   * user may write. */
  private cwd = ''
  /** The run folder the browser tool's config and seed test live in. */
  private runDir = ''
  /** The folder the browser tool saves its files in: `out/.playwright-mcp`
   * behind the fence, `.playwright-mcp` in the run folder without it. */
  private toolOutput = ''
  /** Ends the launch's hold on the fence (`TestLaunch.release`). */
  private releaseLaunch: () => void = () => undefined
  /** Files this session's browser named as downloads. */
  private downloadFiles = new Set<string>()
  /** This session's share of its folder's record (`recordsByFolder`),
   * until it closes. */
  private folderRecord?: FolderRecord
  /** Injected settled-navigation observer (see
   * `PlaywrightMcpOptions.onNavigation`). Undefined for clients spawned
   * without one (the generator, tests). */
  private onNavigation?: (
    resolvedUrl: string,
    requestedUrl: string | undefined,
    ranStep?: RecordedSignInStep | null,
  ) => Promise<NavigationObservation | void>

  private constructor(
    transport: StdioClientTransport,
    client: Client,
    onNavigation?: (
    resolvedUrl: string,
    requestedUrl: string | undefined,
    /** The parsed action that caused this navigation, or null when it
     * did not match the recorded-step allowlist. Optional so existing
     * implementations that only care about urls stay valid. */
    ranStep?: RecordedSignInStep | null,
  ) => Promise<NavigationObservation | void>,
  ) {
    this.transport = transport
    this.client = client
    this.onNavigation = onNavigation
  }

  /**
   * Create a new PlaywrightMcpClient connected to a Playwright MCP server.
   * The server is spawned as a subprocess and will be killed on close().
   */
  static async create(options: PlaywrightMcpOptions): Promise<PlaywrightMcpClient> {
    const args = ['playwright', 'run-test-mcp-server']

    if (options.configPath) {
      args.push('--config', options.configPath)
    }
    if (options.headless !== false) {
      args.push('--headless')
    }
    if (options.project) {
      args.push('--project', options.project)
    }

    // As the test user, inside the network fence (`testUser.ts`): the
    // browser tool loads the run's config, which can import a team's own
    // code. Throws, and starts nothing, when that can't be set up.
    const launch = await prepareTestLaunch(options.cwd, options.runUser)
    // Started in the run folder, which test files are named from. Behind
    // the fence it can't write there, so it falls back to its temp folder,
    // set to the run's output folder: every file it writes (snapshots,
    // downloads) lands in `out/.playwright-mcp`.
    const toolOutput = launch.fenced ? path.join(runOutputDir(options.cwd), BROWSER_OUTPUT_FOLDER) : path.resolve(options.cwd, BROWSER_OUTPUT_FOLDER)
    const tempEnv: Record<string, string> = launch.fenced ? { TMPDIR: runOutputDir(options.cwd), TMP: runOutputDir(options.cwd), TEMP: runOutputDir(options.cwd) } : {}
    const started = launch.wrap('npx', args)

    // Create transport - it handles spawning the process internally
    const transport = new StdioClientTransport({
      command: started.command,
      args: started.args,
      cwd: options.cwd,
      stderr: 'pipe', // Capture stderr for debugging
      env: {
        // The system settings and the caller's env only, never the
        // server's secrets: the browser tool loads the run's config,
        // which can import a team's own config and code
        // (`playwrightProcessEnv`). The caller's AUTH_<ROLE>_<FIELD>
        // entries, composed by the orchestrator's `composeCredentialEnv`,
        // win over a system setting of the same name. No `CI` here, as
        // before: a team's config may change its retries or workers by
        // it, and the browser tool never ran with it. Spread BEFORE the
        // color overrides below so FORCE_COLOR / NO_COLOR remain
        // authoritative regardless of what the caller passes.
        ...playwrightProcessEnv(options.env ?? {}),
        // The test user's own home and temp folder.
        ...launch.env,
        ...tempEnv,
        // Disable Playwright's color output for cleaner logs
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      },
    })

    const client = new Client({
      name: 'ottotester',
      version: '1.0.0',
    }, {
      capabilities: {},
    })

    // Stopping by `signal` rejects whichever step is waiting. Every
    // failure below closes the server, so a caller that gives up never
    // leaves one running: a server can connect and then never list its
    // tools.
    const signal = options.signal
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('stopped before the browser tool server was ready'))
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
    aborted.catch(() => undefined)

    // Connect with timeout (connect() calls start() automatically)
    const connectTimeout = options.timeout || 30000
    const connectPromise = client.connect(transport)
    let connectTimer: NodeJS.Timeout | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      connectTimer = setTimeout(() => reject(new Error(`MCP connection timeout after ${connectTimeout}ms`)), connectTimeout)
    })

    try {
      await Promise.race([connectPromise, timeoutPromise, aborted])
    } catch (err) {
      await transport.close().catch(() => undefined)
      launch.release()
      throw err
    } finally {
      clearTimeout(connectTimer)
    }

    const mcpClient = new PlaywrightMcpClient(transport, client, options.onNavigation)
    mcpClient.stepTimeout = options.stepTimeout
    mcpClient.inlineActionSnapshots = options.inlineActionSnapshots === true
    mcpClient.cwd = options.cwd
    mcpClient.runDir = options.cwd
    mcpClient.toolOutput = toolOutput
    mcpClient.releaseLaunch = launch.release
    mcpClient.joinFolderRecord()

    // Discover available tools
    try {
      await Promise.race([mcpClient.refreshTools(), aborted])
    } catch (err) {
      await mcpClient.close().catch(() => undefined)
      throw err
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }

    return mcpClient
  }

  /**
   * Refresh the list of available tools from the MCP server.
   */
  async refreshTools(): Promise<void> {
    const result = await this.client.listTools()
    this.tools = result.tools
    this.toolNames = new Set(this.tools.map(t => t.name))

    // Convert to OpenAI format
    this.sdkToolSchemas = this.tools.map(tool => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description || tool.name,
        parameters: agentParameters(tool),
      },
    }))
  }

  /**
   * Get all available tools in MCP format.
   */
  getTools(): Tool[] {
    return this.tools
  }

  /**
   * Get all available tools in OpenAI function calling format.
   */
  getSdkToolSchemas(): ChatCompletionTool[] {
    return this.sdkToolSchemas
  }

  /**
   * Remove tools from this client's advertised tool list.
   * Excluded tools will not appear in getSdkToolSchemas() and isOwnTool() will
   * return false for them, so the LLM never sees or calls them.
   */
  excludeTools(names: string[]): void {
    const excluded = new Set(names)
    this.tools = this.tools.filter(t => !excluded.has(t.name))
    this.sdkToolSchemas = this.sdkToolSchemas.filter(t => !excluded.has(t.function.name))
    names.forEach(n => this.toolNames.delete(n))
  }

  /**
   * Check if a tool name belongs to this MCP client.
   */
  isOwnTool(toolName: string): boolean {
    return this.toolNames.has(toolName)
  }

  /** The limit an ordinary tool call runs under, in ms: the client's
   * `stepTimeout`, or the SDK's default when none was given. What a caller
   * names when it explains a call that came back with `isTimeout`. */
  get stepTimeoutMs(): number {
    return this.stepTimeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC
  }

  /**
   * The name of a call that ran past its limit since the last time this was
   * asked, or null, and forget it.
   *
   * Tools that wrap the browser (signing in, logging out) turn a failed call
   * into their own result, so the `isTimeout` on it never reaches the agent
   * loop. Asking the client after any tool catches those too, without each
   * wrapper having to carry the timeout through.
   */
  takeTimedOutCall(): string | null {
    const name = this.timedOutCall
    this.timedOutCall = null
    return name
  }

  /**
   * Call a tool on the MCP server. `opts.timeoutMs` replaces the client's
   * default limit for this one call, for a tool that runs other tests
   * first and so takes longer than an ordinary browser action. Otherwise
   * the client's `stepTimeout` applies, and with neither the SDK's own.
   * `opts.ownSeed` is for the pipeline's own setup of a page, which wrote
   * the seed file it names; every other setup opens the run's own seed.
   */
  async callTool(name: string, args: Record<string, unknown>, opts: { timeoutMs?: number; ownSeed?: boolean } = {}): Promise<McpToolResult> {
    const timeout = opts.timeoutMs ?? this.stepTimeout
    try {
      const result = await this.client.callTool(
        { name, arguments: withRunSeed(name, args, this.runDir, opts.ownSeed) },
        undefined,
        timeout !== undefined ? { timeout } : undefined,
      )

      // Extract text content
      let content = ''
      if (result.content && Array.isArray(result.content)) {
        const textParts: string[] = []
        for (const item of result.content) {
          if (item.type === 'text' && typeof item.text === 'string') {
            textParts.push(item.text)
          } else if (item.type === 'image') {
            textParts.push('[image captured]')
          }
        }
        content = textParts.join('\n')
      }

      // A file the app downloaded while an agent explored it. The browser
      // keeps a copy on the server, which nothing reads and nobody checked
      // for viruses, so it is deleted as soon as the browser reports it.
      // Best effort: a copy that can't be deleted never breaks the call.
      // What the browser says about its files, for the sweep at close: its
      // own files are kept, a download it only started is not.
      const downloads = [...downloadedFilesIn(content, this.cwd, this.toolOutput), ...startedDownloadsIn(content, this.cwd, this.toolOutput)]
      for (const file of downloads) {
        this.downloadFiles.add(file)
        this.folderRecord?.downloadFiles.add(file)
      }
      for (const file of downloadedFilesIn(content, this.cwd, this.toolOutput)) {
        try { removeUnder(path.dirname(this.toolOutput), file) } catch { /* best effort */ }
      }
      for (const file of browserOwnFilesIn(content, this.cwd, this.toolOutput)) this.folderRecord?.ownFiles.add(file)
      // After the files are recorded, so a snapshot shown inline is still
      // kept at close like any of the browser's own files.
      if (this.inlineActionSnapshots) content = inlineSnapshotLinks(content, this.cwd, this.toolOutput)

      // Settled-navigation observer. Whenever a tool
      // result reports a settled page url, hand it to the injected
      // application-side callback so it can match the catalog and install
      // a curated sign-in helper at the login wall. When the callback
      // returns a `fact`, append it to the content the agent sees (the
      // hard "a curated sign-in helper is installed; do not record login
      // steps" instruction). Best-effort: an observer that throws must
      // never break the underlying tool call.
      //
      // The trigger is the settled url, NOT the tool name. Gating
      // on `browser_navigate` (the original shape) missed every
      // federated sign-in reached by CLICKING a link that redirects, so no
      // helper was installed and the planner hand-recorded the login.
      // `readSettledNavigation` owns the decision (and the no-guess rule
      // when no url is exposed); the observer itself skips work when the
      // url hasn't changed since the last observation.
      if (this.onNavigation && result.isError !== true) {
        const settled = readSettledNavigation(args, content)
        if (settled) {
          try {
            const observation = await this.onNavigation(settled.resolvedUrl, settled.requestedUrl, settled.ranStep)
            if (observation && observation.fact) {
              content = `${content}\n\n${observation.fact}`
            }
          } catch {
            // Observer is advisory — swallow so a fixture-side failure
            // can't abort the planner's browsing.
          }
        }
      }

      return {
        content: content || 'No content returned',
        isError: result.isError === true,
        raw: result,
      }
    } catch (err: any) {
      // Detect MCP request timeout — check both err.code (JSON-RPC structured error)
      // and err.message (transport-level timeout where the SDK may not set code)
      const isTimeout =
        err.code === MCP_REQUEST_TIMEOUT ||
        (typeof err.message === 'string' && /timed? ?out/i.test(err.message))
      if (isTimeout) {
        this.timedOutCall = name
        return {
          content: `MCP tool timed out: ${name}`,
          isError: true,
          isTimeout: true,
        }
      }
      return {
        content: `Error calling ${name}: ${err.message}`,
        isError: true,
      }
    }
  }

  /**
   * Get captured stderr output (useful for debugging).
   */
  getStderr(): string | null {
    const stream = this.transport.stderr
    if (!stream) return null
    // Note: This returns the stream, not accumulated content
    return '[stderr stream available]'
  }

  /**
   * Get the process ID of the MCP server.
   */
  getPid(): number | null {
    return this.transport.pid
  }

  /**
   * Close the MCP connection and kill the subprocess, then delete every
   * file the app downloaded during the session that is still in the
   * browser's output folder. Resolves with the files it couldn't delete,
   * which it also logs; an empty list means none was left.
   */
  async close(): Promise<string[]> {
    this.releaseLaunch()
    try {
      await this.client.close()
    } catch {
      // Ignore close errors
    }

    try {
      // Waits for the browser process to exit, or kills it, so nothing can
      // save a file after the sweep below.
      await this.transport.close()
    } catch {
      // Ignore close errors
    }
    const leftBehind = this.sweepDownloads()
    this.leaveFolderRecord()
    return leftBehind
  }

  /** The browser's output folder, or '' before the session has one. */
  private outputFolder(): string {
    return this.toolOutput
  }

  /** Join the folder's shared record, starting it if no session is open
   * there; a new record lists what is in the folder now. */
  private joinFolderRecord(): void {
    const folder = this.outputFolder()
    if (!folder) return
    let record = recordsByFolder.get(folder)
    if (!record) {
      const filesAtStart = new Map(filesIn(folder).map((file) => [file, fileStamp(file)] as const))
      record = { openSessions: 0, filesAtStart, ownFiles: new Set(), downloadFiles: new Set() }
      recordsByFolder.set(folder, record)
    }
    record.openSessions += 1
    this.folderRecord = record
  }

  /** Leave the record; it goes once no session that overlapped in the
   * folder is still open. Called once, at close. */
  private leaveFolderRecord(): void {
    const record = this.folderRecord
    if (!record) return
    this.folderRecord = undefined
    record.openSessions -= 1
    if (record.openSessions <= 0) {
      for (const [folder, r] of recordsByFolder) if (r === record) recordsByFolder.delete(folder)
    }
  }

  /**
   * Delete what the app downloaded. A file is a download when a browser
   * named it as one, or when it appeared while the folder's sessions were
   * open and no browser named it as its own: a download keeps the app's
   * name, so a name proves nothing.
   *
   * A session that closes while others in the folder are still open
   * deletes only the downloads its own browser named. A file nobody has
   * named yet may be a snapshot another browser is still writing, so that
   * sweep waits for the last session in the folder to close. Then every
   * named download and every unnamed new file goes, and the browsers' own
   * named files stay.
   *
   * A file that was there when the first of them started is never touched
   * while it is unchanged, even when a download was named after it: that
   * download may have been canceled before it saved anything. Once it has
   * changed, a download saved over it, so what is on disk is the download,
   * and it counts as new.
   *
   * Each deletion is checked; the files left behind are logged and
   * returned.
   */
  private sweepDownloads(): string[] {
    const folder = this.outputFolder()
    const record = this.folderRecord
    if (!folder || !record) return []
    const last = record.openSessions <= 1
    // New: not there at the start, or changed since.
    const isNew = (file: string) => !record.filesAtStart.has(file) || record.filesAtStart.get(file) !== fileStamp(file)
    const targets = filesIn(folder).filter((file) =>
      isNew(file) &&
      (last ? record.downloadFiles.has(file) || !record.ownFiles.has(file) : this.downloadFiles.has(file)),
    )
    const leftBehind: string[] = []
    for (const file of targets) {
      try { removeUnder(path.dirname(this.toolOutput), file) } catch { /* checked below */ }
      if (exists(file)) leftBehind.push(file)
    }
    if (leftBehind.length > 0) {
      console.warn(
        `[mcp] couldn't delete ${leftBehind.length} downloaded file(s) the agents' browser left in ${folder}: ` +
          leftBehind.map((f) => path.basename(f)).join(', '),
      )
    }
    return leftBehind
  }
}

/** The files and links directly inside a folder, as full paths; none when
 * it doesn't exist. Folders inside it are never listed. */
function filesIn(folder: string): string[] {
  if (!folder) return []
  try {
    return fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.isFile() || e.isSymbolicLink())
      .map((e) => path.join(folder, e.name))
  } catch {
    return []
  }
}

/** A file's size, last change and identity, to tell whether it changed;
 * '' when it can't be read. Never follows a link. */
function fileStamp(file: string): string {
  try {
    const s = fs.lstatSync(file)
    return `${s.size}:${s.mtimeMs}:${s.ino}`
  } catch {
    return ''
  }
}

/** Whether a path is still there, a link included, without following it. */
function exists(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch {
    return false
  }
}
