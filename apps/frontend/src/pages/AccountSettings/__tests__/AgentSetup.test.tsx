/**
 * AccountSettings → Tokens → the coding-agent setup panel.
 *
 * Pins what each tab hands the person: the install's own address, each
 * agent's command or settings with that address filled in, the two
 * install links in the format each tool reads, and no token anywhere.
 * The snippets are parsed (JSON, the install links' payloads), not just
 * searched for the address, so a snippet that would not load in the
 * agent fails here.
 */
import { MemoryRouter } from 'react-router-dom'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DOCS_BASE_URL } from '@/help/HelpPanel'
import { AgentSetup, AGENT_TABS, desktopRoute } from '../AgentSetup'

/** An install opened at this address. */
const ORIGIN = 'http://localhost:8090'

const writeText = vi.fn<(s: string) => Promise<void>>()

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})

const LOCAL = 'http://localhost:8090/mcp'

/** Opens a tab by its label. */
function openTab(label: string) {
  fireEvent.click(screen.getByRole('tab', { name: label }))
}

/** The text of the snippet whose copy button has this title. */
function snippetFor(copyTitle: string): string {
  const button = screen.getByRole('button', { name: copyTitle })
  return button.closest('div.rounded-md')!.querySelector('pre')!.textContent!
}

/** Clicks a copy button and returns what reached the clipboard. */
async function copy(copyTitle: string): Promise<string> {
  fireEvent.click(screen.getByRole('button', { name: copyTitle }))
  await act(async () => {})
  return writeText.mock.calls.at(-1)![0]
}

