/**
 * What a pass that runs tests signs in to: the sessions a script opens
 * (`sessionsReadBy`), and the projects the specs in a run folder need
 * (`readRunStepProjects`), from a real folder and stand-in repositories.
 * `signInOnlyWhenNeeded.realRun` runs the same projects in Playwright.
 */
import { runLogLine, setupStartedParts } from '../runLogLines.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const data = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, scripts: [] as Array<{ testCaseId: string; scriptCode: string }> }))

vi.mock('@server/domain/testCases/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  testCaseRepo: {
    findByIds: async (ids: string[]) => data.rows.filter(r => ids.includes(r._id as string)),
    findFixturePlans: async () => data.rows.filter(r => r.type === 'fixture'),
    findProvidersWithDependents: async () => {
      const providers = data.rows.filter(r => r.stateId).map(r => ({ dependencies: [], requires: [], fields: [], unlinkedRequires: [], ...r }))
      const ids = new Set(providers.map(p => (p as unknown as { _id: string })._id))
      return { providers, dependents: data.rows.filter(r => !r.stateId && (r.dependencies as string[] | undefined)?.some(d => ids.has(d))) }
    },
  },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseIds: vi.fn(async (ids: string[]) => data.scripts.filter(s => ids.includes(s.testCaseId))),
}))

const {
  runsSignedIn, sessionsReadBy, readRunStepProjects, readRunChains, writeRunStepConfig, sessionsInRunFolder,
  writeMissingPrerequisiteStandIns, writeSeed, removeSeed, SEED_MARKER,
} = await import('../runArtifacts.js')
const { findByTestCaseIds } = await import('@server/domain/testScripts/scriptRepository.js')
const { ensureProvenanceHeader } = await import('@server/domain/testScripts/provenanceHeader.js')
const { bundleSkipRestWorkflow } = await import('@server/domain/testScripts/scriptWriter.js')
const { SEED_SPEC_PATH } = await import('@server/db/models/reservedSpecFile.js')

describe('runsSignedIn', () => {
  it.each([
    ['a saved session', "test.use({ storageState: '.auth/admin.json' })", true],
    ['a session by name', 'test.use({ storageState: which })', true],
    ["a login's own value", "await page.fill('#p', process.env.AUTH_ADMIN_PASSWORD!)", true],
    ["a login's value in a text", "await page.fill('#u', `${process.env.AUTH_ADMIN_USERNAME}`)", true],
    ["a login's value by its name in quotes", "await page.fill('#u', process.env['AUTH_ADMIN_USERNAME']!)", true],
    ["a login's values taken out", 'const { AUTH_ADMIN_USERNAME: user, OTHER } = process.env', true],
    ["a login's value in a comment", '// process.env.AUTH_ADMIN_PASSWORD\n/* process.env.AUTH_ADMIN_PASSWORD */', false],
    ["a login's value in a title", "await test.step('Set process.env.AUTH_ADMIN_PASSWORD', async () => {})", false],
    ['another value', "await page.fill('#u', process.env.USERNAME ?? other.AUTH_X)", false],
    ['another value taken out', 'const { OTHER } = process.env\nconst { AUTH_X } = settings', false],
    ['no session', 'test.use({ storageState: undefined })', false],
    ['one in a comment', "// storageState: '.auth/admin.json'", false],
    ['nothing of the kind', "await page.goto('/')", false],
  ])('%s', (_, source, signedIn) => {
    expect(runsSignedIn(source)).toBe(signedIn)
  })
})

