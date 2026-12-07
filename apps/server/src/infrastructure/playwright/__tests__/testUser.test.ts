/**
 * The fence around a team's test code (`testUser.ts`): the pure parts
 * here, and the run folder and file helpers against a real folder. The
 * firewall and the user switch need the server's container, and are proven
 * there by `testUser.fence.container.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {
  asTestUser,
  fenceRules,
  privateNetworkBlocked,
  serverListeningPorts,
  testNetworkAllow,
  type FencePlan,
  closeStorageFolders,
  mongoEndpoints,
  prepareRunFolder,
  prepareTestLaunch,
  reserveRunUser,
  RUN_USER_FIRST_ID,
  SIGN_IN_STATE_LINK,
  testIsolationEnabled,
  testRuntimePort,
  TestIsolationUnavailable,
  type TestUser,
  testConnectionsPerSecond,
  TestSettingInvalid,
  CONNECTIONS_PER_SECOND_MAX,
  runLimitRules,
  refusalsInListing,
  checkTestIsolationAtStartup,
} from '../testUser.js'
import { readFdBounded, readFileUnder, removeUnder, writeFileInFolder } from '../../pathSafety.js'
import { runOutputDir } from '../runFolderNames.js'

describe('testIsolationEnabled', () => {
  it('is on unless the setting is exactly false', () => {
    expect(testIsolationEnabled({})).toBe(true)
    expect(testIsolationEnabled({ TEST_ISOLATION_ENABLED: 'true' })).toBe(true)
    expect(testIsolationEnabled({ TEST_ISOLATION_ENABLED: '' })).toBe(true)
    expect(testIsolationEnabled({ TEST_ISOLATION_ENABLED: 'no' })).toBe(true)
    expect(testIsolationEnabled({ TEST_ISOLATION_ENABLED: 'flase' })).toBe(true)
    expect(testIsolationEnabled({ TEST_ISOLATION_ENABLED: 'false' })).toBe(false)
    expect(testIsolationEnabled({ TEST_ISOLATION_ENABLED: ' FALSE ' })).toBe(false)
  })
})

describe('reserveRunUser', () => {
  it('gives no id, and has nothing to stop, with the fence off', async () => {
    const lease = await reserveRunUser({ TEST_ISOLATION_ENABLED: 'false' })
    expect(lease.user).toBeNull()
    await expect(lease.release()).resolves.toBeUndefined()
  })

  it('refuses, and says why, when the fence is on but this machine can\'t keep test code apart', async () => {
    if (process.getuid?.() === 0) return
    await expect(reserveRunUser({ TEST_ISOLATION_ENABLED: 'true' })).rejects.toBeInstanceOf(TestIsolationUnavailable)
  })
})

describe('closeStorageFolders', () => {
  let root: string
  beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-user-state-'))) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('closes each saved state folder to everyone but its owner, and makes one that is missing, closed', () => {
    const repos = path.join(root, 'repos')
    fs.mkdirSync(repos, { mode: 0o755 })
    fs.chmodSync(repos, 0o755)
    const missing = path.join(root, 'custom', 'artifacts')
    closeStorageFolders([repos, missing], '/nowhere', '/elsewhere/live')
    expect(fs.statSync(repos).mode & 0o777).toBe(0o700)
    expect(fs.statSync(missing).mode & 0o777).toBe(0o700)
  })

  it('leaves alone a folder that holds the server\'s own program, and closes the ones inside it', () => {
    const inner = path.join(root, 'artifacts')
    fs.mkdirSync(inner, { mode: 0o755 })
    fs.chmodSync(root, 0o755)
    fs.chmodSync(inner, 0o755)
    closeStorageFolders([root, inner], root, '/elsewhere/live')
    expect(fs.statSync(root).mode & 0o777).toBe(0o755)
    expect(fs.statSync(inner).mode & 0o777).toBe(0o700)
  })

  it('refuses a folder for live runs inside the saved state, or holding it', () => {
    expect(() => closeStorageFolders([root], '/nowhere', path.join(root, 'live'))).toThrow(/must be outside it/)
    expect(() => closeStorageFolders([path.join(root, 'state')], '/nowhere', root)).toThrow(/must be outside it/)
    expect(() => closeStorageFolders([path.join(root, 'state')], '/nowhere', path.join(root, 'live'))).not.toThrow()
  })

  it('refuses a state folder that is a link', () => {
    const target = path.join(root, 'real')
    fs.mkdirSync(target)
    fs.symlinkSync(target, path.join(root, 'linked'))
    expect(() => closeStorageFolders([path.join(root, 'linked')], '/nowhere', '/elsewhere/live')).toThrow(/isn't a plain folder/)
  })
})

describe('asTestUser', () => {
  it('starts the command as the test user, with no groups and no way back to more rights', () => {
    const { command, args } = asTestUser({ uid: 10001, gid: 10002, home: '/h' }, 'npx', ['playwright', 'test'])
    expect(command).toBe('setpriv')
    expect(args).toEqual(expect.arrayContaining(['--reuid=10001', '--regid=10002', '--clear-groups', '--no-new-privs', '--bounding-set=-all']))
    // The command comes last, after `--`, so none of its words is read as
    // an option of setpriv.
    expect(args.slice(args.indexOf('--') + 1)).toEqual(['npx', 'playwright', 'test'])
  })
})

describe('mongoEndpoints', () => {
  it('reads the host and port, with or without a user and password', () => {
    expect(mongoEndpoints('mongodb://mongo:27017/ottotester')).toEqual([{ host: 'mongo', port: 27017, srv: false }])
    expect(mongoEndpoints('mongodb://ottotester:pw@mongo:27017/ottotester?authSource=admin')).toEqual([{ host: 'mongo', port: 27017, srv: false }])
    expect(mongoEndpoints('mongodb://db.example.com/x')).toEqual([{ host: 'db.example.com', port: 27017, srv: false }])
  })

  it('reads every host of a replica set, and bracketed IPv6 hosts', () => {
    expect(mongoEndpoints('mongodb://u:p@a:1,b:2,[::1]:3/db')).toEqual([
      { host: 'a', port: 1, srv: false },
      { host: 'b', port: 2, srv: false },
      { host: '::1', port: 3, srv: false },
    ])
  })

  it('marks an SRV address, whose hosts come from a DNS lookup', () => {
    expect(mongoEndpoints('mongodb+srv://u:p@cluster0.example.net/db')).toEqual([{ host: 'cluster0.example.net', port: 27017, srv: true }])
  })

  it('names nothing for an empty or unreadable address', () => {
    expect(mongoEndpoints(undefined)).toEqual([])
    expect(mongoEndpoints('')).toEqual([])
    expect(mongoEndpoints('postgres://x')).toEqual([])
  })
})

describe('fenceRules', () => {
  const empty: FencePlan = { metadata: [], databases: [], serverPorts: [], dns: [], allow: [], hostGateway: [], subnets: [], blockPrivate: false }

  it('replaces the whole chain in one step, in the order that makes the refusals win', () => {
    const rules = fenceRules(4, {
      ...empty,
      metadata: ['169.254.169.254'],
      databases: [{ address: '172.18.0.2', port: 27017 }],
      serverPorts: [3001, 9229],
      dns: ['127.0.0.11'],
      allow: [{ address: '172.18.0.9' }, { address: '172.17.0.1', port: 3000 }],
      hostGateway: ['172.17.0.1'],
      subnets: ['172.18.0.3/16'],
    })
    expect(rules.split('\n')).toEqual([
      '*filter',
      ':OTTOTESTER_TESTS - [0:0]',
      '-A OTTOTESTER_TESTS -d 169.254.169.254/32 -j REJECT',
      '-A OTTOTESTER_TESTS -d 169.254.0.0/16 -j REJECT',
      '-A OTTOTESTER_TESTS -d 172.18.0.2/32 -p tcp --dport 27017 -j REJECT --reject-with tcp-reset',
      '-A OTTOTESTER_TESTS -d 127.0.0.0/8 -p tcp --dport 3001 -j REJECT --reject-with tcp-reset',
      '-A OTTOTESTER_TESTS -d 127.0.0.0/8 -p tcp --dport 9229 -j REJECT --reject-with tcp-reset',
      '-A OTTOTESTER_TESTS -d 127.0.0.11/32 -p udp --dport 53 -j RETURN',
      '-A OTTOTESTER_TESTS -d 127.0.0.11/32 -p tcp --dport 53 -j RETURN',
      '-A OTTOTESTER_TESTS -d 172.18.0.9/32 -j RETURN',
      '-A OTTOTESTER_TESTS -d 172.17.0.1/32 -p tcp --dport 3000 -j RETURN',
      '-A OTTOTESTER_TESTS -d 172.17.0.1/32 -j REJECT',
      '-A OTTOTESTER_TESTS -d 172.18.0.3/16 -j REJECT',
      'COMMIT',
      '',
    ])
  })

  it('writes one rule for two databases on one server', () => {
    const rules = fenceRules(4, { ...empty, databases: [{ address: '10.0.0.5', port: 27017 }, { address: '10.0.0.5', port: 27017 }] })
    expect(rules.match(/--dport 27017/g)).toHaveLength(1)
  })

  it('closes every private range only when switched on', () => {
    expect(fenceRules(4, empty)).not.toContain('10.0.0.0/8')
    const closed = fenceRules(4, { ...empty, blockPrivate: true })
    for (const r of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']) expect(closed).toContain(`-d ${r} -j REJECT`)
  })

  describe('with a connection limit', () => {
    const plan: FencePlan = {
      ...empty,
      metadata: ['169.254.169.254'],
      dns: ['127.0.0.11'],
      allow: [{ address: '172.18.0.9' }, { address: '172.17.0.1', port: 3000 }],
      hostGateway: ['172.17.0.1'],
      subnets: ['172.18.0.3/16'],
    }

    it('writes the same rules as today when no limit is set', () => {
      expect(fenceRules(4, { ...plan, limit: undefined })).toBe(fenceRules(4, plan))
      expect(fenceRules(4, plan)).not.toContain('OTTOTESTER_LIMIT')
    })

    it('counts each new connection to an allowed host, and anything else allowed, after the lookups and callbacks', () => {
      const rules = fenceRules(4, { ...plan, limit: { runIds: [10001, 10002], callbackPort: 3011 } })
      expect(rules.split('\n')).toEqual([
        '*filter',
        ':OTTOTESTER_TESTS - [0:0]',
        ':OTTOTESTER_LIMIT - [0:0]',
        '-A OTTOTESTER_TESTS -d 169.254.169.254/32 -j REJECT',
        '-A OTTOTESTER_TESTS -d 169.254.0.0/16 -j REJECT',
        '-A OTTOTESTER_TESTS -d 127.0.0.11/32 -p udp --dport 53 -j RETURN',
        '-A OTTOTESTER_TESTS -d 127.0.0.11/32 -p tcp --dport 53 -j RETURN',
        '-A OTTOTESTER_TESTS -d 127.0.0.0/8 -p tcp --dport 3011 -j RETURN',
        '-A OTTOTESTER_TESTS -d 172.18.0.9/32 -p tcp --syn -j OTTOTESTER_LIMIT',
        '-A OTTOTESTER_TESTS -d 172.18.0.9/32 -j RETURN',
        '-A OTTOTESTER_TESTS -d 172.17.0.1/32 -p tcp --dport 3000 --syn -j OTTOTESTER_LIMIT',
        '-A OTTOTESTER_TESTS -d 172.17.0.1/32 -p tcp --dport 3000 -j RETURN',
        '-A OTTOTESTER_TESTS -d 172.17.0.1/32 -j REJECT',
        '-A OTTOTESTER_TESTS -d 172.18.0.3/16 -j REJECT',
        '-A OTTOTESTER_TESTS -p tcp --syn -j OTTOTESTER_LIMIT',
        '-A OTTOTESTER_LIMIT -m owner --uid-owner 10001 -j OTTOTESTER_RUN_10001',
        '-A OTTOTESTER_LIMIT -m owner --uid-owner 10002 -j OTTOTESTER_RUN_10002',
        'COMMIT',
        '',
      ])
    })

    it("gives each run its own budget and count, in a chain the fence's rebuild never names", () => {
      expect(runLimitRules(10001, 20).split('\n')).toEqual([
        '*filter',
        ':OTTOTESTER_RUN_10001 - [0:0]',
        '-A OTTOTESTER_RUN_10001 -m hashlimit --hashlimit-upto 20/sec --hashlimit-burst 20 --hashlimit-name ottorun10001 -j RETURN',
        '-A OTTOTESTER_RUN_10001 -p tcp -j REJECT --reject-with tcp-reset',
        'COMMIT',
        '',
      ])
      expect(fenceRules(4, { ...plan, limit: { runIds: [10001], callbackPort: 3011 } })).not.toContain(':OTTOTESTER_RUN_10001')
    })

    it("reads a run's refusal count from its chain's listing", () => {
      const listing = [
        'Chain OTTOTESTER_RUN_10001 (1 references)',
        '    pkts      bytes target     prot opt in     out     source               destination',
        '      20     1200 RETURN     0    --  *      *       0.0.0.0/0            0.0.0.0/0            limit: up to 20/sec burst 20 mode  htable-expire 10000',
        '       7      420 REJECT     0    --  *      *       0.0.0.0/0            0.0.0.0/0            reject-with tcp-reset',
      ].join('\n')
      expect(refusalsInListing(listing)).toBe(7)
      expect(refusalsInListing('Chain OTTOTESTER_RUN_10001 (1 references)')).toBe(0)
    })
  })

  it('refuses all of IPv6 with one rule, whatever the plan names', () => {
    const rules = fenceRules(6, { ...empty, metadata: ['fd00:ec2::254'], allow: [{ address: 'fd00::9' }], dns: ['fd00::53'] })
    expect(rules.split('\n')).toEqual(['*filter', ':OTTOTESTER_TESTS - [0:0]', '-A OTTOTESTER_TESTS -j REJECT', 'COMMIT', ''])
  })
})

describe('the network settings', () => {
  it('reads the allowed hosts as a list', () => {
    expect(testNetworkAllow({ TEST_NETWORK_ALLOW: ' demo, 10.0.0.7 ,,host.docker.internal:3000' })).toEqual([
      { host: 'demo' }, { host: '10.0.0.7' }, { host: 'host.docker.internal', port: 3000 },
    ])
    expect(testNetworkAllow({})).toEqual([])
  })

  it('closes private ranges only when the switch is exactly true', () => {
    expect(privateNetworkBlocked({ TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'true' })).toBe(true)
    expect(privateNetworkBlocked({ TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'yes' })).toBe(false)
    expect(privateNetworkBlocked({})).toBe(false)
  })

  it('finds the ports this process listens on', async () => {
    if (process.platform !== 'linux') return
    const server = net.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => server.once('listening', r))
    try {
      expect(serverListeningPorts()).toContain((server.address() as net.AddressInfo).port)
    } finally {
      server.close()
    }
  })
})

describe('testConnectionsPerSecond', () => {
  it('means no limit when unset or blank', () => {
    expect(testConnectionsPerSecond({})).toBeUndefined()
    expect(testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: '  ' })).toBeUndefined()
  })

  it('reads a whole number from 1 to the ceiling', () => {
    expect(testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: ' 20 ' })).toBe(20)
    expect(testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: '1' })).toBe(1)
    expect(testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: String(CONNECTIONS_PER_SECOND_MAX) })).toBe(CONNECTIONS_PER_SECOND_MAX)
  })

  it.each(['ten', '0', '-5', '2.5', '1e3', String(CONNECTIONS_PER_SECOND_MAX + 1), '20/sec'])('refuses %s with a plain reason, never turning the limit off', (value) => {
    expect(() => testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: value })).toThrow(TestSettingInvalid)
    expect(() => testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: value })).toThrow(/TEST_CONNECTIONS_PER_SECOND\) isn't a whole number from 1 to 10000\. It must be one, or blank for no limit/)
    // The message never holds the value: it reaches the run's page.
    const secret = `${value}-sk-live-abc123`
    expect(() => testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: secret })).toThrow(TestSettingInvalid)
    try { testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: secret }) } catch (err) { expect((err as Error).message).not.toContain('sk-live') }
  })

  it('says at startup that no tests will run, with the fence on or off', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await checkTestIsolationAtStartup({ TEST_CONNECTIONS_PER_SECOND: '20', TEST_ISOLATION_ENABLED: 'false' })
      await checkTestIsolationAtStartup({ TEST_CONNECTIONS_PER_SECOND: 'lots', TEST_ISOLATION_ENABLED: 'false' })
      expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringMatching(/No tests or setup steps will run\..*TEST_ISOLATION_ENABLED is false/),
        expect.stringMatching(/No tests or setup steps will run\..*TEST_CONNECTIONS_PER_SECOND\) isn't a whole number/),
      ])
    } finally {
      errors.mockRestore()
      warns.mockRestore()
    }
  })

  it('refuses a limit with the fence turned off', () => {
    expect(() => testConnectionsPerSecond({ TEST_CONNECTIONS_PER_SECOND: '20', TEST_ISOLATION_ENABLED: 'false' })).toThrow(/TEST_ISOLATION_ENABLED is false/)
  })
})

describe('prepareTestLaunch', () => {
  it('starts nothing when the connection limit is set wrong, the fence turned off included', async () => {
    const lease = { user: null, release: async () => undefined, connectionsRefused: async () => 0 }
    await expect(prepareTestLaunch(os.tmpdir(), lease, { TEST_CONNECTIONS_PER_SECOND: 'lots' })).rejects.toBeInstanceOf(TestSettingInvalid)
    await expect(prepareTestLaunch(os.tmpdir(), lease, { TEST_CONNECTIONS_PER_SECOND: '20', TEST_ISOLATION_ENABLED: 'false' })).rejects.toBeInstanceOf(TestSettingInvalid)
  })

  it('starts nothing, and says why, when the fence is on but this machine can\'t put it up', async () => {
    // These tests don't run as the administrator user in a container with
    // the test user, so the fence can't go up here.
    if (process.getuid?.() === 0) return
    const lease = { user: { uid: RUN_USER_FIRST_ID, gid: RUN_USER_FIRST_ID, home: '/nowhere' }, release: async () => undefined, connectionsRefused: async () => 0 }
    await expect(prepareTestLaunch(os.tmpdir(), lease, { TEST_ISOLATION_ENABLED: 'true' })).rejects.toBeInstanceOf(TestIsolationUnavailable)
  })

  it('starts the command as it is when the fence is turned off', async () => {
    const launch = await prepareTestLaunch(os.tmpdir(), { user: null, release: async () => undefined, connectionsRefused: async () => 0 }, { TEST_ISOLATION_ENABLED: 'false' })
    expect(launch.wrap('npx', ['playwright'])).toEqual({ command: 'npx', args: ['playwright'] })
    expect(launch.env).toEqual({ OTTOTESTER_RUN_DIR: fs.realpathSync(os.tmpdir()) })
  })
})

describe('DEPLOYMENT_TYPE and the two test settings', () => {
  const lease = { user: null, release: async () => undefined, connectionsRefused: async () => 0 }

  // The issue's table, through the real readers. Each row: the type, the
  // private network switch, the connection limit, and what results.
  it.each([
    ['not set', {}, false, undefined],
    ['empty', { DEPLOYMENT_TYPE: '' }, false, undefined],
    ['spaces', { DEPLOYMENT_TYPE: '   ' }, false, undefined],
    ['hosted, both blank', { DEPLOYMENT_TYPE: 'hosted' }, true, 10],
    ['hosted, limit 50', { DEPLOYMENT_TYPE: 'hosted', TEST_CONNECTIONS_PER_SECOND: '50' }, true, 50],
    ['hosted, block false', { DEPLOYMENT_TYPE: 'hosted', TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'false' }, false, 10],
    ['self-hosted, block yes', { DEPLOYMENT_TYPE: 'self-hosted', TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'yes' }, false, undefined],
  ] as const)('%s', (_row, env, blocked, perSecond) => {
    expect(privateNetworkBlocked(env)).toBe(blocked)
    expect(testConnectionsPerSecond(env)).toBe(perSecond)
  })

  it('refuses test launches on a hosted server whose private network switch is neither true nor false, naming the setting', async () => {
    const env = { DEPLOYMENT_TYPE: 'hosted', TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'yes' }
    expect(() => privateNetworkBlocked(env)).toThrow(TestSettingInvalid)
    expect(() => privateNetworkBlocked(env)).toThrow(/TEST_PRIVATE_NETWORK_BLOCK_ENABLED\) is neither true nor false\. On a hosted server \(DEPLOYMENT_TYPE=hosted\) it must be true or false/)
    // The message never holds the value, even one pasted in by mistake.
    const pasted = { DEPLOYMENT_TYPE: 'hosted', TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'sk-live-abc123' }
    try { privateNetworkBlocked(pasted) } catch (err) { expect((err as Error).message).not.toContain('sk-live') }
    expect(() => privateNetworkBlocked(pasted)).toThrow(TestSettingInvalid)
    await expect(prepareTestLaunch(os.tmpdir(), lease, env)).rejects.toBeInstanceOf(TestSettingInvalid)
    await expect(prepareTestLaunch(os.tmpdir(), lease, { ...env, TEST_ISOLATION_ENABLED: 'false' })).rejects.toBeInstanceOf(TestSettingInvalid)
  })

  it('on a hosted server with the fence off, keeps the server up but refuses test launches with a plain reason', async () => {
    const env = { DEPLOYMENT_TYPE: 'hosted', TEST_ISOLATION_ENABLED: 'false' }
    await expect(prepareTestLaunch(os.tmpdir(), lease, env)).rejects.toThrow(/10 a second by default on a hosted server \(DEPLOYMENT_TYPE=hosted\), but TEST_ISOLATION_ENABLED is false/)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      // Startup only logs: it never throws, so the server stays up.
      await expect(checkTestIsolationAtStartup(env)).resolves.toBeUndefined()
      expect(String(errors.mock.calls[0]?.[0])).toMatch(/No tests or setup steps will run\..*DEPLOYMENT_TYPE=hosted/)
    } finally {
      errors.mockRestore()
    }
  })

  it('leaves a self-hosted server with the fence off as before', async () => {
    const launch = await prepareTestLaunch(os.tmpdir(), lease, { DEPLOYMENT_TYPE: 'self-hosted', TEST_ISOLATION_ENABLED: 'false' })
    expect(launch.wrap('npx', ['playwright'])).toEqual({ command: 'npx', args: ['playwright'] })
  })
})

describe('prepareRunFolder', () => {
  let runDir: string
  let outside: string
  // The user running the tests stands in for the test user: the hand-over
  // then changes no owner, and the test checks what it makes and refuses.
  const me = (): TestUser => ({ uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, home: os.homedir() })

  beforeEach(() => {
    runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-user-run-')))
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-user-outside-')))
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'server only')
  })
  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })

  it('makes the output folder and the sign-in state link, and shares the run folder with the run\'s own group only, to read', () => {
    fs.chmodSync(runDir, 0o700)
    prepareRunFolder(runDir, me())
    expect(fs.lstatSync(runOutputDir(runDir)).isDirectory()).toBe(true)
    expect(fs.lstatSync(path.join(runOutputDir(runDir), '.auth')).isDirectory()).toBe(true)
    expect(fs.readlinkSync(path.join(runDir, SIGN_IN_STATE_LINK))).toBe(path.join('out', '.auth'))
    expect(fs.statSync(runDir).mode & 0o7777).toBe(0o750)
    expect(fs.statSync(runDir).gid).toBe(me().gid)
    expect(fs.statSync(runOutputDir(runDir)).mode & 0o777).toBe(0o700)
  })

  it('lays out the same folders with the fence off, so outputs are found in one place', () => {
    prepareRunFolder(runDir, null)
    expect(fs.lstatSync(runOutputDir(runDir)).isDirectory()).toBe(true)
    expect(fs.lstatSync(path.join(runDir, SIGN_IN_STATE_LINK)).isSymbolicLink()).toBe(true)
  })

  it('replaces an output folder that is a link with a real folder, and leaves what it pointed at alone', () => {
    fs.symlinkSync(outside, runOutputDir(runDir))
    prepareRunFolder(runDir, me())
    expect(fs.lstatSync(runOutputDir(runDir)).isDirectory()).toBe(true)
    expect(fs.readdirSync(outside)).toEqual(['secret.txt'])
  })

  it('points a sign-in state link that was changed back where it belongs', () => {
    fs.symlinkSync(outside, path.join(runDir, SIGN_IN_STATE_LINK))
    prepareRunFolder(runDir, me())
    expect(fs.readlinkSync(path.join(runDir, SIGN_IN_STATE_LINK))).toBe(path.join('out', '.auth'))
  })

  it('keeps what is already in the output folder', () => {
    fs.mkdirSync(path.join(runOutputDir(runDir), '.auth'), { recursive: true })
    fs.writeFileSync(path.join(runOutputDir(runDir), '.auth', 'admin.json'), '{}')
    prepareRunFolder(runDir, me())
    expect(fs.readFileSync(path.join(runDir, '.auth', 'admin.json'), 'utf8')).toBe('{}')
  })
})

describe('the run folder and what the server writes and reads there', () => {
  let runDir: string
  let outside: string
  const me = (): TestUser => ({ uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, home: os.homedir() })

  beforeEach(() => {
    runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-user-run-')))
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-user-outside-')))
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'server only')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(runDir, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })

  it('writes a top-level file in place of a link left at its name, and leaves what the link pointed at alone', () => {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(runDir, 'playwright.config.ts'))
    writeFileInFolder(runDir, 'playwright.config.ts', 'config')
    expect(fs.lstatSync(path.join(runDir, 'playwright.config.ts')).isFile()).toBe(true)
    expect(fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf8')).toBe('config')
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('server only')
  })

  it('fails, rather than writing through it, when a link is put back between the remove and the write', () => {
    const name = path.join(runDir, 'cleanup.config.ts')
    const realRm = fs.rmSync
    // Test code wins the race: the moment the server removes the name, a
    // link to a server file is back.
    vi.spyOn(fs, 'rmSync').mockImplementation((p, o) => {
      realRm(p, o)
      if (p === name) fs.symlinkSync(path.join(outside, 'secret.txt'), name)
    })
    expect(() => writeFileInFolder(runDir, 'cleanup.config.ts', 'overwritten')).toThrow(/EEXIST/)
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('server only')
  })

  it('adds to the server\'s own file, but never to one test code left there', () => {
    writeFileInFolder(runDir, 'log.txt', 'one\n', { append: true })
    writeFileInFolder(runDir, 'log.txt', 'two\n', { append: true })
    expect(fs.readFileSync(path.join(runDir, 'log.txt'), 'utf8')).toBe('one\ntwo\n')
    fs.rmSync(path.join(runDir, 'log.txt'))
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(runDir, 'log.txt'))
    writeFileInFolder(runDir, 'log.txt', 'three\n', { append: true })
    expect(fs.readFileSync(path.join(runDir, 'log.txt'), 'utf8')).toBe('three\n')
  })

  it('takes only a plain file name or a relative path inside the folder', () => {
    for (const name of ['..', 'tests/../x.ts', '/etc/x.ts', 'tests//x.ts', './x.ts', ''])
      expect(() => writeFileInFolder(runDir, name, 'x')).toThrow(/plain file name or a relative path/)
  })

  it('reads what test code wrote from inside its folder, and refuses anything reached through a link, a hard link, outside it or too big', () => {
    const out = runOutputDir(runDir)
    fs.mkdirSync(path.join(out, 'test-results', 'a'), { recursive: true })
    fs.writeFileSync(path.join(out, 'test-results', 'a', 'results.json'), '{}')
    expect(readFileUnder(out, path.join(out, 'test-results', 'a', 'results.json'), 100, 'utf8')).toBe('{}')
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(out, 'link.json'))
    fs.linkSync(path.join(outside, 'secret.txt'), path.join(out, 'hard.json'))
    fs.symlinkSync(outside, path.join(out, 'via'))
    const refused = (target: string, max = 100): string | undefined => {
      try { readFileUnder(out, target, max, 'utf8') } catch (err) { return (err as NodeJS.ErrnoException).code }
      return 'READ'
    }
    expect(refused(path.join(out, 'link.json'))).toBe('ENOENT')
    expect(refused(path.join(out, 'hard.json'))).toBe('ENOENT')
    expect(refused(path.join(out, 'via', 'secret.txt'))).toBe('ENOENT')
    expect(refused(path.join(outside, 'secret.txt'))).toBe('ENOENT')
    expect(refused(path.join(runDir, '.auth', 'x.json'))).toBe('ENOENT')
    expect(refused(path.join(out, 'test-results', 'a', 'results.json'), 1)).toBe('ENOENT')
  })

  it('removes inside the output folder without following a link on the way', () => {
    const out = runOutputDir(runDir)
    fs.mkdirSync(out, { recursive: true })
    fs.symlinkSync(outside, path.join(out, 'rows'))
    removeUnder(out, path.join(out, 'rows', 'secret.txt'))
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('server only')
    removeUnder(out, path.join(out, 'rows'))
    expect(fs.existsSync(path.join(out, 'rows'))).toBe(false)
    expect(fs.existsSync(path.join(outside, 'secret.txt'))).toBe(true)
  })

})

describe('testRuntimePort', () => {
  it('is 3011 unless set to a valid port, so the listener, the address and the fence agree', () => {
    expect(testRuntimePort({})).toBe(3011)
    expect(testRuntimePort({ TEST_RUNTIME_PORT: '4022' })).toBe(4022)
    for (const bad of ['abc', '0', '70000', '-1', '1.5']) expect(testRuntimePort({ TEST_RUNTIME_PORT: bad }), bad).toBe(3011)
  })
})

describe('readFdBounded', () => {
  it('reads a file to its end, and refuses one that is past the limit when read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bounded-'))
    try {
      const file = path.join(dir, 'f')
      fs.writeFileSync(file, 'x'.repeat(100_000))
      const fd = fs.openSync(file, 'r')
      try {
        expect(readFdBounded(fd, 100_000).length).toBe(100_000)
      } finally {
        fs.closeSync(fd)
      }
      const fd2 = fs.openSync(file, 'r')
      try {
        expect(() => readFdBounded(fd2, 99_999)).toThrow(/size limit/)
      } finally {
        fs.closeSync(fd2)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
