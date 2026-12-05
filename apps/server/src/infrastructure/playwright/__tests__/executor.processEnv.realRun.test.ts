/**
 * What a Playwright process a run starts can see of the server's
 * environment: the system's own settings and the run's, and none of the
 * server's secrets. A team's own imported test code runs in that process,
 * so this is what it could read.
 *
 * The pure cases check `playwrightProcessEnv`. The last runs a spec
 * through the real `runPlaywright`, the one place a run starts Playwright,
 * with real `npx` and real Playwright, on this machine's own system
 * settings: the spec writes the environment it sees to a file. So it also
 * checks that `npx` and Playwright still start with only the allowed
 * settings, on Windows and on Linux. The spec uses no page, so no browser
 * starts.
 */
import { noRunUser } from './_runUser.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { TestResult } from '@server/types/index.js'
import { ensureNodeModulesLink, playwrightProcessEnv, runPlaywright, STREAMING_REPORTER_CODE } from '../executor.js'

/** Server secrets, as a server's own environment holds them. */
const SERVER_SECRETS = {
  MASTER_KEY: 'master-key-value',
  MONGODB_URI: 'mongodb://db.internal:27017/ottotester',
  MONGODB_BI_URI: 'mongodb://db.internal:27017/ottotester_bi',
  BETTER_AUTH_SECRET: 'sign-in-secret',
  MODEL_API_KEY_OPENAI: 'sk-openai',
  MODEL_API_KEY_OTTOCLOUD: 'sk-ottocloud',
  TAVILY_API_KEY: 'tvly-key',
  GITHUB_APP_PRIVATE_KEY: 'private-key',
  AWS_SECRET_ACCESS_KEY: 'aws-secret',
}

describe('playwrightProcessEnv', () => {
  const base = {
    ...SERVER_SECRETS,
    Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.COM;.EXE;.CMD',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)', HOME: '/root', LC_ALL: 'C.UTF-8', https_proxy: 'http://proxy:3128',
    PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright', XDG_CACHE_HOME: '/cache', NODE_EXTRA_CA_CERTS: '/ca.pem',
    NODE_OPTIONS: '--require ./agent.js', npm_config__authToken: 'npm-token',
  }

  it("keeps the system's own settings, by name or family and in any case", () => {
    const env = playwrightProcessEnv({}, base)
    expect(env).toEqual({
      Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.COM;.EXE;.CMD',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)', HOME: '/root', LC_ALL: 'C.UTF-8', https_proxy: 'http://proxy:3128',
      PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright', XDG_CACHE_HOME: '/cache', NODE_EXTRA_CA_CERTS: '/ca.pem',
    })
  })

  it("adds the run's own settings over a system setting of the same name", () => {
    const env = playwrightProcessEnv({ AUTH_ADMIN_PASSWORD: 'pw', OTTOTESTER_RUN_ID: 'run-1', HOME: '/run-home' }, base)
    expect(env).toMatchObject({ AUTH_ADMIN_PASSWORD: 'pw', OTTOTESTER_RUN_ID: 'run-1', HOME: '/run-home' })
  })

  it("drops a server secret even when it is copied into the run's own settings", () => {
    const env = playwrightProcessEnv({ MONGODB_URI: 'mongodb://db', master_key: 'mk', MODEL_API_KEY_GOOGLE: 'g', AUTH_ADMIN_API_KEY: 'the-apps-own-key' }, base)
    expect(env).not.toHaveProperty('MONGODB_URI')
    expect(env).not.toHaveProperty('master_key')
    expect(env).not.toHaveProperty('MODEL_API_KEY_GOOGLE')
    // A credential the run signs in with is the run's, whatever its name.
    expect(env.AUTH_ADMIN_API_KEY).toBe('the-apps-own-key')
  })

  // The older supplier key names still work on the server, so they are
  // server secrets too. A team's own setting that merely ends in _API_KEY
  // is the run's.
  it('drops every model key name, the older supplier names and the embedding key included', () => {
    const legacy = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY', 'DEFAULT_EMBEDDING_API_KEY', 'OPENAI_EMBEDDING_API_KEY']
    const env = playwrightProcessEnv({ ...Object.fromEntries(legacy.map(n => [n, 'k'])), TEST_USER_MANAGER_API_KEY: 'the-teams-own' }, base)
    for (const n of legacy) expect(env).not.toHaveProperty(n)
    expect(env.TEST_USER_MANAGER_API_KEY).toBe('the-teams-own')
  })
})

describe('a Playwright process a run starts', () => {
  let dir = ''
  const set: string[] = []

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'otto-process-env-'))
    ensureNodeModulesLink(dir)
    fs.mkdirSync(path.join(dir, 'specs'))
    fs.writeFileSync(path.join(dir, 'specs', 'env.spec.ts'), `import { test } from '@playwright/test'
import * as fs from 'node:fs'
test('reads its environment', () => {
  fs.writeFileSync(process.env.ENV_SEEN_FILE!, JSON.stringify(process.env))
})
`)
    fs.writeFileSync(path.join(dir, 'playwright.config.ts'), "export default { testDir: 'specs', reporter: [['./streaming-reporter.cjs']] }\n")
    fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
    for (const [name, value] of Object.entries(SERVER_SECRETS)) {
      if (process.env[name] === undefined) {
        process.env[name] = value
        set.push(name)
      }
    }
  })
  afterAll(async () => {
    for (const name of set) delete process.env[name]
    if (!dir) return
    // The link itself first, never recursing into the real node_modules.
    await unlink(path.join(dir, 'node_modules')).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it("sees the run's settings and the system's, and none of the server's secrets", async () => {
    const seenFile = path.join(dir, 'env-seen.json')
    const results: TestResult[] = []
    const out = await runPlaywright({ runUser: noRunUser,
      runDir: dir, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1',
      // A mistake that copies a secret into the run's settings is caught too.
      extraEnv: { ENV_SEEN_FILE: seenFile, AUTH_ADMIN_PASSWORD: 'admin-pw', OTTOTESTER_RUN_ID: 'run-1', MONGODB_URI: SERVER_SECRETS.MONGODB_URI },
      onTestComplete: r => results.push(r),
    })

    expect(out.spawnError, out.stderrTail).toBeUndefined()
    expect(results.map(r => [r.name, r.status]), out.stderrTail).toEqual([['reads its environment', 'passed']])
    const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')) as Record<string, string>
    for (const name of Object.keys(SERVER_SECRETS)) expect(seen, name).not.toHaveProperty(name)
    expect(Object.keys(seen).filter(k => /^MODEL_API_KEY_|_API_KEY$|SECRET|MASTER_KEY|MONGODB/i.test(k))).toEqual([])
    expect(Object.values(seen).filter(v => Object.values(SERVER_SECRETS).includes(v))).toEqual([])
    expect(seen).toMatchObject({ AUTH_ADMIN_PASSWORD: 'admin-pw', OTTOTESTER_RUN_ID: 'run-1', CI: 'true' })
  }, 120_000)
})
