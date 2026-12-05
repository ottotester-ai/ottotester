/**
 * `findMessage` against a real mail server: many looks at the same
 * mailbox share a few connections.
 *
 * The mail server is GreenMail (`_greenMail.ts`). Between it and the
 * client sits a small relay that counts connections, so each test checks
 * how many the server really saw, not what the client believes it holds.
 * Every look here uses one set of details, so they share one pool; each
 * test starts once the pool has closed everything left from the last.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { findMessage, MAILBOX_CONNECTION_CAP, openMailboxConnections, type ImapSignInDetails } from '../imapClient.js'
import { greenMailUp, inCi, IMAP_PORT, MAILBOX, PASSWORD, sendMail } from './_greenMail.js'

const running = await greenMailUp()

/** A relay to GreenMail's IMAP port that counts connections. */
interface Relay {
  port: number
  open: number
  most: number
  total: number
  /** Cut every connection, as a server that drops idle ones would. */
  cutAll: () => void
  reset: () => void
  close: () => Promise<void>
}

async function relay(): Promise<Relay> {
  const live = new Set<Socket>()
  const counts = { open: 0, most: 0, total: 0 }
  const server: Server = createServer((client) => {
    counts.total += 1
    counts.open += 1
    counts.most = Math.max(counts.most, counts.open)
    const upstream = connect({ host: '127.0.0.1', port: IMAP_PORT })
    live.add(client)
    live.add(upstream)
    let ended = false
    const end = () => {
      if (!ended) {
        ended = true
        counts.open -= 1
      }
      live.delete(client)
      live.delete(upstream)
      client.destroy()
      upstream.destroy()
    }
    client.pipe(upstream)
    upstream.pipe(client)
    for (const s of [client, upstream]) {
      s.on('close', end)
      s.on('error', end)
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return {
    port: (server.address() as AddressInfo).port,
    get open() { return counts.open },
    get most() { return counts.most },
    get total() { return counts.total },
    cutAll: () => { for (const s of [...live]) s.destroy() },
    reset: () => { counts.most = counts.open; counts.total = 0 },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

/** Long enough that a busy machine never closes a connection between two
 * looks in a row, short enough to wait out between tests. */
const IDLE_CLOSE_MS = 2000
const TAG = Date.now().toString(36)
let r: Relay
let details: ImapSignInDetails

const look = (to: string, extra: { since?: Date } = {}) =>
  findMessage(details, { to, since: extra.since ?? new Date(Date.now() - 60_000), maxBytes: 10 * 1024 * 1024 }, { timeoutMs: 20_000, idleCloseMs: IDLE_CLOSE_MS })

async function settled(): Promise<void> {
  for (let i = 0; i < 200 && (openMailboxConnections(details) > 0 || r.open > 0); i += 1) {
    await new Promise((res) => setTimeout(res, 50))
  }
}

describe.skipIf(!running && !inCi)('findMessage shares connections to one mailbox', () => {
  beforeAll(async () => {
    r = await relay()
    details = { host: '127.0.0.1', port: r.port, secure: false, username: MAILBOX, password: PASSWORD }
  })
  afterAll(async () => {
    await settled()
    await r?.close()
  })
  beforeEach(async () => {
    await settled()
    r.reset()
  })

  it(`serves 30 looks at once with at most ${MAILBOX_CONNECTION_CAP} connections`, async () => {
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => look(`casey+many${i}${TAG}@acme.test`)))
    expect(results.every((x) => x.ok)).toBe(true)
    expect(r.most).toBeLessThanOrEqual(MAILBOX_CONNECTION_CAP)
    expect(r.total).toBeLessThanOrEqual(MAILBOX_CONNECTION_CAP)
  })

  it('reuses one connection for looks one after another, and sees mail that arrived in between', async () => {
    const to = `casey+late${TAG}@acme.test`
    expect(await look(to)).toEqual({ ok: true, found: { kind: 'none' } })
    await sendMail(to, 'Arrived later', 'Hello again')
    let found = await look(to)
    for (let i = 0; i < 20 && found.ok && found.found.kind === 'none'; i += 1) {
      await new Promise((res) => setTimeout(res, 100))
      found = await look(to)
    }
    expect(found).toMatchObject({ ok: true, found: { kind: 'message' } })
    expect(r.total).toBe(1)
  })

  it('closes a connection left unused', async () => {
    await look(`casey+idle${TAG}@acme.test`)
    expect(openMailboxConnections(details)).toBe(1)
    await new Promise((res) => setTimeout(res, IDLE_CLOSE_MS + 400))
    expect(openMailboxConnections(details)).toBe(0)
    expect(r.open).toBe(0)
  })

  it('opens a new connection when the server dropped the idle one', async () => {
    await look(`casey+drop${TAG}@acme.test`)
    // Cut, and look again at once, before the client has heard of it.
    r.cutAll()
    expect(await look(`casey+drop${TAG}@acme.test`)).toEqual({ ok: true, found: { kind: 'none' } })
    expect(r.total).toBe(2)
  })

  it('keeps a wrong password out of the shared connections', async () => {
    const wrong = await findMessage({ ...details, password: 'wrong' }, { to: `casey+x${TAG}@acme.test`, since: new Date(), maxBytes: 1024 }, { timeoutMs: 10_000 })
    expect(wrong).toEqual({ ok: false, reason: 'wrong-password' })
    expect(openMailboxConnections({ ...details, password: 'wrong' })).toBe(0)
    expect(await look(`casey+x${TAG}@acme.test`)).toEqual({ ok: true, found: { kind: 'none' } })
  })
})
