/**
 * POST /api/runtime/runs/:runId/mail/find, a test's look in the test
 * mailbox.
 *
 * A real express server with the real `requireRunToken` gate (mocking
 * only the run-token lookup) and `findEmail` replaced, so this file pins
 * the HTTP contract `waitForEmail` reads: the status and error code for
 * each outcome, the body check, and that a test that has gone stops the
 * look.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findRunForSubprocessAuth: vi.fn<(...a: unknown[]) => unknown>(),
  findEmail: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: hoisted.findRunForSubprocessAuth,
}))
vi.mock('@server/application/mailboxes/index.js', () => ({
  findEmail: hoisted.findEmail,
}))

const { mailRuntimeRouter, parseFindBody } = await import('@server/routes/runtime/mail.js')

const TOKEN = 'b'.repeat(64)
const BODY = { to: 'casey+a1f3@acme.test', subject: 'Reset', since: '2026-01-31T09:00:00.000Z', skip: ['7:1'] }

async function withServer<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const app = express()
  app.use(express.json())
  app.use('/api/runtime/runs', mailRuntimeRouter)
  const server = createServer(app)
  await new Promise<void>((r) => server.listen(0, r))
  const port = (server.address() as AddressInfo).port
  try {
    return await fn(port)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

async function find(port: number, body: unknown = BODY, authorization = `Bearer ${TOKEN}`, signal?: AbortSignal) {
  const res = await fetch(`http://localhost:${port}/api/runtime/runs/run-1/mail/find`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.findRunForSubprocessAuth.mockImplementation(async (runId: unknown) =>
    runId === 'run-1' ? { workspaceId: 'ws-1', subprocessToken: TOKEN } : null,
  )
})

describe('POST /:runId/mail/find', () => {
  it("passes the run's workspace and the query to findEmail, and returns the email with attachments as base64", async () => {
    hoisted.findEmail.mockResolvedValue({
      status: 'found',
      email: {
        id: '7:42',
        from: 'no-reply@acme.test',
        subject: 'Reset your password',
        shownSubject: 'Reset your password',
        receivedAt: new Date('2026-01-31T09:00:12Z'),
        text: 'Hi',
        links: ['https://app.acme.test/reset?t=abc'],
        code: null,
        attachments: [{ name: 'a.txt', contentType: 'text/plain', content: Buffer.from('hello') }],
      },
    })
    await withServer(async (port) => {
      const res = await find(port)
      expect(res.status).toBe(200)
      expect(res.body.email).toMatchObject({
        id: '7:42',
        receivedAt: '2026-01-31T09:00:12.000Z',
        links: ['https://app.acme.test/reset?t=abc'],
        attachments: [{ name: 'a.txt', contentType: 'text/plain', content: Buffer.from('hello').toString('base64') }],
      })
    })
    expect(hoisted.findEmail).toHaveBeenCalledWith('ws-1', {
      to: 'casey+a1f3@acme.test',
      subject: 'Reset',
      since: new Date('2026-01-31T09:00:00Z'),
      skip: ['7:1'],
      signal: expect.any(AbortSignal),
    })
  })

  it('answers email: null while nothing has arrived', async () => {
    hoisted.findEmail.mockResolvedValue({ status: 'none' })
    await withServer(async (port) => {
      expect(await find(port)).toEqual({ status: 200, body: { email: null } })
    })
  })

  it.each([
    [{ status: 'no-mailbox', message: 'm1' }, 404, { error: 'no-mailbox', message: 'm1' }],
    [{ status: 'wrong-address', message: 'm2' }, 422, { error: 'wrong-address', message: 'm2' }],
    [{ status: 'attachment-refused', message: 'm3' }, 422, { error: 'attachment-refused', message: 'm3' }],
    [{ status: 'too-large', message: 'm4' }, 413, { error: 'too-large', message: 'm4' }],
    [{ status: 'unreadable', reason: 'unreachable', retry: true, message: 'm5' }, 502, { error: 'mailbox-unavailable', reason: 'unreachable', retry: true, message: 'm5' }],
  ])('answers %o with %i', async (outcome, status, body) => {
    hoisted.findEmail.mockResolvedValue(outcome)
    await withServer(async (port) => {
      expect(await find(port)).toEqual({ status, body })
    })
  })

  it("answers 500 without the error's text", async () => {
    hoisted.findEmail.mockRejectedValue(new Error('secret detail 482913'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await withServer(async (port) => {
      const res = await find(port)
      expect(res.status).toBe(500)
      expect(JSON.stringify(res.body)).not.toContain('482913')
    })
    expect(error.mock.calls.flat().join(' ')).not.toContain('482913')
    error.mockRestore()
  })

  it('refuses a missing or wrong token before looking', async () => {
    await withServer(async (port) => {
      expect((await find(port, BODY, 'Bearer ' + 'c'.repeat(64))).status).toBe(401)
      expect((await find(port, BODY, '')).status).toBe(401)
    })
    expect(hoisted.findEmail).not.toHaveBeenCalled()
  })

  it('refuses a malformed body before looking', async () => {
    await withServer(async (port) => {
      for (const body of [{ ...BODY, to: '' }, { ...BODY, since: 'soon' }, { ...BODY, skip: ['x'] }, { ...BODY, subject: 7 }]) {
        const res = await find(port, body)
        expect(res.status).toBe(400)
        expect(res.body.error).toBe('bad-request')
      }
    })
    expect(hoisted.findEmail).not.toHaveBeenCalled()
  })

  it('stops the look when the test has gone', async () => {
    let signal: AbortSignal | undefined
    hoisted.findEmail.mockImplementation(
      (_ws: unknown, q: unknown) =>
        new Promise((resolve) => {
          signal = (q as { signal: AbortSignal }).signal
          signal.addEventListener('abort', () => resolve({ status: 'none' }))
        }),
    )
    await withServer(async (port) => {
      const gone = new AbortController()
      const asking = find(port, BODY, `Bearer ${TOKEN}`, gone.signal).catch(() => 'aborted')
      await vi.waitFor(() => expect(signal).toBeDefined())
      gone.abort()
      expect(await asking).toBe('aborted')
      await vi.waitFor(() => expect(signal?.aborted).toBe(true))
    })
  })
})

describe('parseFindBody', () => {
  it('drops a blank subject and defaults skip to none', () => {
    expect(parseFindBody({ to: 'a@b.test', subject: '  ', since: '2026-01-31T09:00:00Z' })).toEqual({
      ok: true,
      to: 'a@b.test',
      since: new Date('2026-01-31T09:00:00Z'),
      skip: [],
    })
  })
})
