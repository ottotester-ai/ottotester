/**
 * Reading a real mailbox in a real run: a page sends a password reset
 * email, and a spec waits for it with `waitForEmail` and follows its link.
 *
 * Everything from the spec to the mailbox is real: the helper file as a
 * run writes it, the mail route behind the real run token check,
 * `findEmail`, the IMAP client and the mail parser. The mail server is
 * GreenMail, a test mail server, on this machine's loopback ports. Only
 * the saved mailbox connection is a stand-in, pointing at GreenMail, and
 * the virus scanner is the mock one.
 *
 * The page sends to the run's `+tag` address, and GreenMail files it in
 * casey's mailbox with the tag kept in To, as Gmail does (see
 * `_greenMail.ts` for how it is started). `imapflow` is used directly only
 * to check which emails ended up marked read.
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
import { ImapFlow } from 'imapflow'
import { greenMailUp, inCi, IMAP_PORT, MAILBOX, PASSWORD, sendMail } from '@server/infrastructure/email/__tests__/_greenMail.js'

const TOKEN = 'e'.repeat(64)
const RUN_ID = 'run-mail-greenmail'

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: async (runId: string) => (runId === RUN_ID ? { workspaceId: 'ws-1', subprocessToken: TOKEN } : null),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: async () => 'org-1',
}))
vi.mock('@server/domain/mailboxes/index.js', () => ({
  findByWorkspace: async () => ({
    address: 'casey@acme.test',
    host: '127.0.0.1',
    port: 3143,
    secure: false,
    username: 'casey@acme.test',
    secret: 'saved-envelope',
  }),
  decryptMailboxSecret: () => 'right-password',
  MailboxExistsError: class extends Error {},
  MailboxChangedError: class extends Error {},
}))

/** Send one email over SMTP to `to`, `+tag` and all. Every reply is
 * checked for its expected code. */
const running = await greenMailUp()

const { MAIL_HELPER_SOURCE } = await import('../runtime.js')
const { mailRuntimeRouter } = await import('@server/routes/runtime/mail.js')
const { resetVirusScannerForTests } = await import('@server/infrastructure/virusScanning/index.js')
const { ensureNodeModulesLink } = await import('@server/infrastructure/playwright/executor.js')

/** New addresses every time this file runs, since GreenMail keeps its
 * mail between runs. */
const TAG = Date.now().toString(36)
const RESET_TO = `casey+reset${TAG}@acme.test`
const NONE_TO = `casey+none${TAG}@acme.test`
const WELCOME_TO = `casey+welcome${TAG}@acme.test`

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 1,
  retries: 0,
  timeout: 30000,
  reporter: [['json', { outputFile: 'results.json' }]],
  use: { headless: true, baseURL: process.env.APP_URL },
})
`

const SPEC = `import { test, expect } from '@playwright/test'
import { waitForEmail } from './mail'

test('resets the password through the email link', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Email').fill('${RESET_TO}')
  await page.getByRole('button', { name: 'Send reset link' }).click()
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
  const email = await waitForEmail({ to: '${RESET_TO}', subject: 'Reset your password' })
  const link = email.links.find(l => l.includes('/reset?'))
  expect(link, 'the reset email holds a reset link').toBeTruthy()
  await page.goto(link!)
  await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible()
})

test('fails when no email arrives', async () => {
  await waitForEmail({ to: '${NONE_TO}', subject: 'Reset', timeout: 3000 })
})