describe('sessionsReadBy', () => {
  const files = (source: string) => sessionsReadBy(source)

  it.each([
    ["test.use({ storageState: '.auth/Member.json' })", ['.auth/Member.json']],
    ['test.use({ storageState: ".auth/Member.json" });', ['.auth/Member.json']],
    ['test.use({ storageState: `.auth/Member.json`, locale: "en" })', ['.auth/Member.json']],
    ["test.use({ 'storageState': './.auth/Member.json' })", ['.auth/Member.json']],
    ["test.use({ storageState: '.auth\\\\Member.json' })", ['.auth/Member.json']],
    ["const a = await browser.newContext({ storageState: '.auth/Admin.json' })\nconst b = await browser.newContext({ storageState: '.auth/Member.json' })", ['.auth/Admin.json', '.auth/Member.json']],
    // Named, though not through the setting.
    ["const s = JSON.parse(fs.readFileSync('.auth/Admin.json', 'utf8'))", ['.auth/Admin.json']],
    ["test.use({ storageState: 'state/kept.json' })", ['state/kept.json']],
  ])('reads %s', (source, expected) => {
    expect(files(source)).toEqual({ files: expected, saved: [], unreadable: false })
  })

  it.each([
    ["await page.context().storageState({ path: '.auth/Member.json' })"],
    ['await context\n  .storageState( { path: ".auth/Member.json", indexedDB: true } )'],
  ])('knows the session %s saves from one it opens', (source) => {
    expect(files(source)).toEqual({ files: ['.auth/Member.json'], saved: ['.auth/Member.json'], unreadable: false })
  })

  it.each([
    ['test.use({ storageState: undefined })'],
    ['test.use({ storageState: { cookies: [], origins: [] } })'],
    ['test.use({ storageState: { origins: [], cookies: [], } })'],
    ["// test.use({ storageState: '.auth/Admin.json' })\n/* storageState: path */"],
    ["await expect(page.getByText('storageState: path')).toBeVisible()"],
    // Saving a session is not opening one.
    ['await page.context().storageState()'],
    ['const saved = await context.storageState({ indexedDB: true })'],
    ["await page.goto('/sign-in')"],
  ])('reads no session from %s', (source) => {
    expect(files(source)).toEqual({ files: [], saved: [], unreadable: false })
  })

  it.each([
    ['test.use({ storageState: sessionFile })'],
    ['test.use({ storageState })'],
    ["test.use({ storageState: '.auth/' + role + '.json' })"],
    ['test.use({ storageState: `.auth/${role}.json` })'],
    ["test.use({ storageState: path.join('.auth', 'Admin.json') })"],
    ['test.use({ storageState: { cookies: saved, origins: [] } })'],
    ['const file = `.auth/${role}.json`'],
  ])('can\'t say which session %s opens', (source) => {
    expect(files(source).unreadable).toBe(true)
  })
})

const VARIANT = 'var-1'
const row = (id: string, more: Record<string, unknown> = {}) => ({ _id: id, name: id, type: 'test', workspaceId: 'ws-1', variantId: VARIANT, file: `tests/${id}.spec.ts`, dependencies: [], ...more })
const step = (role: string, more: Record<string, unknown> = {}) => row(`s-${role.toLowerCase()}`, { name: `Log in as ${role}`, type: 'fixture', role, file: `tests/_fixtures/${role.toLowerCase()}.spec.ts`, ...more })

let runDir: string
const write = (file: string, source: string) => {
  fs.mkdirSync(path.dirname(path.join(runDir, file)), { recursive: true })
  fs.writeFileSync(path.join(runDir, file), source)
}
/** Put a test's spec in the folder, as a run does, with its header. */
const spec = (id: string, body = `test('${id}', () => {})`) => {
  const r = data.rows.find(x => x._id === id)!
  write(r.file as string, ensureProvenanceHeader(body, id))
}
const read = () => readRunStepProjects(VARIANT, runDir)
const shape = (p: Awaited<ReturnType<typeof read>>) => ({
  signIns: p.signIns.map(s => s.name),
  groups: p.groups.map(g => [g.name, g.files.join(' '), g.dependsOn.join(' + ')]),
})

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-step-projects-'))
  data.scripts = []
  data.rows = [
    step('Admin'), step('Member'),
    row('search'),
    row('profile', { role: 'Member' }),
    row('users', { role: 'admin' }),
  ]
  for (const role of ['Admin', 'Member']) {
    write(`tests/_fixtures/${role.toLowerCase()}.spec.ts`, ensureProvenanceHeader(`test('Log in', async ({ page }) => { await page.context().storageState({ path: '.auth/${role}.json' }) })`, `s-${role.toLowerCase()}`))
  }
  vi.mocked(findByTestCaseIds).mockClear()
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

