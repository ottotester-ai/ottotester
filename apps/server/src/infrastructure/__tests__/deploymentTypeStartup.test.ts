/**
 * `DEPLOYMENT_TYPE` at the server's real start (`src/index.ts`).
 *
 * Each case starts the real entry point in its own process, with only the
 * settings it needs. `index.ts` loads `../.env` from where it starts, so
 * each case starts in its own empty folder, with a settings file next to
 * it only when the case is about one. A bad value exits before the
 * database. A good one is logged and the start goes on to the next check,
 * the missing master key, so no case reaches a database. The model key is
 * a placeholder: the server exits before anything is sent.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const server = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const REFUSED = 'DEPLOYMENT_TYPE must be self-hosted or hosted, or blank for self-hosted.'
const MISSING_MASTER_KEY = '[crypto] MASTER_KEY env var is missing'

const homes: string[] = []
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }) })

/** Start the server with these process settings and, optionally, this
 * settings file; its exit code and output. */
function start(settings: Record<string, string>, settingsFile?: string): { code: number | null; output: string } {
  const home = mkdtempSync(join(tmpdir(), 'deployment-type-start-'))
  homes.push(home)
  mkdirSync(join(home, 'cwd'))
  if (settingsFile !== undefined) writeFileSync(join(home, '.env'), settingsFile)
  const run = spawnSync(
    join(server, 'node_modules/.bin/tsx'),
    ['--tsconfig', join(server, 'tsconfig.json'), join(server, 'src/index.ts')],
    {
      cwd: join(home, 'cwd'),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        DEFAULT_MODEL: 'openai:gpt-4o-mini',
        MODEL_API_KEY_OPENAI: 'placeholder-not-a-key',
        ...settings,
      },
      encoding: 'utf-8',
      timeout: 90_000,
    },
  )
  return { code: run.status, output: `${run.stdout}${run.stderr}` }
}

describe('the real start, with DEPLOYMENT_TYPE', () => {
  it('exits before the database on a bad process value, with the fixed message', () => {
    const { code, output } = start({ DEPLOYMENT_TYPE: 'cloud' })
    expect(code).toBe(1)
    expect(output).toContain(REFUSED)
    expect(output).not.toContain('cloud')
    expect(output).not.toContain(MISSING_MASTER_KEY)
  }, 120_000)

  it('exits the same way on a bad quoted value in the settings file', () => {
    const { code, output } = start({}, 'DEPLOYMENT_TYPE="cloud"\n')
    expect(code).toBe(1)
    expect(output).toContain(REFUSED)
    expect(output).not.toContain(MISSING_MASTER_KEY)
  }, 120_000)

  it('logs the type and goes on, for hosted in quotes in the settings file', () => {
    const { output } = start({}, 'DEPLOYMENT_TYPE="hosted"\n')
    expect(output).toContain('[deployment] DEPLOYMENT_TYPE=hosted')
    expect(output).toContain(MISSING_MASTER_KEY)
  }, 120_000)

  it('logs self-hosted when it is not set', () => {
    const { output } = start({})
    expect(output).toContain('[deployment] DEPLOYMENT_TYPE=self-hosted.')
    expect(output).toContain(MISSING_MASTER_KEY)
  }, 120_000)
})
