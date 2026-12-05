/**
 * `checkSignIn` against a small fake IMAP server on this machine.
 *
 * The fake speaks just enough IMAP for a sign-in: a greeting with its
 * capabilities, LOGIN, CAPABILITY and LOGOUT. It records what the client
 * sent and whether the connection was closed, so each test checks the
 * outcome, that the password was or wasn't sent, and that nothing was left
 * open. `failureOf` is also checked on its own for the errors a fake can't
 * easily produce, such as a bad certificate.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { checkSignIn, failureOf, pickMessage, SIGN_IN_FAILURES, type MessageCandidate } from '../imapClient.js'

interface FakeOptions {
  /** Capabilities in the greeting and in CAPABILITY answers. */
  capabilities?: string[]
  /** The only username and password LOGIN accepts. */
  user?: string
  pass?: string
  /** Accept the connection but never send the greeting. */
  silent?: boolean
}

interface Fake {
  port: number
  /** Every command line the client sent, tag removed. */
  commands: string[]
  /** Resolves once every connection the client opened has closed. */
  allClosed: () => Promise<void>
  connections: number
}

let servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))))
  servers = []
})

async function fakeImap(opts: FakeOptions = {}): Promise<Fake> {
  const caps = ['IMAP4rev1', ...(opts.capabilities ?? [])].join(' ')
  const commands: string[] = []
  const open = new Set<Socket>()
  const closedWaiters: Array<() => void> = []
  const fake: Fake = {
    port: 0,
    commands,
    connections: 0,
    allClosed: () =>
      new Promise<void>((resolve) => {
        if (open.size === 0) return resolve()
        closedWaiters.push(resolve)
      }),
  }
  const server = createServer((socket) => {
    fake.connections += 1
    open.add(socket)
    socket.on('close', () => {
      open.delete(socket)
      if (open.size === 0) for (const w of closedWaiters.splice(0)) w()
    })
    socket.on('error', () => {})
    if (opts.silent) return
    socket.write(`* OK [CAPABILITY ${caps}] fake ready\r\n`)
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let nl: number
      while ((nl = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 2)
        const [tag, cmd = '', ...rest] = line.split(' ')
        const command = cmd.toUpperCase()
        commands.push([command, ...rest].join(' '))
        if (command === 'CAPABILITY') {
          socket.write(`* CAPABILITY ${caps}\r\n${tag} OK done\r\n`)
        } else if (command === 'LOGIN') {
          const args = rest.join(' ').match(/"((?:[^"\\]|\\.)*)"/g)?.map((a) => a.slice(1, -1)) ?? []
          if (args[0] === (opts.user ?? 'casey@acme.com') && args[1] === (opts.pass ?? 'right-password')) {
            socket.write(`${tag} OK [CAPABILITY ${caps}] signed in\r\n`)
          } else {
            socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials for casey@acme.com\r\n`)
          }
        } else if (command === 'LOGOUT') {
          socket.write(`* BYE bye\r\n${tag} OK done\r\n`)
          socket.end()
        } else {
          socket.write(`${tag} OK done\r\n`)
        }
      }
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  fake.port = (server.address() as AddressInfo).port
  return fake
}

/** Sign-in details for the fake on this port. */
const details = (port: number, overrides: Partial<{ password: string; secure: boolean }> = {}) => ({
  host: 'mail.acme.test',
  port,
  secure: false,
  username: 'casey@acme.com',
  password: 'right-password',
  ...overrides,
})

/** Point the server name at the fake. */
const toFake = { resolve: async () => ['127.0.0.1'] }

describe('checkSignIn', () => {
  it('signs in and out on the install\'s own network without encryption, and closes the connection', async () => {
    const fake = await fakeImap()
    await expect(checkSignIn(details(fake.port), toFake)).resolves.toEqual({ ok: true })
    expect(fake.commands.some((c) => c.startsWith('LOGIN'))).toBe(true)
    expect(fake.commands).toContain('LOGOUT')
    await fake.allClosed()
  })

  it('reports a refused password as wrong-password, never the server\'s text, and closes the connection', async () => {
    const fake = await fakeImap()
    const result = await checkSignIn(details(fake.port, { password: 'nope' }), toFake)
    expect(result).toEqual({ ok: false, reason: 'wrong-password' })
    expect(JSON.stringify(result)).not.toContain('Invalid credentials')
    await fake.allClosed()
  })

  it('refuses to sign in without encryption to a server off the own network, before sending the password', async () => {
    const fake = await fakeImap()
    const result = await checkSignIn(details(fake.port), { ...toFake, isOwnNetwork: () => false })
    expect(result).toEqual({ ok: false, reason: 'no-secure-connection' })
    expect(fake.commands.some((c) => c.startsWith('LOGIN'))).toBe(false)
    await fake.allClosed()
  })

  it('says a server that only takes a Microsoft or Google sign-in is oauth-only', async () => {
    const fake = await fakeImap({ capabilities: ['LOGINDISABLED', 'AUTH=XOAUTH2'] })
    await expect(checkSignIn(details(fake.port), toFake)).resolves.toEqual({ ok: false, reason: 'oauth-only' })
    expect(fake.commands.some((c) => c.startsWith('LOGIN'))).toBe(false)
    await fake.allClosed()
  })

  it('says a server that takes no password on an unencrypted connection wants a secure one', async () => {
    const fake = await fakeImap({ capabilities: ['LOGINDISABLED'] })
    await expect(checkSignIn(details(fake.port), toFake)).resolves.toEqual({
      ok: false,
      reason: 'no-secure-connection',
    })
    await fake.allClosed()
  })

  it('gives up when the server never answers, and closes the connection', async () => {
    const fake = await fakeImap({ silent: true })
    const started = Date.now()
    await expect(checkSignIn(details(fake.port), { ...toFake, timeoutMs: 300 })).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    })
    expect(Date.now() - started).toBeLessThan(3000)
    await fake.allClosed()
  })

  it('reports a port nothing listens on as unreachable', async () => {
    const fake = await fakeImap()
    const port = fake.port
    await new Promise<void>((r) => servers.pop()!.close(() => r()))
    await expect(checkSignIn(details(port), toFake)).resolves.toEqual({ ok: false, reason: 'unreachable' })
  })

  it('reports a secure connection the server can\'t make as unreachable, and closes the connection', async () => {
    const fake = await fakeImap()
    await expect(checkSignIn(details(fake.port, { secure: true }), { ...toFake, timeoutMs: 3000 })).resolves.toEqual({
      ok: false,
      reason: 'unreachable',
    })
    await fake.allClosed()
  })

  it('tries IPv4 first and moves on when an address can\'t be reached', async () => {
    const fake = await fakeImap() // listens on 127.0.0.1 only
    await expect(checkSignIn(details(fake.port), { resolve: async () => ['::1', '127.0.0.1'] })).resolves.toEqual({ ok: true })
    const closedPort = await fakeImap()
    const unusedPort = closedPort.port
    await new Promise<void>((r) => servers.pop()!.close(() => r()))
    // Every address unreachable: tried in turn, then reported once.
    await expect(checkSignIn(details(unusedPort), { resolve: async () => ['127.0.0.1', '127.0.0.1'] })).resolves.toEqual({
      ok: false,
      reason: 'unreachable',
    })
    await fake.allClosed()
  })

  it('doesn\'t try another address after the server refuses the password', async () => {
    const fake = await fakeImap()
    await expect(
      checkSignIn(details(fake.port, { password: 'nope' }), { resolve: async () => ['127.0.0.1', '127.0.0.1'] }),
    ).resolves.toEqual({ ok: false, reason: 'wrong-password' })
    expect(fake.connections).toBe(1)
    await fake.allClosed()
  })

  it('reports a name that does not resolve as unreachable', async () => {
    await expect(
      checkSignIn(details(1), {
        resolve: async () => {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
        },
      }),
    ).resolves.toEqual({ ok: false, reason: 'unreachable' })
  })

  it.each([
    [['169.254.169.254']],
    [['127.0.0.1', '169.254.169.254']],
    [['::ffff:169.254.169.254']],
  ])('never connects when the name points to a cloud metadata address (%j)', async (addresses) => {
    const fake = await fakeImap()
    await expect(checkSignIn(details(fake.port), { resolve: async () => addresses })).resolves.toEqual({
      ok: false,
      reason: 'address-refused',
    })
    expect(fake.connections).toBe(0)
  })
})

describe('failureOf', () => {
  const none = new Set<string>()

  it.each([
    ['DEPTH_ZERO_SELF_SIGNED_CERT'],
    ['CERT_HAS_EXPIRED'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
    ['ERR_TLS_CERT_ALTNAME_INVALID'],
  ])('reads %s as a certificate that could not be checked', (code) => {
    expect(failureOf(Object.assign(new Error('x'), { code }), none)).toBe('certificate')
  })

  it('reads a required STARTTLS the server refused as no-secure-connection', () => {
    expect(failureOf(Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true }), none)).toBe(
      'no-secure-connection',
    )
    expect(failureOf(Object.assign(new Error('x'), { tlsFailed: true, code: 'STARTTLS_INJECTION' }), none)).toBe(
      'no-secure-connection',
    )
  })

  it('reads a STARTTLS upgrade that failed on the certificate as certificate, not as no secure connection', () => {
    const err = Object.assign(new Error('self-signed certificate'), { tlsFailed: true, code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
    expect(failureOf(err, none)).toBe('certificate')
  })

  it('reads a STARTTLS upgrade cut off by the network as unreachable', () => {
    expect(failureOf(Object.assign(new Error('x'), { tlsFailed: true, code: 'ECONNRESET' }), none)).toBe('unreachable')
  })

  it.each(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEDOUT'])('reads %s as a timeout', (code) => {
    expect(failureOf(Object.assign(new Error('x'), { code }), none)).toBe('timeout')
  })

  it('reads only the code and flags, never the message', () => {
    expect(failureOf(new Error('AUTHENTICATIONFAILED wrong password'), none)).toBe('failed')
    expect(failureOf(Object.assign(new Error('anything'), { authenticationFailed: true }), none)).toBe('wrong-password')
  })

  it('reads a refused password as wrong-password when the server takes passwords', () => {
    const caps = new Set(['IMAP4REV1', 'LOGINDISABLED', 'AUTH=PLAIN'])
    expect(failureOf(Object.assign(new Error('x'), { authenticationFailed: true }), caps)).toBe('wrong-password')
  })

  it('always answers with one of the fixed codes', () => {
    for (const err of [null, undefined, 'text', 42, {}, new Error('x')]) {
      expect(SIGN_IN_FAILURES).toContain(failureOf(err, none))
    }
  })
})

describe('pickMessage', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 0, 31, 9, 0, s))
  const mail = (uid: number, over: Partial<MessageCandidate> = {}): MessageCandidate => ({
    id: `7:${uid}`,
    uid,
    receivedAt: at(uid),
    subject: 'Reset your password',
    recipients: ['casey+a1f3@acme.test'],
    size: 1000,
    ...over,
  })
  const query = { to: 'Casey+A1F3@acme.test', since: at(0) }

  it('takes the email received first, then the lower message number', () => {
    const list = [mail(5), mail(3, { receivedAt: at(9) }), mail(4, { receivedAt: at(9) })]
    expect(pickMessage(list, query)?.uid).toBe(5)
    expect(pickMessage(list, { ...query, skip: ['7:5'] })?.uid).toBe(3)
  })

  it('counts only the exact address, tag included, in any letter case', () => {
    const list = [mail(1, { recipients: ['casey@acme.test'] }), mail(2, { recipients: ['casey+zzzz@acme.test'] }), mail(3, { recipients: ['other@acme.test', 'casey+a1f3@acme.test'] })]
    expect(pickMessage(list, query)?.uid).toBe(3)
  })

  it('leaves out emails received before since', () => {
    expect(pickMessage([mail(1, { receivedAt: new Date(at(0).getTime() - 1000) })], query)).toBeNull()
    expect(pickMessage([mail(1, { receivedAt: at(0) })], query)?.uid).toBe(1)
  })

  it('matches the subject text in any letter case', () => {
    const list = [mail(1, { subject: 'Welcome to Acme' }), mail(2, { subject: 'Your RESET link' })]
    expect(pickMessage(list, { ...query, subject: 'reset' })?.uid).toBe(2)
    expect(pickMessage(list, { ...query, subject: 'invoice' })).toBeNull()
  })

  it('never returns an email already given', () => {
    expect(pickMessage([mail(1), mail(2)], { ...query, skip: ['7:1', '7:2'] })).toBeNull()
  })
})
