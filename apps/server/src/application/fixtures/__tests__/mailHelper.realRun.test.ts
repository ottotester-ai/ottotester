/**
 * `waitForEmail`, against real Playwright.
 *
 * The run folder holds the helper file as a run writes it, and the specs
 * call back to the real mail route behind the real run token check. Only
 * `findEmail` is a stand-in here, answering per address, so these tests
 * pin what the helper itself does: the order of emails within one
 * attempt, a wait that outlasts the test's own time limit, the failure
 * messages, and what reaches the report. Reading a real mailbox is
 * `mailHelper.greenmail.realRun.test.ts`.
 *
 * The specs open no page, so no browser is started.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import express from 'express'

const TOKEN = 'd'.repeat(64)
const RUN_ID = 'run-mail-1'

const fake = vi.hoisted(() => ({
  calls: [] as Array<{ to: string; subject?: string; since: Date; skip: readonly string[]; at: number }>,
  firstAsk: new Map<string, number>(),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: async (runId: string) => (runId === RUN_ID ? { workspaceId: 'ws-1', subprocessToken: TOKEN } : null),
}))

vi.mock('@server/application/mailboxes/index.js', () => {
  const email = (id: string, subject: string, extra: Record<string, unknown> = {}) => ({
    id,
    from: 'no-reply@acme.test',
    subject,
    shownSubject: subject,
    receivedAt: new Date('2026-01-31T09:00:12Z'),
    text: 'Hello Casey. SECRET-TEXT',
    links: ['https://app.acme.test/reset?t=SECRET-LINK'],
    code: null,
    attachments: [],
    ...extra,
  })
  return {
    findEmail: async (_workspaceId: string, q: { to: string; subject?: string; since: Date; skip?: readonly string[] }) => {
      const now = Date.now()
      fake.calls.push({ to: q.to, subject: q.subject, since: q.since, skip: [...(q.skip ?? [])], at: now })
      if (!fake.firstAsk.has(q.to)) fake.firstAsk.set(q.to, now)
      const skip = q.skip ?? []
      switch (q.to) {
        case 'casey+order@acme.test':
          if (!skip.includes('7:1')) return { status: 'found', email: email('7:1', 'Reset your password') }
          if (!skip.includes('7:2')) {
            return {
              status: 'found',
              email: email('7:2', 'Your receipt', {
                attachments: [{ name: 'receipt.txt', contentType: 'text/plain', content: Buffer.from('Total: $41.20') }],
              }),
            }
          }
          return { status: 'none' }
        case 'casey+late@acme.test':
          return now - (fake.firstAsk.get(q.to) ?? now) >= 3000 ? { status: 'found', email: email('7:3', 'Welcome') } : { status: 'none' }
        case 'casey+near-end@acme.test':
          return now - (fake.firstAsk.get(q.to) ?? now) >= 2500 ? { status: 'found', email: email('7:5', 'Arrived late') } : { status: 'none' }
        case 'casey+code@acme.test':
          return { status: 'found', email: email('7:4', 'Your code is 482913', { shownSubject: 'Your code is [code hidden]', code: '482913' }) }
        case 'casey+refused@acme.test':
          return { status: 'unreadable', reason: 'wrong-password', retry: false, message: 'The mail server refused the username or password. Update credentials with a new app password.' }
        case 'casey+down@acme.test':
          return { status: 'unreadable', reason: 'unreachable', retry: true, message: "OttoTester couldn't reach imap.acme.test on port 993. Check the server name and port." }
        case 'someone@acme.test':
          return { status: 'wrong-address', message: "someone@acme.test isn't the test mailbox's address. Use casey@acme.test." }
        default:
          return { status: 'none' }
      }
    },
  }
})

const { MAIL_HELPER_SOURCE } = await import('../runtime.js')
const { mailRuntimeRouter } = await import('@server/routes/runtime/mail.js')
const { ensureNodeModulesLink } = await import('@server/infrastructure/playwright/executor.js')

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 1,
  retries: 0,
  timeout: 30000,
  reporter: [['json', { outputFile: 'results.json' }]],
})
`

const SPEC = `import { test, expect } from '@playwright/test'
import { waitForEmail } from './mail'

test('reads two emails in order', async () => {
  const first = await waitForEmail({ to: 'casey+order@acme.test' })
  const second = await waitForEmail({ to: 'casey+order@acme.test' })
  expect(first.subject).toBe('Reset your password')
  expect(first.links.length).toBe(1)
  expect(first.receivedAt.toISOString()).toBe('2026-01-31T09:00:12.000Z')
  expect(second.subject).toBe('Your receipt')
  expect(second.attachments.map(a => a.name)).toEqual(['receipt.txt'])
  expect(Buffer.from(second.attachments[0].content).toString()).toBe('Total: $41.20')
})

test('waits past its own time limit', async () => {
  test.setTimeout(3000)
  const email = await waitForEmail({ to: 'casey+late@acme.test', timeout: 9000 })
  expect(email.subject).toBe('Welcome')
})

test('catches an email that arrives near the end of a short wait', async () => {
  const email = await waitForEmail({ to: 'casey+near-end@acme.test', timeout: 4000 })
  expect(email.subject).toBe('Arrived late')
})

test('shows a code in the subject hidden', async () => {
  const email = await waitForEmail({ to: 'casey+code@acme.test' })
  expect(email.code?.length).toBe(6)
})

test('fails when no email arrives', async () => {
  await waitForEmail({ to: 'casey+none@acme.test', subject: 'Reset', timeout: 2000 })
})

test('stops at once when the mailbox refuses the password', async () => {
  await waitForEmail({ to: 'casey+refused@acme.test', timeout: 60000 })
})

test('keeps trying a server it cannot reach', async () => {
  await waitForEmail({ to: 'casey+down@acme.test', timeout: 9000 })
})

test('fails for an address that is not the mailbox', async () => {
  await waitForEmail({ to: 'someone@acme.test' })
})

test('refuses a wait over five minutes', async () => {
  await waitForEmail({ to: 'casey+order@acme.test', timeout: 300001 })
})
`

interface ReportStep { title: string; error?: { message?: string }; steps?: ReportStep[] }
interface ReportResult { status: string; duration: number; errors: Array<{ message?: string }>; steps: ReportStep[] }
interface ReportSuite { specs: Array<{ title: string; tests: Array<{ results: ReportResult[] }> }>; suites?: ReportSuite[] }

let dir: string
let server: http.Server
let output = ''
let reportText = ''
let startedAt = 0
const results = new Map<string, ReportResult>()

/** Every step title, with "!" before a failed one. */
function stepsOf(r: ReportResult): string[] {
  const out: string[] = []
  const walk = (steps: ReportStep[]) => {
    for (const s of steps) {
      out.push((s.error ? '!' : '') + s.title)
      walk(s.steps ?? [])
    }
  }
  walk(r.steps)
  return out
}

