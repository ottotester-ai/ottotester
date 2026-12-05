/**
 * The browser tool client's limit per call: the run's "Time limit per
 * browser action". Each call passes it to the MCP SDK as the request
 * timeout, unless the call names its own (the writer's setup step), and
 * with neither the SDK's own 60 seconds applies, as before.
 *
 * The SDK client is replaced so the test sees exactly what each call asks
 * it for, and a timeout the SDK throws comes back as `isTimeout`.
 */
import { noRunUser } from './_runUser.js'
import { afterAll, describe, it, expect, vi, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// A real run folder: starting the browser tool makes its output folder
// in it (`prepareRunFolder`).
const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-run-'))
afterAll(() => fs.rmSync(runDir, { recursive: true, force: true }))

const sdk = vi.hoisted(() => ({
  callTool: vi.fn(async (..._args: unknown[]) => ({ content: [{ type: 'text', text: 'ok' }] })),
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    async close() {}
  },
}))

vi.mock('@modelcontextprotocol/sdk/client', () => ({
  Client: class {
    async connect() {}
    async listTools() { return { tools: [] } }
    async close() {}
    callTool(...args: unknown[]) { return sdk.callTool(...args) }
  },
}))

const { PlaywrightMcpClient, MCP_REQUEST_TIMEOUT } = await import('../mcpClient.js')

beforeEach(() => {
  sdk.callTool.mockClear()
})

/** The request options the SDK was asked to use on its last call. */
const lastOptions = () => sdk.callTool.mock.calls.at(-1)![2]

describe('PlaywrightMcpClient — the limit per browser action', () => {
  it('gives every call the limit it was created with', async () => {
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, stepTimeout: 120_000 })
    await client.callTool('browser_click', { ref: 'e1' })
    expect(lastOptions()).toEqual({ timeout: 120_000 })
    expect(client.stepTimeoutMs).toBe(120_000)
  })

  it("lets a call that names its own limit keep it, like the writer's setup step", async () => {
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, stepTimeout: 120_000 })
    await client.callTool('generator_setup_page', {}, { timeoutMs: 600_000 })
    expect(lastOptions()).toEqual({ timeout: 600_000 })
  })

  it("leaves the SDK's own limit when none is given, and reports it", async () => {
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    await client.callTool('browser_click', { ref: 'e1' })
    expect(lastOptions()).toBeUndefined()
    expect(client.stepTimeoutMs).toBe(60_000)
  })

  it('reports a call that ran past it as a timeout', async () => {
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, stepTimeout: 120_000 })
    sdk.callTool.mockRejectedValueOnce(Object.assign(new Error('Request timed out'), { code: MCP_REQUEST_TIMEOUT }))
    const result = await client.callTool('browser_run_code_unsafe', { code: 'async () => {}' })
    expect(result).toMatchObject({ isError: true, isTimeout: true })
  })

  it('remembers a call that ran past it until asked, for tools that wrap the browser', async () => {
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, stepTimeout: 120_000 })
    await client.callTool('browser_click', { ref: 'e1' })
    expect(client.takeTimedOutCall()).toBeNull()

    sdk.callTool.mockRejectedValueOnce(Object.assign(new Error('Request timed out'), { code: MCP_REQUEST_TIMEOUT }))
    await client.callTool('browser_run_code_unsafe', { code: 'async () => {}' })
    expect(client.takeTimedOutCall()).toBe('browser_run_code_unsafe')
    // Asked once, then forgotten.
    expect(client.takeTimedOutCall()).toBeNull()
  })
})