test('fails on an email whose subject does not match', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Email').fill('${WELCOME_TO}')
  await page.getByRole('button', { name: 'Send welcome' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome sent' })).toBeVisible()
  await waitForEmail({ to: '${WELCOME_TO}', subject: 'Reset your password', timeout: 6000 })
})
`

interface ReportStep { title: string; error?: { message?: string }; steps?: ReportStep[] }
interface ReportResult { status: string; errors: Array<{ message?: string }>; steps: ReportStep[] }
interface ReportSuite { specs: Array<{ title: string; tests: Array<{ results: ReportResult[] }> }>; suites?: ReportSuite[] }

let dir: string
let server: http.Server
let output = ''
const results = new Map<string, ReportResult>()
const issuedTokens = new Set<string>()

function titles(r: ReportResult): string[] {
  const out: string[] = []
  const walk = (steps: ReportStep[]) => {
    for (const s of steps) {
      out.push(s.title)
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

/** The flags of every email in the mailbox sent to `to`. */
async function flagsFor(to: string): Promise<string[][]> {
  const client = new ImapFlow({ host: '127.0.0.1', port: IMAP_PORT, secure: false, auth: { user: MAILBOX, pass: PASSWORD }, logger: false })
  await client.connect()
  try {
    await client.mailboxOpen('INBOX')
    const uids = (await client.search({ to }, { uid: true })) || []
    if (uids.length === 0) return []
    const listed = await client.fetchAll(uids.join(','), { uid: true, flags: true }, { uid: true })
    return listed.map((m) => [...(m.flags ?? [])])
  } finally {
    await client.logout().catch(() => undefined)
  }
}

describe.skipIf(!running && !inCi)('waitForEmail against a real mailbox', () => {
  beforeAll(async () => {
    process.env.VIRUS_SCANNER = 'mock'
    resetVirusScannerForTests()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    // The app and the server in one: the pages that send email, and the
    // mail route the specs call back to.
    const app = express()
    app.use(express.json())
    app.use(express.urlencoded({ extended: false }))
    app.use('/api/runtime/runs', mailRuntimeRouter)
    let appUrl = ''
    const send = (to: string, subject: string, text: string, html: string) => sendMail(to, subject, text, html)
    app.get('/', (_req, res) => {
      res.type('html').send(`<form method="post"><label>Email <input name="email"></label>
<button formaction="/send-reset">Send reset link</button> <button formaction="/send-welcome">Send welcome</button></form>`)
    })
    app.post('/send-reset', async (req, res) => {
      const token = 'TOKEN-' + Math.random().toString(36).slice(2)
      issuedTokens.add(token)
      const link = `${appUrl}/reset?token=${token}`
      await send(String(req.body.email), 'Reset your password', `Reset it here: ${link}`, `<p><a href="${link}">Reset your password</a></p>`)
      res.type('html').send('<h1>Check your email</h1>')
    })
    app.post('/send-welcome', async (req, res) => {
      await send(String(req.body.email), 'Welcome to Acme', 'WELCOME-SECRET https://app.test/welcome?w=WELCOME-LINK', '<p>WELCOME-SECRET</p>')
      res.type('html').send('<h1>Welcome sent</h1>')
    })
    app.get('/reset', (req, res) => {
      res.type('html').send(issuedTokens.has(String(req.query.token)) ? '<h1>Choose a new password</h1>' : '<h1>Link expired</h1>')
    })
    server = http.createServer(app)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    dir = await mkdtemp(path.join(tmpdir(), 'otto-mail-greenmail-'))
    ensureNodeModulesLink(dir)
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'playwright.config.ts'), CONFIG)
    fs.writeFileSync(path.join(dir, 'tests', 'mail.ts'), MAIL_HELPER_SOURCE)
    fs.writeFileSync(path.join(dir, 'tests', 'reset.spec.ts'), SPEC)

    const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
    output = await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [cli, 'test'], {
        cwd: dir,
        env: { ...process.env, APP_URL: appUrl, OTTOTESTER_BACKEND_URL: appUrl, OTTOTESTER_RUN_ID: RUN_ID, OTTOTESTER_RUN_TOKEN: TOKEN },
      })
      let out = ''
      child.stdout.on('data', (d: Buffer) => { out += d.toString() })
      child.stderr.on('data', (d: Buffer) => { out += d.toString() })
      child.on('close', () => resolve(out))
    })
    const reportPath = path.join(dir, 'results.json')
    if (!fs.existsSync(reportPath)) throw new Error('Playwright wrote no report:\n' + output)
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { suites: ReportSuite[] }
    const walk = (suites: ReportSuite[]) => {
      for (const suite of suites) {
        for (const spec of suite.specs) results.set(spec.title, spec.tests[0].results[0])
        walk(suite.suites ?? [])
      }
    }
    walk(report.suites)
  }, 180_000)

  afterAll(async () => {
    delete process.env.VIRUS_SCANNER
    resetVirusScannerForTests()
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
    if (!dir) return
    await unlink(path.join(dir, 'node_modules')).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it('follows the link in the reset email and passes', () => {
    const r = result('resets the password through the email link')
    expect(r.status, output).toBe('passed')
    const helperSteps = titles(r).filter((t) => t.startsWith('Email to '))
    expect(helperSteps).toEqual([
      expect.stringMatching(new RegExp(`^Email to casey\\+reset${TAG}@acme\\.test arrived: 'Reset your password' from no-reply@app\\.test after \\d+ s$`)),
    ])
    // The helper's own step names the sender and subject, never the link.
    expect(helperSteps.join(' ')).not.toContain('TOKEN-')
  })

  it('marks the email it read as read, and deletes nothing', async () => {
    expect(await flagsFor(RESET_TO)).toEqual([expect.arrayContaining(['\\Seen'])])
    // The welcome email was never returned, so it stays unread.
    expect(await flagsFor(WELCOME_TO)).toEqual([expect.not.arrayContaining(['\\Seen'])])
  })

  it('fails with the address and subject when no email arrives', () => {
    const r = result('fails when no email arrives')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain(`No email to ${NONE_TO} with "Reset" in its subject arrived within 3 seconds.`)
  })

  it("fails on a subject that doesn't match, with nothing from that email", () => {
    const r = result('fails on an email whose subject does not match')
    expect(r.status).toBe('failed')
    expect(r.errors[0]?.message).toContain(`No email to ${WELCOME_TO} with "Reset your password" in its subject arrived within 6 seconds.`)
    const said = JSON.stringify(r.errors) + JSON.stringify(r.steps)
    expect(said).not.toMatch(/WELCOME-SECRET|WELCOME-LINK|Welcome to Acme/)
  })
})
