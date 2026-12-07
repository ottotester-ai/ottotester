/**
 * Account Settings → Coding agents: the setup panel at the top of the page.
 *
 * It shows the install's own coding-agent address with a copy button, and
 * one tab per coding agent with its command or settings already filled
 * in. Where an agent takes an "add this server" link, the tab has a
 * one-click button for it.
 *
 * The address is the page's own origin plus `/mcp`. That is the address
 * the server names as its sign-in resource (the public web address plus
 * `/mcp`), so what an agent connects to and what it is told to sign in for
 * agree. It is deliberately not `VITE_API_URL`: that can point the web
 * app at a backend on another address, which the server does not name.
 *
 * No token appears anywhere. An agent signs in through the browser the
 * first time it connects (ADR 0042), so the panel only has to hand over
 * the address. Where a token is the only way (the Other tab, the Code tab
 * on a plain http address, and Claude Desktop on a plain http network
 * address), the snippet holds a `<your token>` placeholder and the page
 * never fills it in.
 *
 * The Claude tab has two parts: Claude Code, then Claude Desktop. On a
 * plain http address the Claude Code part adds steps for the Code tab in
 * the Claude desktop app (`CodeTabTokenSteps`). That tab opens only https
 * sign-in pages, so it can't sign in to an http install whatever return
 * address it uses, and it sends a token instead. Claude Desktop can't
 * reach every address. Its Connectors page connects from
 * Anthropic's servers, which reach only an https address on the internet
 * at the standard port, and its own sign-in refuses http pages. So the
 * part follows the address (`desktopRoute`): the Connectors steps for a
 * public https address, with a line that opens the helper steps for an
 * install that's only reachable inside a network; otherwise the steps for
 * the mcp-remote helper, which runs on the person's computer. The helper
 * signs in through the browser only to https or localhost, so on a plain
 * http network address it sends a token instead.
 *
 * Why a file of its own: the Coding agents page holds the agent list,
 * and nothing else in the app builds setup snippets. It sits beside the
 * one page that uses it.
 *
 * The agents are data, not code paths: each is an entry in `AGENT_TABS`
 * with a display label, a tab value and the content it shows. Adding an
 * agent is adding an entry. The two install links follow each tool's own
 * format: Cursor's from its "MCP install links" docs (base64 of the
 * server's settings), VS Code's from its source (the link-safe JSON of a
 * name plus the server's settings), which saves to the user's own
 * `mcp.json`, the same file the VS Code snippet names.
 */
import { useState, type ReactNode } from 'react'
import { ExternalLink } from 'lucide-react'
import { Button, Tabs, TabsContent, TabsList, TabsTrigger, Disclosure, DisclosureTrigger, DisclosurePanel } from '@/components/ui'
import { CopyIconButton } from '@/components/CopyIconButton'
import { DOCS_BASE_URL } from '@/help/HelpPanel'

/** The name an agent saves OttoTester under in its settings. */
const SERVER_NAME = 'ottotester'