describe('AgentSetup', () => {
  it("shows the app's own address plus /mcp, as text, and copies exactly that", async () => {
    render(<AgentSetup origin={ORIGIN} />)
    expect(screen.getByText(LOCAL)).toBeInTheDocument()
    expect(await copy('Copy the address')).toBe(LOCAL)
  })

  it('uses the address the page was opened at by default, not a separate backend address', () => {
    render(<AgentSetup />)
    expect(screen.getByText(`${window.location.origin}/mcp`)).toBeInTheDocument()
  })

  it('lists the tabs in order, with Claude open first', () => {
    render(<AgentSetup origin={ORIGIN} />)
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Claude',
      'Codex',
      'Cursor',
      'Gemini CLI',
      'OpenCode',
      'VS Code',
      'Other',
    ])
    expect(screen.getByRole('tab', { name: 'Claude' })).toHaveAttribute('aria-selected', 'true')
  })

  it('marks the open tab for screen readers and shows its panel', () => {
    render(<AgentSetup origin={ORIGIN} />)
    openTab('Codex')
    expect(screen.getByRole('tab', { name: 'Codex' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Claude' })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('tabpanel', { name: 'Codex' })).toHaveTextContent('codex mcp add')
  })

  it.each([
    ['http://localhost:8090', 'http://localhost:8090/mcp'],
    ['https://app.ottotester.ai', 'https://app.ottotester.ai/mcp'],
    ['https://app.ottotester.ai/', 'https://app.ottotester.ai/mcp'],
  ])('reads %s as %s', async (origin, address) => {
    render(<AgentSetup origin={origin} />)
    // On an https address the Claude Desktop connector step shows it again.
    expect(screen.getAllByText(address).length).toBeGreaterThan(0)
    fireEvent.click(screen.getAllByRole('button', { name: 'Copy the address' })[0]!)
    await act(async () => {})
    expect(writeText).toHaveBeenLastCalledWith(address)
  })

  it('opens on Claude, with the Claude Code command and how to sign in, then Claude Desktop', async () => {
    render(<AgentSetup origin={ORIGIN} />)
    expect(snippetFor('Copy the command')).toBe(`claude mcp add --transport http ottotester ${LOCAL}`)
    expect(await copy('Copy the command')).toBe(`claude mcp add --transport http ottotester ${LOCAL}`)
    expect(screen.getByText('/mcp')).toBeInTheDocument()
    const code = screen.getByText('Claude Code', { selector: 'p' })
    const desktop = screen.getByText('Claude Desktop', { selector: 'p' })
    expect(code.compareDocumentPosition(desktop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  describe("Claude Code in the Claude app's Code tab", () => {
    /** The command the Code tab steps give for this address. */
    const codeTabCommand = (address: string) =>
      `claude mcp add --transport http --scope user ottotester ${address} --header "Authorization: Bearer <your token>"`

    it.each([
      ['http://localhost:8090', 'http://localhost:8090/mcp', 'a local install'],
      ['http://192.168.1.20:8090', 'http://192.168.1.20:8090/mcp', 'a network address'],
    ])('at %s, gives a token command with %s, since the Code tab opens only https sign-in pages (%s)', async (origin, address) => {
      render(<AgentSetup origin={origin} />)
      expect(screen.getByText(/Using the Code tab in the Claude app\?/, { selector: 'strong' })).toBeInTheDocument()
      expect(screen.getByText(/It opens only https sign-in pages/)).toBeInTheDocument()
      expect(snippetFor('Copy the Code tab command')).toBe(codeTabCommand(address))
      expect(await copy('Copy the Code tab command')).toBe(codeTabCommand(address))
      expect(screen.getByText('claude mcp remove ottotester')).toBeInTheDocument()
      const help = screen.getByRole('link', { name: 'See the help page' })
      expect(help).toHaveAttribute('href', `${DOCS_BASE_URL}/coding-agents/#in-the-claude-apps-code-tab`)
      expect(help).toHaveAttribute('target', '_blank')
    })

    it('sits between the Claude Code sign-in line and Claude Desktop', () => {
      render(<AgentSetup origin={ORIGIN} />)
      const signIn = screen.getByText('/mcp')
      const codeTab = screen.getByText(/Using the Code tab in the Claude app\?/, { selector: 'strong' })
      const desktop = screen.getByText('Claude Desktop', { selector: 'p' })
      expect(signIn.compareDocumentPosition(codeTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(codeTab.compareDocumentPosition(desktop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it.each(['https://ottotester.acme.com', 'https://localhost:8443'])('at %s, leaves the Code tab steps out', (origin) => {
      render(<AgentSetup origin={origin} />)
      expect(screen.queryByText(/Code tab/)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Copy the Code tab command' })).not.toBeInTheDocument()
    })
  })

  describe('Claude Desktop', () => {
    /** The desktop app's settings entry for this address, as the helper steps show it. */
    const helperEntry = (address: string) => ({
      mcpServers: { ottotester: { command: 'npx', args: ['-y', 'mcp-remote', address] } },
    })

    it('on a local address, shows the mcp-remote steps with this address filled in', async () => {
      render(<AgentSetup origin={ORIGIN} />)
      expect(screen.getByRole('link', { name: 'Get Node.js' })).toHaveAttribute('href', 'https://nodejs.org')
      expect(screen.getByText('Settings → Developer → Edit Config')).toBeInTheDocument()
      expect(JSON.parse(snippetFor('Copy the settings'))).toEqual(helperEntry(LOCAL))
      expect(JSON.parse(await copy('Copy the settings'))).toEqual(helperEntry(LOCAL))
      expect(screen.getByText(/Restart the Claude app/)).toBeInTheDocument()
      expect(screen.getByText(/mcp-remote isn't part of OttoTester/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'About mcp-remote' })).toHaveAttribute(
        'href',
        'https://www.npmjs.com/package/mcp-remote',
      )
      expect(screen.getByRole('link', { name: 'Get Node.js' })).toHaveAttribute('target', '_blank')
      expect(screen.queryByText('Customize → Connectors → Add custom connector')).not.toBeInTheDocument()
    })

    it("links the mcp-remote steps to the help page's fix for Node.js from Homebrew", () => {
      render(<AgentSetup origin={ORIGIN} />)
      expect(screen.getByText(/Node\.js from Homebrew on a Mac\?/)).toBeInTheDocument()
      const fix = screen.getByRole('link', { name: 'See the fix' })
      expect(fix).toHaveAttribute('href', `${DOCS_BASE_URL}/coding-agents/#node-from-homebrew-on-a-mac`)
      expect(fix).toHaveAttribute('target', '_blank')
      // It sits in the Node.js step, before the settings step.
      const nodeStep = screen.getByRole('link', { name: 'Get Node.js' }).closest('li')!
      expect(nodeStep).toContainElement(fix)
    })

    it('on a public https address, shows the Connectors steps with this address and its copy button', async () => {
      const address = 'https://ottotester.acme.com/mcp'
      render(<AgentSetup origin="https://ottotester.acme.com" />)
      expect(screen.getByText('Customize → Connectors → Add custom connector')).toBeInTheDocument()
      // The panel's own address line and the connector step both copy the address.
      const copyButtons = screen.getAllByRole('button', { name: 'Copy the address' })
      expect(copyButtons).toHaveLength(2)
      fireEvent.click(copyButtons[1]!)
      await act(async () => {})
      expect(writeText).toHaveBeenLastCalledWith(address)
      expect(screen.getByText(/Your browser opens OttoTester so you can sign in/, { selector: 'li' })).toBeInTheDocument()
      // The helper steps stay out of the way until asked for.
      expect(screen.queryByRole('link', { name: 'Get Node.js' })).not.toBeInTheDocument()
    })

    it('on a public https address, opens the mcp-remote steps from the line under the Connectors steps', () => {
      const address = 'https://ottotester.acme.com/mcp'
      render(<AgentSetup origin="https://ottotester.acme.com" />)
      expect(screen.getByText(/only inside your company network/)).toBeInTheDocument()
      const toggle = screen.getByRole('button', { name: 'Show them' })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(toggle)
      expect(screen.getByRole('button', { name: 'Hide them' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('link', { name: 'Get Node.js' })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'See the fix' })).toBeInTheDocument()
      expect(JSON.parse(snippetFor('Copy the settings'))).toEqual(helperEntry(address))
      fireEvent.click(screen.getByRole('button', { name: 'Hide them' }))
      expect(screen.queryByRole('link', { name: 'Get Node.js' })).not.toBeInTheDocument()
    })

    it('on a plain http network address, has the helper send a token, with --allow-http', async () => {
      const address = 'http://192.168.1.20:8090/mcp'
      render(<AgentSetup origin="http://192.168.1.20:8090" />)
      expect(screen.getByText(/Make a token on the/, { selector: 'li' })).toHaveTextContent(
        "Make a token on the Personal access tokens page. mcp-remote can't sign in through your browser to a plain http address like this one, so it sends the token instead.",
      )
      const entry = {
        mcpServers: {
          ottotester: {
            command: 'npx',
            args: ['-y', 'mcp-remote', address, '--allow-http', '--header', 'Authorization:${OTTOTESTER_AUTH}'],
            env: { OTTOTESTER_AUTH: 'Bearer <your token>' },
          },
        },
      }
      expect(JSON.parse(snippetFor('Copy the settings'))).toEqual(entry)
      expect(JSON.parse(await copy('Copy the settings'))).toEqual(entry)
      // No argument holds a space: the desktop app on Windows splits one that does.
      for (const arg of entry.mcpServers.ottotester.args) expect(arg).not.toMatch(/\s/)
      expect(screen.getByText(/OttoTester's tools then show in the app/)).toBeInTheDocument()
      // Only Claude Code's line, above, mentions a browser sign-in.
      expect(screen.queryByText(/Your browser opens OttoTester/, { selector: 'li' })).not.toBeInTheDocument()
      expect(screen.getByText(/use it only on a network you trust/)).toBeInTheDocument()
    })
  })

  describe('desktopRoute', () => {
    it.each([
      ['https://app.ottotester.ai/mcp', 'the hosted app'],
      ['https://ottotester.acme.com/mcp', 'a self-hosted install on its own domain'],
      ['https://ottotester.acme.com:443/mcp', 'the standard port written out'],
      ['https://172.32.0.1/mcp', 'just past the 172.16–31 private range'],
      ['https://172.15.0.1/mcp', 'just before the 172.16–31 private range'],
      ['https://8.8.8.8/mcp', 'a public IP address'],
      ['https://localhost.example.com/mcp', 'a public name that starts with localhost'],
      ['https://[2001:db8::1]/mcp', 'a public IPv6 address'],
      ['https://[fc::1]/mcp', 'an IPv6 address whose first group is 00fc, outside fc00::/7'],
      ['https://[fe8::1]/mcp', 'an IPv6 address whose first group is 0fe8, outside fe80::/10'],
      ['https://[fec0::1]/mcp', 'just past fe80::/10'],
    ])('sends %s to the Connectors page (%s)', (address) => {
      expect(desktopRoute(address)).toBe('connectors')
    })

    it.each([
      ['http://localhost:8090/mcp', 'the default local install'],
      ['http://127.0.0.1:8090/mcp', 'loopback over http'],
      ['https://localhost:8443/mcp', 'localhost'],
      ['https://otto.localhost/mcp', 'a localhost name'],
      ['https://127.1.2.3/mcp', 'loopback'],
      ['https://[::1]:8443/mcp', 'IPv6 loopback'],
      ['https://[fd12:3456::1]/mcp', 'a private IPv6 address'],
      ['https://[fc00::1]/mcp', 'the start of fc00::/7'],
      ['https://[fdff::1]/mcp', 'the end of fc00::/7'],
      ['https://[fe80::1]/mcp', 'a link-local IPv6 address'],
      ['https://[febf::1]/mcp', 'the end of fe80::/10'],
      ['https://10.0.4.7/mcp', 'private 10.*'],
      ['https://172.16.0.1/mcp', 'private 172.16.*'],
      ['https://172.31.255.254/mcp', 'private 172.31.*'],
      ['https://192.168.1.20/mcp', 'private 192.168.*'],
      ['https://ottotester.local/mcp', 'a .local name'],
      ['https://ottotester.acme.com:8443/mcp', 'a public name on another port'],
      ['not an address', 'an address that does not parse'],
    ])('sends %s to the helper with browser sign-in (%s)', (address) => {
      expect(desktopRoute(address)).toBe('helper')
    })

    it.each([
      ['http://192.168.1.20:8090/mcp', 'a private network address'],
      ['http://ottotester.local:8090/mcp', 'a .local name'],
      ['http://ottotester.acme.com/mcp', 'a public name'],
      ['http://[::1]:8090/mcp', 'IPv6 loopback, which the helper only takes with --allow-http'],
    ])('sends plain http %s to the helper with a token (%s)', (address) => {
      expect(desktopRoute(address)).toBe('helperWithToken')
    })
  })

  it('shows the Gemini CLI command and how to sign in if the browser does not open', async () => {
    render(<AgentSetup origin={ORIGIN} />)
    openTab('Gemini CLI')
    expect(snippetFor('Copy the command')).toBe(`gemini mcp add --transport http ottotester ${LOCAL}`)
    expect(await copy('Copy the command')).toBe(`gemini mcp add --transport http ottotester ${LOCAL}`)
    expect(screen.getByText('/mcp auth ottotester')).toBeInTheDocument()
  })

  it('uses only icon copy buttons, with no text label, in every tab', () => {
    const { container } = render(<AgentSetup origin="https://ottotester.acme.com" />)
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }))
    for (const tab of AGENT_TABS) {
      openTab(tab.label)
      const copyButtons = [...container.querySelectorAll('button[title^="Copy"]')]
      expect(copyButtons.length).toBeGreaterThan(0)
      for (const button of copyButtons) expect(button.textContent?.trim()).toBe('')
    }
  })

  it('shows the Codex command, how to sign in, and its settings file', () => {
    render(<AgentSetup origin={ORIGIN} />)
    openTab('Codex')
    expect(snippetFor('Copy the command')).toBe(`codex mcp add ottotester --url ${LOCAL}`)
    expect(screen.getAllByText('codex mcp login ottotester').length).toBeGreaterThan(0)
    expect(snippetFor('Copy the settings')).toBe(`[mcp_servers.ottotester]\nurl = "${LOCAL}"`)
  })

  it("links to Cursor's add-server prompt and shows its mcp.json", () => {
    // Inside a router, as in the app: an editor's link must keep its scheme.
    render(<MemoryRouter><AgentSetup origin={ORIGIN} /></MemoryRouter>)
    openTab('Cursor')
    const href = screen.getByRole('link', { name: 'Add to Cursor' }).getAttribute('href')!
    expect(href.startsWith('cursor://anysphere.cursor-deeplink/mcp/install?')).toBe(true)
    const params = new URL(href).searchParams
    expect(params.get('name')).toBe('ottotester')
    expect(JSON.parse(atob(params.get('config')!))).toEqual({ url: LOCAL })
    expect(JSON.parse(snippetFor('Copy the settings'))).toEqual({ mcpServers: { ottotester: { url: LOCAL } } })
  })

  it('shows the OpenCode command and how to sign in', () => {
    render(<AgentSetup origin={ORIGIN} />)
    openTab('OpenCode')
    expect(snippetFor('Copy the command')).toBe(`opencode mcp add ottotester --url ${LOCAL}`)
    expect(screen.getByText('opencode mcp auth ottotester')).toBeInTheDocument()
  })

  it("links to VS Code's add-server prompt and shows the user mcp.json it saves to", () => {
    // Inside a router, as in the app: an editor's link must keep its scheme.
    render(<MemoryRouter><AgentSetup origin={ORIGIN} /></MemoryRouter>)
    openTab('VS Code')
    const href = screen.getByRole('link', { name: 'Add to VS Code' }).getAttribute('href')!
    expect(href.startsWith('vscode:mcp/install?')).toBe(true)
    expect(JSON.parse(decodeURIComponent(href.slice('vscode:mcp/install?'.length)))).toEqual({
      name: 'ottotester',
      type: 'http',
      url: LOCAL,
    })
    expect(screen.getByText('MCP: Open User Configuration')).toBeInTheDocument()
    expect(JSON.parse(snippetFor('Copy the settings'))).toEqual({
      servers: { ottotester: { type: 'http', url: LOCAL } },
    })
  })

  it('tells any other agent the address, the browser sign-in, and how to use a token instead', () => {
    render(<AgentSetup origin={ORIGIN} />)
    openTab('Other')
    expect(screen.getAllByText(LOCAL)).toHaveLength(2)
    expect(screen.getByText('Through your browser, the first time it connects')).toBeInTheDocument()
    expect(snippetFor('Copy the header')).toBe('Authorization: Bearer <your token>')
  })

  it('leaves Claude Desktop out of the Other tab, since the Claude tab covers it', () => {
    render(<AgentSetup origin={ORIGIN} />)
    openTab('Other')
    expect(screen.queryByText(/Claude Desktop/)).not.toBeInTheDocument()
  })

  it('puts no token in any tab, snippet or link', () => {
    const { container } = render(<AgentSetup origin={ORIGIN} />)
    for (const tab of AGENT_TABS) {
      openTab(tab.label)
      const text = container.textContent!
      const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '')
      for (const value of [text, ...hrefs]) {
        expect(value).not.toMatch(/otto_pat_/)
        // The only "Bearer" is the placeholder the person fills in.
        expect(value.replace(/Bearer <your token>/g, '')).not.toMatch(/Bearer/)
      }
    }
  })
})