describe('readRunStepProjects', () => {
  it('signs in to nothing for a test with no role, links or session, though every sign-in step is in the folder', async () => {
    spec('search')
    expect(await read()).toEqual({ groups: [], signIns: [], signsInFor: [] })
  })

  it('signs in as each test\'s own role, whatever its letter case, and leaves the rest of the variant out', async () => {
    spec('search')
    spec('users')
    expect(shape(await read())).toEqual({
      signIns: ['Sign in as Admin'],
      groups: [['Signed in as Admin', 'tests/users.spec.ts', 'Sign in as Admin']],
    })
  })

  it('finds the step for a role renamed since, by the saved login both are linked to', async () => {
    data.rows = [step('Admin', { loginId: 'l-1' }), row('users', { role: 'Administrator', loginId: 'l-1' })]
    spec('users')
    expect(shape(await read()).signIns).toEqual(['Sign in as Admin'])
  })

  it('signs in for a step a test links to, and for each session its script opens', async () => {
    data.rows.push(row('linked', { dependencies: ['s-member'] }), row('both', { role: 'Member' }))
    spec('linked')
    spec('both', "test('both', async ({ browser }) => {\n  await browser.newContext({ storageState: '.auth/Admin.json' })\n  await browser.newContext({ storageState: '.auth/Member.json' })\n})")
    expect(shape(await read())).toEqual({
      signIns: ['Sign in as Admin', 'Sign in as Member'],
      groups: [
        ['Signed in as Admin, Member', 'tests/both.spec.ts', 'Sign in as Admin + Sign in as Member'],
        ['Signed in as Member', 'tests/linked.spec.ts', 'Sign in as Member'],
      ],
    })
  })

  it.each([
    ['a session in a form that isn\'t plain text', 'test.use({ storageState: sessionFile })'],
    ['a session file no sign-in step saves', "test.use({ storageState: '.auth/Auditor.json' })"],
  ])('signs in as everyone for a script that opens %s', async (_case, use) => {
    spec('search', `${use}\ntest('search', () => {})`)
    expect(shape(await read())).toEqual({
      signIns: ['Sign in as Admin', 'Sign in as Member'],
      groups: [['Signed in as Admin, Member', 'tests/search.spec.ts', 'Sign in as Admin + Sign in as Member']],
    })
  })

  it('finds an older step with no role by the session its script names, and runs it for nothing else', async () => {
    data.rows.push(row('old', { name: 'Old login', type: 'fixture', file: 'tests/_fixtures/old.spec.ts' }))
    write('tests/_fixtures/old.spec.ts', "test('Old login', async ({ page }) => { await page.context().storageState({ path: '.auth/user.json' }) })")
    spec('search', "test.use({ storageState: '.auth/user.json' })\ntest('search', () => {})")
    spec('users')
    expect(shape(await read())).toEqual({
      signIns: ['Sign in as Admin', 'Sign in as Old login'],
      groups: [
        ['Signed in as Old login', 'tests/search.spec.ts', 'Sign in as Old login'],
        ['Signed in as Admin', 'tests/users.spec.ts', 'Sign in as Admin'],
      ],
    })
  })

  it('signs in first for a step whose own script opens another one\'s session, but not for its own', async () => {
    write('tests/_fixtures/member.spec.ts', `const statePath = '.auth/Member.json'
test('Log in', async ({ browser }) => {
  const kept = await browser.newContext({ storageState: statePath })
  const admin = await browser.newContext({ storageState: '.auth/Admin.json' })
})`)
    spec('profile')
    const { signIns } = await read()
    expect(signIns.map(s => [s.name, s.dependsOn])).toEqual([
      ['Sign in as Admin', []],
      ['Sign in as Member', ['Sign in as Admin']],
    ])
  })

  describe('a sign-in step whose own script opens a session no one can read', () => {
    const unreadable = "test('Log in', async ({ browser }) => { await browser.newContext({ storageState: process.env.ADMIN_SESSION }) })"
    const order = async (opts = {}) => (await readRunStepProjects(VARIANT, runDir, opts)).signIns.map(s => [s.name, s.dependsOn])

    it('waits for every other one, when a test needs it and when it runs alone', async () => {
      write('tests/_fixtures/member.spec.ts', unreadable)
      const expected = [['Sign in as Admin', []], ['Sign in as Member', ['Sign in as Admin']]]
      expect(await order({ runTestCaseIds: ['s-member'] })).toEqual(expected)
      spec('profile')
      expect(await order()).toEqual(expected)
    })

    it('reaches the config a run writes', async () => {
      write('tests/_fixtures/member.spec.ts', unreadable)
      const request = { id: 'run-1', variant: { id: VARIANT, baseUrl: 'https://app.test' } } as never
      await writeRunStepConfig(runDir, request, { type: 'chromium', headless: true, timeout: 30000 } as never, { runTestCaseIds: ['s-member'] })
      const config = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf8')
      expect(config).toContain("name: 'Chromium · Sign in as Admin'")
      expect(config).toContain("dependencies: ['Chromium · Sign in as Admin']")
    })

    it('never makes two of them wait for each other: the later file waits, as it ran before', async () => {
      write('tests/_fixtures/admin.spec.ts', unreadable)
      write('tests/_fixtures/member.spec.ts', unreadable)
      spec('profile')
      const { signIns, groups } = await read()
      expect(signIns.map(s => [s.name, s.dependsOn])).toEqual([['Sign in as Admin', []], ['Sign in as Member', ['Sign in as Admin']]])
      expect(groups.map(g => g.name)).toEqual(['Signed in as Member'])
    })

    it('never waits for one that needs it', async () => {
      write('tests/_fixtures/admin.spec.ts', "test('Log in', async ({ browser }) => { await browser.newContext({ storageState: '.auth/Member.json' }) })")
      write('tests/_fixtures/member.spec.ts', unreadable)
      spec('users')
      expect(await order()).toEqual([['Sign in as Admin', ['Sign in as Member']], ['Sign in as Member', []]])
    })
  })

  it('finds the step another one\'s session file comes from when its name isn\'t the role\'s', async () => {
    write('tests/_fixtures/admin.spec.ts', "test('Log in', async ({ page }) => { await page.context().storageState({ path: '.auth/back-office.json' }) })")
    write('tests/_fixtures/member.spec.ts', "test('Log in', async ({ browser }) => {\n  const admin = await browser.newContext({ storageState: '.auth/back-office.json' })\n  await admin.storageState({ path: '.auth/Member.json' })\n})")
    spec('profile')
    expect((await read()).signIns.map(s => [s.name, s.dependsOn])).toEqual([['Sign in as Admin', []], ['Sign in as Member', ['Sign in as Admin']]])
    // The one that saves it doesn't wait for the one that opens it.
    fs.rmSync(path.join(runDir, 'tests', 'profile.spec.ts'))
    spec('users')
    expect((await read()).signIns.map(s => [s.name, s.dependsOn])).toEqual([['Sign in as Admin', []]])
  })

  it('has the one that opens such a file wait for the one that saves it, whichever file sorts first', async () => {
    write('tests/_fixtures/admin.spec.ts', "test('Log in', async ({ browser }) => {\n  const member = await browser.newContext({ storageState: '.auth/shared.json' })\n  await member.storageState({ path: '.auth/Admin.json' })\n})")
    write('tests/_fixtures/member.spec.ts', "test('Log in', async ({ page }) => { await page.context().storageState({ path: '.auth/shared.json' }) })")
    spec('users')
    expect((await read()).signIns.map(s => [s.name, s.dependsOn])).toEqual([['Sign in as Admin', ['Sign in as Member']], ['Sign in as Member', []]])
  })

  it('signs a bundle in as everyone when one member opens a session no one can read', async () => {
    const bundle = bundleSkipRestWorkflow({
      suite: { _id: 'suite-1', name: 'Onboarding', testCaseIds: ['search', 'profile'] },
      scripts: ['search', 'profile'].map(id => ({ _id: `sc-${id}`, testCaseId: id, name: id, scriptCode: `test.use({ storageState: ${id === 'search' ? 'file' : 'undefined'} })\ntest('${id}', () => {})` })),
    })
    write(bundle.filename, bundle.code)
    expect(shape(await read()).signIns).toEqual(['Sign in as Admin', 'Sign in as Member'])
  })

  it('keeps a chain in order whatever the sign-in steps it doesn\'t need open of each other\'s', async () => {
    write('tests/_fixtures/admin.spec.ts', "test.use({ storageState: '.auth/Member.json' })")
    write('tests/_fixtures/member.spec.ts', "test.use({ storageState: '.auth/Admin.json' })")
    data.rows.push(row('create', { stateId: 'employee:exists' }), row('delete', { dependencies: ['create'] }))
    for (const id of ['create', 'delete']) spec(id)
    const log = vi.fn()
    expect(shape(await readRunStepProjects(VARIANT, runDir, { log }))).toEqual({
      signIns: [],
      groups: [['Provides employee:exists', 'tests/create.spec.ts', ''], ['Requires employee:exists', 'tests/delete.spec.ts', 'Provides employee:exists']],
    })
    expect(log).not.toHaveBeenCalled()
  })

  it('brings a test\'s chain with each provider\'s own sign-in, and no data setup step or chain nothing here needs', async () => {
    data.rows.push(
      row('create', { role: 'Admin', stateId: 'employee:exists' }),
      row('activate', { stateId: 'employee:active', dependencies: ['create'] }),
      row('terminate', { dependencies: ['activate'] }),
      row('leave', { type: 'fixture', stateId: 'leave:open', file: 'tests/_fixtures/leave.spec.ts' }),
      row('cancel', { dependencies: ['leave'] }),
    )
    for (const id of ['create', 'activate', 'terminate', 'search']) spec(id)
    write('tests/_fixtures/leave.spec.ts', "test('leave', () => {})")
    expect(shape(await read())).toEqual({
      signIns: ['Sign in as Admin'],
      groups: [
        ['Provides employee:exists', 'tests/create.spec.ts', 'Sign in as Admin'],
        ['Provides employee:active', 'tests/activate.spec.ts', 'Provides employee:exists'],
        ['Requires employee:active', 'tests/terminate.spec.ts', 'Provides employee:active'],
      ],
    })
  })

  it('brings a data setup step a test here needs, with the session its script opens', async () => {
    data.rows.push(row('leave', { type: 'fixture', stateId: 'leave:open', file: 'tests/_fixtures/leave.spec.ts' }), row('cancel', { dependencies: ['leave'] }))
    write('tests/_fixtures/leave.spec.ts', "test.use({ storageState: '.auth/Admin.json' })\ntest('leave', () => {})")
    spec('cancel')
    expect(shape(await read())).toEqual({
      signIns: ['Sign in as Admin'],
      groups: [
        ['Provides leave:open', 'tests/_fixtures/leave.spec.ts', 'Sign in as Admin'],
        ['Requires leave:open', 'tests/cancel.spec.ts', 'Provides leave:open'],
      ],
    })
  })

  it('keeps the group of a prerequisite with no saved script, whose stand-in is in the folder', async () => {
    data.rows.push(row('create', { role: 'Admin', stateId: 'employee:exists' }), row('terminate', { dependencies: ['create'] }))
    spec('terminate')
    writeMissingPrerequisiteStandIns([{ name: 'create', file: 'tests/create.spec.ts' }], runDir)
    const projects = await read()
    expect(projects.groups.map(g => [g.name, g.files])).toEqual([
      ['Provides employee:exists', ['tests/create.spec.ts']],
      ['Requires employee:exists', ['tests/terminate.spec.ts']],
    ])
  })

  it('gives a test in the folder its own copy, and one that only has a saved row none', async () => {
    const copies = { ownCopies: [{ stateId: 'employee:exists' }] }
    data.rows.push(
      row('create', { role: 'Admin', stateId: 'employee:exists' }),
      row('terminate', { role: 'Member', dependencies: ['create'], ...copies }),
      row('fire', { role: 'Member', dependencies: ['create'], ...copies }),
    )
    for (const id of ['create', 'terminate']) spec(id)
    expect(shape(await read()).groups).toEqual([
      ['Provides employee:exists', 'tests/create.spec.ts', 'Sign in as Admin'],
      ['Provides employee:exists (copy for terminate)', 'tests/create.spec.ts', 'Sign in as Admin'],
      ['Requires employee:exists (copy for terminate)', 'tests/terminate.spec.ts', 'Sign in as Member + Provides employee:exists (copy for terminate)'],
    ])
  })

  it('never follows a link to another variant\'s test', async () => {
    data.rows.push(row('create', { stateId: 'employee:exists', variantId: 'var-2', role: 'Admin' }), row('terminate', { dependencies: ['create'] }))
    spec('terminate')
    expect(shape(await read())).toEqual({ signIns: [], groups: [] })
  })

  it('signs a skip-the-rest bundle in as all its members need, and a test outside it as its own', async () => {
    const bundle = (ids: string[]) => bundleSkipRestWorkflow({
      suite: { _id: 'suite-1', name: 'Onboarding', testCaseIds: ids },
      scripts: ids.map(id => ({ _id: `sc-${id}`, testCaseId: id, name: id, scriptCode: `import { test } from '@playwright/test'\ntest('${id}', () => {})` })),
    })
    const mixed = bundle(['search', 'profile'])
    write(mixed.filename, mixed.code)
    spec('users')
    const projects = await read()
    expect(shape(projects).groups).toEqual([
      ['Signed in as Member', 'tests/onboarding.workflow.spec.ts', 'Sign in as Member'],
      ['Signed in as Admin', 'tests/users.spec.ts', 'Sign in as Admin'],
    ])
    expect(projects.signsInFor).toEqual([{ role: 'Admin', tests: 1 }, { role: 'Member', tests: 2 }])

    // Every member signed out: no sign-in.
    fs.rmSync(path.join(runDir, 'tests', 'users.spec.ts'))
    const signedOut = bundle(['search'])
    write(signedOut.filename, signedOut.code)
    expect(shape(await read())).toEqual({ signIns: [], groups: [] })
  })

  it('signs in for a spec that names no test only as the sessions it opens', async () => {
    write('tests/by-hand.spec.ts', "test.use({ storageState: '.auth/Member.json' })\ntest('by hand', () => {})")
    write('tests/plain.spec.ts', "test('plain', () => {})")
    expect(shape(await read())).toEqual({ signIns: ['Sign in as Member'], groups: [['Signed in as Member', 'tests/by-hand.spec.ts', 'Sign in as Member']] })
  })

  it('takes a person\'s test called "seed" as any other test, and never the run\'s own seed', async () => {
    data.rows.push(row('seed', { name: 'seed', role: 'Member', file: 'tests/seed.spec.ts' }))
    spec('seed')
    writeSeed(runDir, 'https://app.test/')
    expect(shape(await read()).groups).toEqual([['Signed in as Member', 'tests/seed.spec.ts', 'Sign in as Member']])
  })

  it('counts the tests each sign-in is for, a chain\'s included and setup steps not', async () => {
    data.rows.push(
      row('create', { role: 'Admin', stateId: 'employee:exists' }),
      row('terminate', { dependencies: ['create'] }),
      row('leave', { type: 'fixture', stateId: 'leave:open', role: 'Admin', file: 'tests/_fixtures/leave.spec.ts' }),
      row('cancel', { role: 'Member', dependencies: ['leave'] }),
    )
    for (const id of ['create', 'terminate', 'cancel', 'search']) spec(id)
    write('tests/_fixtures/leave.spec.ts', "test('leave', () => {})")
    const { signsInFor } = await read()
    expect(signsInFor).toEqual([{ role: 'Admin', tests: 3 }, { role: 'Member', tests: 1 }])
    expect(signsInFor.map(u => runLogLine(setupStartedParts(u.role, u.tests)))).toEqual([
      'setup · started · signing in first as Admin, for 3 tests',
      'setup · started · signing in first as Member, for 1 test',
    ])
  })

  describe('a setup step picked itself', () => {
    const picked = (...ids: string[]) => readRunStepProjects(VARIANT, runDir, { runTestCaseIds: ids })

    it('runs when the run has no test, with what it needs, and signs in for no one', async () => {
      const projects = await picked('s-member')
      expect(shape(projects)).toEqual({ signIns: ['Sign in as Member'], groups: [] })
      expect(projects.signsInFor).toEqual([])
      data.rows.push(row('leave', { type: 'fixture', role: 'Admin', stateId: 'leave:open', file: 'tests/_fixtures/leave.spec.ts' }))
      write('tests/_fixtures/leave.spec.ts', "test('leave', () => {})")
      expect(shape(await picked('leave'))).toEqual({
        signIns: ['Sign in as Admin'],
        groups: [['Provides leave:open', 'tests/_fixtures/leave.spec.ts', 'Sign in as Admin']],
      })
    })

    it('runs though the run\'s own seed is still in the folder: the seed is never a test', async () => {
      writeSeed(runDir, 'https://app.test/')
      expect(shape(await picked('s-member')).signIns).toEqual(['Sign in as Member'])
    })

    it('doesn\'t run beside a test that doesn\'t need it, as "All tests" would pick it', async () => {
      spec('search')
      expect(await picked('s-admin', 's-member', 'search')).toEqual({ groups: [], signIns: [], signsInFor: [] })
    })

    it('runs nothing for a run that picked none', async () => {
      expect(await picked()).toEqual({ groups: [], signIns: [], signsInFor: [] })
      expect(await picked('search')).toEqual({ groups: [], signIns: [], signsInFor: [] })
    })
  })

  it('reads the folder\'s own scripts, so an unsaved change counts and no saved one is read', async () => {
    spec('search', "test.use({ storageState: '.auth/Member.json' })\ntest('search', () => {})")
    data.scripts = [{ testCaseId: 'search', scriptCode: "test.use({ storageState: '.auth/Admin.json' })" }]
    expect(shape(await read()).signIns).toEqual(['Sign in as Member'])
    expect(findByTestCaseIds).not.toHaveBeenCalled()
  })
})

