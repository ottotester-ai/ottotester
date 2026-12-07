/**
 * `PLAN_ENTITLEMENT_SOURCE` and its old name at the server's real start
 * (`src/index.ts`), and the startup lines that name it.
 *
 * Each case starts the real entry point in its own process, from an empty
 * folder so no settings file is loaded, with only the settings it needs.
 * The check runs after settings load and before the database. A case that
 * passes it stops at the next startup check, the missing master key, so
 * no case ever reaches a database. The model key is a placeholder: the
 * server exits before anything is sent.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  accountHealth,
  describeAccountSetup,
  describeAccountSetupProblem,
} from '../index.js'
import { billingHandoffGapWarning } from '@server/application/entitlement/billingGate.js'

const server = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const MISSING_MASTER_KEY = '[crypto] MASTER_KEY env var is missing'
const OLD_NAME_WARNING = '[accounts] ENTITLEMENT_SOURCE is the old name of PLAN_ENTITLEMENT_SOURCE.'

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'plan-source-start-'))
  mkdirSync(join(home, 'cwd'))
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

/** Start the server with these settings; its exit code and output. */
function start(settings: Record<string, string>): { code: number | null; output: string } {
  const run = spawnSync(
    join(server, 'node_modules/.bin/tsx'),
    ['--tsconfig', join(server, 'tsconfig.json'), join(server, 'src/index.ts')],
    {
      // `index.ts` loads `../.env` from here, which doesn't exist.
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

const count = (text: string, part: string) => text.split(part).length - 1

describe('the real start, with PLAN_ENTITLEMENT_SOURCE and ENTITLEMENT_SOURCE', () => {
  it('exits when both are set to different values, naming both settings and neither value', () => {
    const { code, output } = start({ PLAN_ENTITLEMENT_SOURCE: 'remote', ENTITLEMENT_SOURCE: 'remot' })
    expect(code).toBe(1)
    expect(output).toContain('PLAN_ENTITLEMENT_SOURCE and its old name ENTITLEMENT_SOURCE are both set, to different values')
    expect(output).not.toContain('remot')
    expect(output).not.toContain(MISSING_MASTER_KEY)
  }, 120_000)

  it('starts with one warning when both match after spaces and case', () => {
    const { output } = start({ PLAN_ENTITLEMENT_SOURCE: ' REMOTE ', ENTITLEMENT_SOURCE: 'remote' })
    expect(count(output, OLD_NAME_WARNING)).toBe(1)
    expect(output).toContain(MISSING_MASTER_KEY)
  }, 120_000)

  it('starts with one warning naming the new setting when only the old name is set', () => {
    const { output } = start({ ENTITLEMENT_SOURCE: 'remote' })
    expect(count(output, OLD_NAME_WARNING)).toBe(1)
    expect(output).toContain('Copy its value into PLAN_ENTITLEMENT_SOURCE')
    expect(output).toContain(MISSING_MASTER_KEY)
  }, 120_000)

  it('starts with no warning when only the new name is set', () => {
    const { output } = start({ PLAN_ENTITLEMENT_SOURCE: 'remote' })
    expect(output).not.toContain('ENTITLEMENT_SOURCE is the old name')
    expect(output).toContain(MISSING_MASTER_KEY)
  }, 120_000)
})

describe('the startup lines name PLAN_ENTITLEMENT_SOURCE', () => {
  const KEYS = ['PLAN_ENTITLEMENT_SOURCE', 'ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'MODEL_API_KEY_OTTOCLOUD', 'CALL_NOTE_SIGNING_KEY', 'ACCOUNT_SERVICE_URL', 'ACCOUNT_SERVICE_PUBLIC_URL'] as const
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k] }
  })
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('in the account setup line, local or remote', () => {
    expect(describeAccountSetup()).toContain('PLAN_ENTITLEMENT_SOURCE=local')
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ACCOUNT_SCOPE = 'organization'
    expect(describeAccountSetup()).toContain('PLAN_ENTITLEMENT_SOURCE=remote')
  })

  it('in the billing check', () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env.CALL_NOTE_SIGNING_KEY = 'placeholder'
    expect(billingHandoffGapWarning()).toContain('PLAN_ENTITLEMENT_SOURCE=remote')
  })

  it('in the health report and the setup problem line', () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ACCOUNT_SCOPE = 'install'
    const health = accountHealth()
    expect(health?.problems.every((p) => p.includes('PLAN_ENTITLEMENT_SOURCE=remote'))).toBe(true)
    expect(describeAccountSetupProblem({ setting: 'X', problem: 'is wrong' })).toContain('PLAN_ENTITLEMENT_SOURCE=remote')
  })
})