function result(title: string): ReportResult {
  const r = results.get(title)
  if (!r) throw new Error(`no result for "${title}":\n` + output)
  return r
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const app = express()
  app.use(express.json())
  app.use('/api/runtime/runs', mailRuntimeRouter)
  server = http.createServer(app)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  dir = await mkdtemp(path.join(tmpdir(), 'otto-mail-helper-'))
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), CONFIG)
  fs.writeFileSync(path.join(dir, 'tests', 'mail.ts'), MAIL_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'tests', 'mail.spec.ts'), SPEC)

  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
  startedAt = Date.now()
  output = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [cli, 'test'], {
      cwd: dir,
      env: { ...process.env, OTTOTESTER_BACKEND_URL: backendUrl, OTTOTESTER_RUN_ID: RUN_ID, OTTOTESTER_RUN_TOKEN: TOKEN },
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { out += d.toString() })
    child.on('close', () => resolve(out))
  })
  const reportPath = path.join(dir, 'results.json')
  if (!fs.existsSync(reportPath)) throw new Error('Playwright wrote no report:\n' + output)
  reportText = fs.readFileSync(reportPath, 'utf8')
  const report = JSON.parse(reportText) as { suites: ReportSuite[] }
  const walk = (suites: ReportSuite[]) => {
    for (const suite of suites) {
      for (const spec of suite.specs) results.set(spec.title, spec.tests[0].results[0])
      walk(suite.suites ?? [])
    }
  }
  walk(report.suites)
}, 180_000)

afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  if (!dir) return
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('waitForEmail in a real run', () => {
  it('returns one email per call, in order, and adds a step for each', () => {
    const r = result('reads two emails in order')
    expect(r.status, output).toBe('passed')
    expect(stepsOf(r)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Email to casey\+order@acme\.test arrived: 'Reset your password' from no-reply@acme\.test after \d+ s$/),
      expect.stringMatching(/^Email to casey\+order@acme\.test arrived: 'Your receipt' from no-reply@acme\.test after \d+ s$/),
    ]))
    const asks = fake.calls.filter((c) => c.to === 'casey+order@acme.test')
    expect(asks.map((c) => c.skip)).toEqual([[], ['7:1']])
    // The window starts before the test process ran the test.
    expect(asks[0].since.getTime()).toBeLessThan(asks[0].at)
    expect(asks[0].since.getTime()).toBeGreaterThan(startedAt - 5000)
  })

  it('makes the test time limit longer by the wait', () => {
    expect(result('waits past its own time limit').status, output).toBe('passed')
  })

  it('keeps looking until the wait ends, so late mail is still caught', () => {
    expect(result('catches an email that arrives near the end of a short wait').status, output).toBe('passed')
    expect(fake.calls.filter((c) => c.to === 'casey+near-end@acme.test').length).toBeGreaterThanOrEqual(3)
  })

  it('shows the subject with its code hidden', () => {
    const steps = stepsOf(result('shows a code in the subject hidden'))
    expect(steps.some((s) => s.includes("'Your code is [code hidden]'"))).toBe(true)
  })

  it('fails with the address and subject when no email arrives in time', () => {
    const r = result('fails when no email arrives')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain('No email to casey+none@acme.test with "Reset" in its subject arrived within 2 seconds.')
    expect(stepsOf(r)).toContain(`!Email to casey+none@acme.test with "Reset" in its subject didn't arrive`)
    // The wait lasts its full time, and no look runs past it.
    expect(r.duration).toBeGreaterThanOrEqual(2000)
    expect(r.duration).toBeLessThan(4000)
  })

  it('stops at once when the mailbox refuses the password', () => {
    const r = result('stops at once when the mailbox refuses the password')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain('The mail server refused the username or password.')
    expect(r.duration).toBeLessThan(15_000)
    expect(fake.calls.filter((c) => c.to === 'casey+refused@acme.test')).toHaveLength(1)
  })

  it("keeps asking about a server it can't reach, then says so instead of no email", () => {
    const r = result('keeps trying a server it cannot reach')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain("The test mailbox couldn't be read in 9 seconds: OttoTester couldn't reach imap.acme.test")
    expect(fake.calls.filter((c) => c.to === 'casey+down@acme.test').length).toBeGreaterThanOrEqual(2)
  })

  it("fails for an address that isn't the mailbox's", () => {
    const r = result('fails for an address that is not the mailbox')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain("isn't the test mailbox's address")
  })

  it('refuses a wait over five minutes before asking', () => {
    const r = result('refuses a wait over five minutes')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain('waitForEmail can wait at most 300 seconds.')
  })

  it("puts none of an email's text, links or code in the report", () => {
    expect(reportText).not.toContain('SECRET-TEXT')
    expect(reportText).not.toContain('SECRET-LINK')
    expect(reportText).not.toContain('482913')
  })
})
