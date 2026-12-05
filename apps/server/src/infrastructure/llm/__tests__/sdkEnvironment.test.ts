/**
 * A blank SDK base address does not stop the server.
 *
 * AI SDK 7's OpenAI and Anthropic packages build a default client when they
 * load, and that client throws on a blank `OPENAI_BASE_URL` or
 * `ANTHROPIC_BASE_URL`. The dev container passed one, and a self-hoster's
 * `.env` can too. The crash happens when the package first loads, so the
 * real check runs in a fresh process: it loads the supplier clients with
 * both settings blank, the way a container starts, and builds a client of
 * each kind.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { dropBlankSdkBaseUrls } from '../sdkEnvironment.js'

const SERVER = path.resolve(import.meta.dirname, '../../../..')

describe('blank SDK base addresses', () => {
  it('are removed, and real values and other settings are left alone', () => {
    const env: NodeJS.ProcessEnv = {
      OPENAI_BASE_URL: '',
      ANTHROPIC_BASE_URL: '   ',
      MODEL_BASE_URL_OPENAI: '',
      OTHER: '',
    }
    dropBlankSdkBaseUrls(env)
    expect(env).toEqual({ MODEL_BASE_URL_OPENAI: '', OTHER: '' })

    const set: NodeJS.ProcessEnv = { OPENAI_BASE_URL: 'https://proxy.test/v1' }
    dropBlankSdkBaseUrls(set)
    expect(set).toEqual({ OPENAI_BASE_URL: 'https://proxy.test/v1' })
  })

  it('do not stop the supplier clients from loading or building', () => {
    const script = [
      "const m = await import('./src/infrastructure/llm/modelClients.ts')",
      "m.chatModel('openai', 'gpt-5.4-mini', { apiKey: 'test-key' })",
      "m.chatModel('anthropic', 'claude-sonnet-4-5', { apiKey: 'test-key' })",
      "console.log('loaded')",
    ].join('\n')
    const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: SERVER,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, OPENAI_BASE_URL: '', ANTHROPIC_BASE_URL: ' ' },
    })
    expect(res.stderr).not.toContain('baseURL must be a non-empty string')
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('loaded')
  }, 90_000)
})
