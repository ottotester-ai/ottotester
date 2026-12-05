/**
 * Verifies that `PlaywrightMcpClient.create` merges the caller-
 * supplied `env` option into the spawned subprocess env. Pre-fix
 * the MCP subprocess only inherited
 * `process.env`, which didn't contain `AUTH_<ROLE>_<FIELD>` keys —
 * those live in Mongo and are composed into `agentCtx.authEnv` at
 * run start. Without this merge, fixture specs invoked as seedFiles
 * via `generator_setup_page` fail with `assertCredentialEnv:
 * missing env var(s)`. And that of the server's own environment it
 * passes only the system's settings (`playwrightProcessEnv`), never the
 * server's secrets.
 *
 * We don't actually spawn the MCP server here — that would require
 * Playwright + a real config. Instead we intercept
 * `StdioClientTransport` at construction time and assert on the env
 * the caller is asking it to spawn with.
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

const hoisted = vi.hoisted(() => ({
  capturedTransportOptions: null as null | {
    command: string
    args: string[]
    cwd?: string
    env: Record<string, string | undefined>
  },
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    constructor(opts: typeof hoisted.capturedTransportOptions) {
      hoisted.capturedTransportOptions = opts
    }
    async close() {}
  },
}))

vi.mock('@modelcontextprotocol/sdk/client', () => ({
  Client: class {
    async connect() { /* no-op for env-capture test */ }
    async listTools() { return { tools: [] } }
    async close() {}
  },
}))

import { PlaywrightMcpClient } from '../mcpClient.js'

beforeEach(() => {
  hoisted.capturedTransportOptions = null
})

describe('PlaywrightMcpClient.create — env option merge', () => {
  it('merges caller-supplied env into the spawn env on top of process.env', async () => {
    await PlaywrightMcpClient.create({ runUser: noRunUser,
      cwd: runDir,
      env: {
        AUTH_SUBSCRIBER_USERNAME: 'sub@example.com',
        AUTH_SUBSCRIBER_PASSWORD: 'redacted',
      },
    })
    const env = hoisted.capturedTransportOptions?.env ?? {}
    expect(env.AUTH_SUBSCRIBER_USERNAME).toBe('sub@example.com')
    expect(env.AUTH_SUBSCRIBER_PASSWORD).toBe('redacted')
  })

  // The browser tool loads the run's config, which can import a team's
  // own config and code, so it gets the system's settings and the
  // caller's, and none of the server's secrets.
  it("keeps the system's settings and leaves out the server's own", async () => {
    const secrets = { MASTER_KEY: 'mk', MONGODB_URI: 'mongodb://db', BETTER_AUTH_SECRET: 'bas', MODEL_API_KEY_OPENAI: 'sk', TAVILY_API_KEY: 'tv', OTTOTESTER_TEST_INHERIT: 'inherited-value' }
    Object.assign(process.env, secrets, { PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright' })
    try {
      await PlaywrightMcpClient.create({ runUser: noRunUser,
        cwd: runDir,
        env: { AUTH_FOO_USERNAME: 'foo' },
      })
      const env = hoisted.capturedTransportOptions?.env ?? {}
      for (const name of Object.keys(secrets)) expect(env).not.toHaveProperty(name)
      expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe('/ms-playwright')
      expect(Object.keys(env).some(k => k.toUpperCase() === 'PATH')).toBe(true)
      expect(env.AUTH_FOO_USERNAME).toBe('foo')
      // As before: the browser tool never ran with CI set.
      expect(env).not.toHaveProperty('CI')
    } finally {
      for (const name of [...Object.keys(secrets), 'PLAYWRIGHT_BROWSERS_PATH']) delete process.env[name]
    }
  })

  it('caller-supplied env overrides a system setting of the same name', async () => {
    const before = process.env.TZ
    process.env.TZ = 'UTC'
    try {
      await PlaywrightMcpClient.create({ runUser: noRunUser,
        cwd: runDir,
        env: { TZ: 'America/Chicago' },
      })
      expect(hoisted.capturedTransportOptions?.env.TZ).toBe('America/Chicago')
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  })

  it('color overrides always win — FORCE_COLOR and NO_COLOR cannot be overridden via the env option', async () => {
    // Defense: if a caller accidentally tried to set FORCE_COLOR='1'
    // via env (e.g. to mirror their dev terminal), the MCP subprocess
    // would emit ANSI escape codes into the agent's tool output and
    // break parsing. The color overrides come AFTER the caller env
    // spread, so they always win.
    await PlaywrightMcpClient.create({ runUser: noRunUser,
      cwd: runDir,
      env: { FORCE_COLOR: '1', NO_COLOR: '0' },
    })
    const env = hoisted.capturedTransportOptions?.env ?? {}
    expect(env.FORCE_COLOR).toBe('0')
    expect(env.NO_COLOR).toBe('1')
  })

  it('works without an env option (no caller-supplied keys, just the system settings + color overrides)', async () => {
    await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir })
    const env = hoisted.capturedTransportOptions?.env ?? {}
    expect(env.FORCE_COLOR).toBe('0')
    expect(env.NO_COLOR).toBe('1')
  })
})
