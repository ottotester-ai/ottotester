/**
 * `PlaywrightMcpClient.create` closes the tool server whenever it doesn't
 * return a client: when listing the tools fails, and when the caller
 * stops it (`signal`) while the server has connected but not yet listed
 * its tools. Otherwise a caller that gives up leaves a server process
 * running, and each retry adds another.
 *
 * The SDK's client and transport are stand-ins, so no server is started.
 */
import { noRunUser } from './_runUser.js'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// A real run folder: starting the browser tool makes its output folder
// in it (`prepareRunFolder`).
const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-run-'))
afterAll(() => fs.rmSync(runDir, { recursive: true, force: true }))

const hoisted = vi.hoisted(() => ({
  transportClosed: 0,
  listTools: (() => Promise.resolve({ tools: [] })) as () => Promise<{ tools: unknown[] }>,
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    async close() { hoisted.transportClosed++ }
  },
}))

vi.mock('@modelcontextprotocol/sdk/client', () => ({
  Client: class {
    async connect() { /* connects at once */ }
    listTools() { return hoisted.listTools() }
    async close() {}
  },
}))

import { PlaywrightMcpClient } from '../mcpClient.js'

beforeEach(() => {
  hoisted.transportClosed = 0
  hoisted.listTools = () => Promise.resolve({ tools: [] })
})

describe('PlaywrightMcpClient.create when the server never becomes ready', () => {
  it('closes the server when listing the tools fails', async () => {
    hoisted.listTools = () => Promise.reject(new Error('no tools'))
    await expect(PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })).rejects.toThrow('no tools')
    expect(hoisted.transportClosed).toBe(1)
  })

  it('closes the server when stopped while listing the tools stalls', async () => {
    hoisted.listTools = () => new Promise(() => { /* never answers */ })
    const stop = new AbortController()
    const created = PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, signal: stop.signal })
    await new Promise(r => setTimeout(r, 0))
    expect(hoisted.transportClosed).toBe(0)
    stop.abort()
    await expect(created).rejects.toThrow(/stopped/)
    expect(hoisted.transportClosed).toBe(1)
  })

  it('closes the server when stopped before it starts', async () => {
    const stop = new AbortController()
    stop.abort()
    await expect(PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, signal: stop.signal })).rejects.toThrow(/stopped/)
    expect(hoisted.transportClosed).toBe(1)
  })

  it('returns a client, server open, when it starts normally', async () => {
    const stop = new AbortController()
    await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, signal: stop.signal })
    stop.abort()
    expect(hoisted.transportClosed).toBe(0)
  })
})