/** The address a coding agent connects to: the web app's origin plus `/mcp`. */
export function agentAddress(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/mcp`
}

/**
 * True for a host name that only the person's own computer or network can
 * reach: `localhost` or a `.localhost` / `.local` name, a loopback address
 * (`127.*`, `::1`), a private IPv4 address (`10.*`, `172.16–31.*`,
 * `192.168.*`), or a private or link-local IPv6 address (`fc00::/7`,
 * `fe80::/10`). `host` is a URL's hostname, brackets and all.
 */
function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  // A URL writes an IPv6 address in lowercase with leading zeros dropped,
  // so a private or link-local one starts with a full four-digit group:
  // `fc00`–`fdff` (fc00::/7) or `fe80`–`febf` (fe80::/10). A shorter first
  // group, such as `fc::1`, is `00fc` and outside both.
  if (host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)
  if (!ipv4) return false
  const first = Number(ipv4[1])
  const second = Number(ipv4[2])
  return (
    first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
  )
}

/** How Claude Desktop connects to an address. See `desktopRoute`. */
export type DesktopRoute = 'connectors' | 'helper' | 'helperWithToken'

/**
 * Which steps Claude Desktop needs for this address:
 *   - `connectors`: an https address on the internet at the standard port.
 *     Its Connectors page, which connects from Anthropic's servers, can
 *     reach it, and those servers can't reach a different port.
 *   - `helperWithToken`: plain http anywhere but `localhost` or
 *     `127.0.0.1`. The mcp-remote helper connects to it only with
 *     `--allow-http`, and signs in through the browser only to https or
 *     those two hosts, so it sends a token instead.
 *   - `helper`: everything else (localhost, a private network, another
 *     port). The helper runs on the person's computer and signs in
 *     through the browser.
 * An address that doesn't parse gets the helper, which works wherever
 * the person's computer can reach the install.
 */
export function desktopRoute(address: string): DesktopRoute {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return 'helper'
  }
  if (url.protocol === 'http:') {
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' ? 'helper' : 'helperWithToken'
  }
  if (url.protocol !== 'https:' || url.port !== '' || isLocalOrPrivateHost(url.hostname)) return 'helper'
  return 'connectors'
}

/** Inline code inside a line of instructions. */
function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{children}</code>
}

/** An address on a line of its own, with its copy button. */
function AddressLine({ address }: { address: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="break-all rounded-md border bg-card px-2.5 py-1 font-mono text-[12.5px]">{address}</code>
      <CopyIconButton value={address} title="Copy the address" />
    </div>
  )
}

/** A link to another site, opening in a new tab, with the outside-link icon. */
function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="whitespace-nowrap text-primary hover:underline" href={href} target="_blank" rel="noreferrer">
      {children}
      <ExternalLink className="ml-0.5 inline h-3 w-3 align-[-1px]" aria-hidden="true" />
    </a>
  )
}

/** A command or settings file with its copy button. The header strip
 * matches the test page's script and test plan strips: a small
 * uppercase label, the file name in normal case, the copy icon on the
 * right. */
function Snippet({ label, file, code, copyTitle }: { label: string; file?: string; code: string; copyTitle: string }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-md border">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <span className="min-w-0 truncate">
          {label}
          {file && <span className="ml-1 font-normal normal-case tracking-normal text-foreground/80">· {file}</span>}
        </span>
        <CopyIconButton value={code} title={copyTitle} />
      </div>
      <pre className="overflow-x-auto whitespace-pre bg-muted/40 p-3 font-mono text-xs leading-relaxed">{code}</pre>
    </div>
  )
}

/** A link that opens the agent's own app and asks to add OttoTester. */
function AddLink({ href, label, note }: { href: string; label: string; note: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button asChild variant="outline" size="sm">
        <a href={href}>
          <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {label}
        </a>
      </Button>
      <span className="text-xs text-muted-foreground">{note}</span>
    </div>
  )
}

/** Says to add only OttoTester's part when the settings file already has
 * other servers. */
const MERGE_HINT = (
  <>
    If the file already lists other servers, add the <Code>{SERVER_NAME}</Code> part beside them.
  </>
)

/** Where the helper's own page and Node.js live. */
const HELPER_PAGE_URL = 'https://www.npmjs.com/package/mcp-remote'
const NODE_URL = 'https://nodejs.org'

/** The help page's sections for the Code tab and for Node from Homebrew.
 * The anchors are the ids the docs site gives those two headings. */
const CODE_TAB_HELP_URL = `${DOCS_BASE_URL}/coding-agents/#in-the-claude-apps-code-tab`
const HOMEBREW_HELP_URL = `${DOCS_BASE_URL}/coding-agents/#node-from-homebrew-on-a-mac`

/** True for a plain http address. An address that doesn't parse isn't
 * one. */
function isPlainHttp(address: string): boolean {
  try {
    return new URL(address).protocol === 'http:'
  } catch {
    return false
  }
}

/** The Code tab in the Claude desktop app, on a plain http address. It
 * opens only https sign-in pages, so it can't sign in here, and a token
 * sent as a header skips sign-in. The command saves OttoTester for every
 * folder (`--scope user`), since the Code tab opens whichever folder the
 * person picks. */
function CodeTabTokenSteps({ address }: { address: string }) {
  return (
    <div className="space-y-2.5">
      <p>
        <strong>Using the Code tab in the Claude app?</strong> It opens only https sign-in pages, so it can't sign you
        in here. Make a token on the <strong>Personal access tokens</strong> page, then run this instead, with your
        token in place of <Code>{'<your token>'}</Code>:
      </p>
      <Snippet
        label="Terminal"
        code={`claude mcp add --transport http --scope user ${SERVER_NAME} ${address} --header "Authorization: Bearer <your token>"`}
        copyTitle="Copy the Code tab command"
      />
      <p className="text-muted-foreground">
        Added OttoTester before? Run <Code>claude mcp remove {SERVER_NAME}</Code> first. Then start a new session in the
        Code tab. No <Code>claude</Code> command? <OutLink href={CODE_TAB_HELP_URL}>See the help page</OutLink>
      </p>
    </div>
  )
}

/** The environment variable the token-sending entry reads the header from. */
const TOKEN_HEADER_VARIABLE = 'OTTOTESTER_AUTH'

/**
 * The desktop app's settings file entry that runs the helper with this
 * install's address. With `withToken`, the helper may use a plain http
 * address (`--allow-http`) and sends a personal access token as a header.
 * The header value sits in `env`, written as `Authorization:${…}` with no
 * space in `args`, because the desktop app on Windows splits an argument
 * that holds a space. Written by hand rather than with `JSON.stringify`'s
 * indenting, so `args` stays on one line as in the help page.
 */
function helperSettings(address: string, withToken: boolean): string {
  const args = ['-y', 'mcp-remote', address]
  if (withToken) args.push('--allow-http', '--header', `Authorization:\${${TOKEN_HEADER_VARIABLE}}`)
  const lines = ['{', '  "mcpServers": {', `    "${SERVER_NAME}": {`, '      "command": "npx",']
  const argsLine = `      "args": [${args.map((arg) => JSON.stringify(arg)).join(', ')}]`
  if (withToken) {
    lines.push(`${argsLine},`, '      "env": {', `        "${TOKEN_HEADER_VARIABLE}": "Bearer <your token>"`, '      }')
  } else {
    lines.push(argsLine)
  }
  lines.push('    }', '  }', '}')
  return lines.join('\n')
}

/** Claude Desktop through the mcp-remote helper, which runs on the
 * person's computer and so reaches any address that computer can. With
 * `withToken` (a plain http network address, where the helper can't sign
 * in through the browser), the person makes a token and the helper sends
 * it. */
function HelperSteps({ address, withToken = false }: { address: string; withToken?: boolean }) {
  return (
    <>
      <p>
        Claude Desktop connects through <strong>mcp-remote</strong>, a small free helper that runs on your computer.
      </p>
      <ol className="list-decimal space-y-2.5 pl-5">
        <li className="space-y-1">
          <p>
            Install Node.js 18 or later. <OutLink href={NODE_URL}>Get Node.js</OutLink>
          </p>
          <p className="text-muted-foreground">
            Node.js from Homebrew on a Mac? The Claude app may not find it.{' '}
            <OutLink href={HOMEBREW_HELP_URL}>See the fix</OutLink>
          </p>
        </li>
        {withToken && (
          <li>
            Make a token on the <strong>Personal access tokens</strong> page. mcp-remote can't sign in through your
            browser to a plain http address like this one, so it sends the token instead.
          </li>
        )}
        <li className="space-y-2">
          <p>
            In the Claude app, open <strong>Settings → Developer → Edit Config</strong> and add this to{' '}
            <Code>claude_desktop_config.json</Code>
            {withToken ? (
              <>
                , with your token in place of <Code>{'<your token>'}</Code>:
              </>
            ) : (
              ':'
            )}
          </p>
          <Snippet
            label="Settings"
            file="claude_desktop_config.json"
            code={helperSettings(address, withToken)}
            copyTitle="Copy the settings"
          />
        </li>
        <li>
          {withToken
            ? "Restart the Claude app. OttoTester's tools then show in the app."
            : 'Restart the Claude app. Your browser opens OttoTester so you can sign in.'}
        </li>
      </ol>
      <p className="text-muted-foreground">
        mcp-remote isn't part of OttoTester. It comes from the MCP community, and Node.js fetches it the first time it
        runs.{' '}
        {withToken && (
          <>
            <Code>--allow-http</Code> lets it use a plain http address, so use it only on a network you trust.{' '}
          </>
        )}
        <OutLink href={HELPER_PAGE_URL}>About mcp-remote</OutLink>
      </p>
    </>
  )
}

/** Claude Desktop through its Connectors page, for an address on the
 * internet. The address alone can't tell whether an https name is only
 * reachable inside a company network, so the last line opens the helper
 * steps for that case. */
function ConnectorSteps({ address }: { address: string }) {
  const [helperShown, setHelperShown] = useState(false)
  return (
    <>
      <ol className="list-decimal space-y-2.5 pl-5">
        <li>
          In the Claude app, open <strong>Customize → Connectors → Add custom connector</strong>.
        </li>
        <li className="space-y-2">
          <p>
            Paste this address and select <strong>Add</strong>:
          </p>
          <AddressLine address={address} />
        </li>
        <li>
          Select <strong>Connect</strong>. Your browser opens OttoTester so you can sign in.
        </li>
      </ol>
      {/* Gapped as the box around these steps spaces its rows (space-y-2.5),
          which can't reach inside a display: contents wrapper. */}
      <Disclosure expanded={helperShown} onExpandedChange={setHelperShown} className="flex flex-col gap-2.5">
        <p className="text-muted-foreground">
          Not reachable from the internet, for example only inside your company network? Use the mcp-remote steps
          instead.{' '}
          <DisclosureTrigger className="text-primary hover:underline">
            {helperShown ? 'Hide them' : 'Show them'}
          </DisclosureTrigger>
        </p>
        <DisclosurePanel>
          <HelperSteps address={address} />
        </DisclosurePanel>
      </Disclosure>
    </>
  )
}

interface AgentTab {
  /** The tab's key. */
  value: string
  /** The tab's label: the agent's name. */
  label: string
  /** What the tab shows, for this install's address. */
  content: (address: string) => ReactNode
}

/** One tab per coding agent, in the order the tabs show. The first opens
 * by default. */
export const AGENT_TABS: readonly AgentTab[] = [
  {
    value: 'claude',
    label: 'Claude',
    content: (address) => (
      <>
        <p className="font-medium">Claude Code</p>
        <p>Run this once in a terminal:</p>
        <Snippet
          label="Terminal"
          code={`claude mcp add --transport http ${SERVER_NAME} ${address}`}
          copyTitle="Copy the command"
        />
        <p className="text-muted-foreground">
          Then start Claude Code and type <Code>/mcp</Code>. Your browser opens OttoTester so you can sign in.
        </p>
        {isPlainHttp(address) && <CodeTabTokenSteps address={address} />}
        <div className="space-y-2.5 border-t pt-3">
          <p className="font-medium">Claude Desktop</p>
          {desktopRoute(address) === 'connectors' ? (
            <ConnectorSteps address={address} />
          ) : (
            <HelperSteps address={address} withToken={desktopRoute(address) === 'helperWithToken'} />
          )}
        </div>
      </>
    ),
  },
  {
    value: 'codex',
    label: 'Codex',
    content: (address) => (
      <>
        <p>Run this once in a terminal:</p>
        <Snippet label="Terminal" code={`codex mcp add ${SERVER_NAME} --url ${address}`} copyTitle="Copy the command" />
        <p className="text-muted-foreground">
          Codex opens your browser right away so you can sign in. If it doesn't, run{' '}
          <Code>codex mcp login {SERVER_NAME}</Code>.
        </p>
        <p>
          Or add this to <Code>~/.codex/config.toml</Code>, then run <Code>codex mcp login {SERVER_NAME}</Code>:
        </p>
        <Snippet
          label="Settings"
          file="~/.codex/config.toml"
          code={`[mcp_servers.${SERVER_NAME}]\nurl = ${JSON.stringify(address)}`}
          copyTitle="Copy the settings"
        />
        <p className="text-muted-foreground">
          Codex in your editor and the ChatGPT desktop app read the same settings, so this connects them too.
        </p>
      </>
    ),
  },
  {
    value: 'cursor',
    label: 'Cursor',
    content: (address) => (
      <>
        <AddLink
          href={`cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER_NAME}&config=${encodeURIComponent(
            btoa(JSON.stringify({ url: address })),
          )}`}
          label="Add to Cursor"
          note="Opens Cursor, which asks before adding OttoTester."
        />
        <p>
          Or add this to <Code>~/.cursor/mcp.json</Code>. {MERGE_HINT}
        </p>
        <Snippet
          label="Settings"
          file="~/.cursor/mcp.json"
          code={JSON.stringify({ mcpServers: { [SERVER_NAME]: { url: address } } }, null, 2)}
          copyTitle="Copy the settings"
        />
        <p className="text-muted-foreground">Cursor opens your browser to sign in the first time it uses OttoTester.</p>
      </>
    ),
  },
  {
    value: 'gemini-cli',
    label: 'Gemini CLI',
    content: (address) => (
      <>
        <p>Run this once in a terminal:</p>
        <Snippet
          label="Terminal"
          code={`gemini mcp add --transport http ${SERVER_NAME} ${address}`}
          copyTitle="Copy the command"
        />
        <p className="text-muted-foreground">
          Then start Gemini CLI. It opens your browser so you can sign in. If it doesn't, type{' '}
          <Code>/mcp auth {SERVER_NAME}</Code>.
        </p>
      </>
    ),
  },
  {
    value: 'opencode',
    label: 'OpenCode',
    content: (address) => (
      <>
        <p>Run this once in a terminal:</p>
        <Snippet label="Terminal" code={`opencode mcp add ${SERVER_NAME} --url ${address}`} copyTitle="Copy the command" />
        <p className="text-muted-foreground">
          Then run <Code>opencode mcp auth {SERVER_NAME}</Code>. Your browser opens OttoTester so you can sign in.
        </p>
      </>
    ),
  },
  {
    value: 'vscode',
    label: 'VS Code',
    content: (address) => (
      <>
        <AddLink
          href={`vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: SERVER_NAME, type: 'http', url: address }))}`}
          label="Add to VS Code"
          note="Opens VS Code, which asks before adding OttoTester."
        />
        <p>
          Or, in VS Code, run <strong>MCP: Open User Configuration</strong> and add this. {MERGE_HINT}
        </p>
        <Snippet
          label="Settings"
          file="mcp.json"
          code={JSON.stringify({ servers: { [SERVER_NAME]: { type: 'http', url: address } } }, null, 2)}
          copyTitle="Copy the settings"
        />
        <p className="text-muted-foreground">VS Code opens your browser to sign in the first time it uses OttoTester.</p>
      </>
    ),
  },
  {
    value: 'other',
    label: 'Other',
    content: (address) => (
      <>
        <p>
          Any coding agent that supports MCP over HTTP can connect. MCP is the standard way coding agents use outside
          tools. It needs two things:
        </p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">Address</dt>
          <dd className="min-w-0 break-all font-mono text-xs leading-5">{address}</dd>
          <dt className="text-muted-foreground">Sign-in</dt>
          <dd>Through your browser, the first time it connects</dd>
        </dl>
        <p>
          <strong>Agent can't open a browser, or runs on its own?</strong> Make a token on the{' '}
          <strong>Personal access tokens</strong> page, and have the agent send it with every request as this header:
        </p>
        <Snippet label="Header" code="Authorization: Bearer <your token>" copyTitle="Copy the header" />
        <p className="text-muted-foreground">
          Replace <Code>{'<your token>'}</Code> with the token. The page never fills it in for you.
        </p>
      </>
    ),
  },
]

/** The setup panel. `origin` defaults to the address the page was opened
 * at; tests pass another to check what an install at that address sees. */
export function AgentSetup({ origin = window.location.origin }: { origin?: string }) {
  const address = agentAddress(origin)
  return (
    <div className="space-y-4 rounded-md border p-4">
      <p className="text-sm font-semibold">Connect an agent</p>
      <div>
        <p className="mb-1.5 text-sm font-medium">OttoTester's address</p>
        <AddressLine address={address} />
        <p className="mt-1.5 text-xs text-muted-foreground">
          The first time an agent connects, it opens your browser so you can sign in and pick its workspaces.
        </p>
      </div>
      <Tabs defaultValue={AGENT_TABS[0]!.value}>
        {/* Wraps onto a second line on a narrow screen, rather than
            pushing the page wider. */}
        <TabsList className="h-auto flex-wrap justify-start">
          {AGENT_TABS.map((tab) => (
            <TabsTrigger key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {AGENT_TABS.map((tab) => (
          <TabsContent key={tab.value} value={tab.value} className="min-w-0 space-y-2.5 text-sm">
            {tab.content(address)}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  )
}