describe('sessionsInRunFolder', () => {
  it('changes when a script opens another session, and not for any other edit', () => {
    spec('search')
    const before = sessionsInRunFolder(runDir)
    spec('search', "test('search', () => { /* healed */ })")
    expect(sessionsInRunFolder(runDir)).toBe(before)
    spec('search', "test.use({ storageState: '.auth/Member.json' })\ntest('search', () => {})")
    expect(sessionsInRunFolder(runDir)).not.toBe(before)
  })

  it('reads a folder with no tests yet', () => {
    expect(sessionsInRunFolder(path.join(runDir, 'nowhere'))).toBe('[]')
  })
})

describe('a later data row', () => {
  it('signs in only for the specs the row left in the folder', async () => {
    const request = { id: 'run-1', variant: { id: VARIANT, baseUrl: 'https://app.test' } } as never
    const browser = { type: 'chromium', headless: true, timeout: 30000 } as never
    const config = () => fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf8')
    spec('search')
    spec('profile')
    await writeRunStepConfig(runDir, request, browser)
    expect(config()).toContain("name: 'Chromium · Sign in as Member'")
    // The second row: only the signed-out test has one.
    fs.rmSync(path.join(runDir, 'tests', 'profile.spec.ts'))
    expect((await writeRunStepConfig(runDir, request, browser)).signsInFor).toEqual([])
    expect(config()).not.toContain('Sign in as')
  })
})

describe('readRunChains, for exploring', () => {
  beforeEach(() => {
    data.rows.push(row('create', { stateId: 'employee:exists' }), row('terminate', { role: 'Member', dependencies: ['create'] }))
  })

  it('signs in for a test\'s role and a provider\'s saved session, never for a test that requires nothing', async () => {
    data.scripts = [{ testCaseId: 'create', scriptCode: "test.use({ storageState: '.auth/Admin.json' })" }]
    const chains = await readRunChains(VARIANT, undefined, [], runDir)
    expect(chains.signIns.map(s => s.name)).toEqual(['Sign in as Admin', 'Sign in as Member'])
    expect(chains.groups.map(g => [g.name, g.dependsOn])).toEqual([
      ['Provides employee:exists', ['Sign in as Admin']],
      ['Requires employee:exists (signed in as Member)', ['Sign in as Member', 'Provides employee:exists']],
    ])
  })

  it('takes the script in the run folder over the saved one', async () => {
    data.scripts = [{ testCaseId: 'create', scriptCode: "test.use({ storageState: '.auth/Admin.json' })" }]
    spec('create')
    expect((await readRunChains(VARIANT, undefined, [], runDir)).signIns.map(s => s.name)).toEqual(['Sign in as Member'])
  })

  it('leaves out the test being set up\'s own old script: the setup opens its role\'s page instead', async () => {
    spec('terminate', "test.use({ storageState: '.auth/Admin.json' })\ntest('terminate', () => {})")
    expect((await readRunChains(VARIANT, undefined, [], runDir)).signIns.map(s => s.name)).toEqual(['Sign in as Member'])
  })

  it('signs in to nothing for a variant with no chains', async () => {
    data.rows = data.rows.filter(r => !r.stateId)
    expect((await readRunChains(VARIANT, undefined, [], runDir)).signIns).toEqual([])
  })
})

describe('the run\'s own seed', () => {
  it('opens the start page from a path no test can have, and is removed by its marker', () => {
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    writeSeed(runDir, 'https://app.test/home')
    const filepath = path.join(runDir, SEED_SPEC_PATH)
    expect(fs.readFileSync(filepath, 'utf8').split('\n')[0]).toBe(SEED_MARKER)
    expect(fs.readFileSync(filepath, 'utf8')).toContain("await page.goto('https://app.test/home')")
    removeSeed(runDir)
    expect(fs.existsSync(filepath)).toBe(false)
    removeSeed(runDir)
  })

  it('leaves a file that isn\'t the seed, at that path or at tests/seed.spec.ts, alone', () => {
    write(SEED_SPEC_PATH, "test('a person\\'s test', () => {})")
    write('tests/seed.spec.ts', "test('seed', () => {})")
    removeSeed(runDir)
    expect(fs.existsSync(path.join(runDir, SEED_SPEC_PATH))).toBe(true)
    expect(fs.existsSync(path.join(runDir, 'tests', 'seed.spec.ts'))).toBe(true)
  })
})
