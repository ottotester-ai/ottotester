/**
 * `PUT /api/.../test-data/:variantId/credentials` — server-side
 * enforcement of a bound sign-in helper's required fields.
 *
 * The credential editor blocks a save when a `mode='library'` credential
 * omits a field its fixture declares in `requiredFields`; this proves the
 * server enforces the SAME rule from the SAME source (the fixture catalog),
 * so an API caller can't bypass the form and persist a credential that
 * would die at run time with `assertCredentialEnv: missing env var(s)`.
 *
 * Mocks the boundary the way `issueTrackers.routes.test.ts` does: the
 * auth middleware and audit are passthroughs, the fixture catalog and the
 * `TestData` write are stubbed, and `normalizeCredential` + the real
 * secret encryption run so the validated payload matches production shape.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import { normalizeCredential } from '@server/db/models/TestData.js'
import type { AddressInfo } from 'node:net'

// Real field encryption runs in the route; give it a valid test key.
process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

const catalog = vi.hoisted(() => ({ listCatalog: vi.fn<() => Promise<unknown>>() }))
const updateOne = vi.hoisted(() => vi.fn<(...a: unknown[]) => Promise<unknown>>())
const findOne = vi.hoisted(() => vi.fn<(...a: unknown[]) => any>())
/** The variant's logins as stored before the save, which the save reads
 * to keep each login's fixed key. Default: none stored. */
const stored = vi.hoisted(() => ({ doc: null as null | { credentials: unknown[] } }))
// The stored record is the workspace's own, as a real one is: a variant's
// logins count only in the variant's workspace.
const findById = vi.hoisted(() => vi.fn(() => ({ lean: async () => stored.doc && { workspaceId: 'ws-1', ...stored.doc } })))
/** Sign-in fixture plans the mocked fixtures service returns.
 * Default: none installed, so pre-existing cases are unchanged. */
const installedFixtures = vi.hoisted(() => ({ plans: [] as Array<Record<string, unknown>> }))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () =>
    (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      const r = req as unknown as {
        workspaceId: string; workspaceRole: string
        user: { id: string }; org: { _id: string }
      }
      r.workspaceId = 'ws-1'
      r.workspaceRole = 'owner'
      r.user = { id: 'u-1' }
      r.org = { _id: 'org-1' }
      next()
    },
}))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  // Run the write; the audit wrapper is transparent for the HTTP assertion.
  auditedAction: (_meta: unknown, fn: () => unknown) => fn(),
  auditRepo: { record: vi.fn().mockResolvedValue(undefined) },
  AUDIT_ACTIONS: { credential: { written: 'credential.written', read: 'credential.read' } },
  AUDIT_TARGET_TYPES: { variant_test_data: 'variant_test_data' },
}))

// Keep normalizeCredential + the wire types real; stub only the write.
/** Linking tests to a just-saved login; checked in the repository's own tests. */
const linkUnlinkedToLogins = vi.hoisted(() => vi.fn(async () => 0))
/** How many tests and sign-in steps use each login, by id. Default: none. */
const loginUse = vi.hoisted(() => ({ counts: {} as Record<string, { tests: number; signInSteps: number }> }))
const countLoginUse = vi.hoisted(() => vi.fn(async (_variantId: string, logins: Array<{ id: string }>) =>
  new Map(logins.map(c => [c.id, loginUse.counts[c.id] ?? { tests: 0, signInSteps: 0 }]))))
vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: { linkUnlinkedToLogins, countLoginUse } }))
// The read looks the variant up for sign-in detection; none here. Reading
// its logins checks the variant's workspace, which is this one.
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: async () => null,
  findWorkspaceIdById: async (id: string) => ({ _id: id, workspaceId: 'ws-1' }),
}))
// The route's variant check has its own real-Mongo test; here it passes.
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))

vi.mock('@server/db/models/TestData.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/TestData.js')>()
  return { ...actual, TestData: { updateOne, findOne, findById } }
})

// Keep the rest of the fixture repository real; stub only the catalog read.
vi.mock('@server/domain/systemFixtures/fixtureRepository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/systemFixtures/fixtureRepository.js')>()
  return { ...actual, listCatalog: catalog.listCatalog }
})

// The route reads the variant's INSTALLED sign-in fixtures
// so an `auto` credential whose curated helper already exists is held to that
// helper's required fields. Stubbed here (no Mongo); tests set
// `installedFixtures.plans` to place a helper on a role.
vi.mock('@server/application/fixtures/service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/fixtures/service.js')>()
  return { ...actual, getFixturePlans: async () => installedFixtures.plans }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

const CATALOG_ROWS = [
  { _id: 'loginGov', name: 'Login.gov', requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'], version: 3 },
  // A DIFFERENT (Okta-shaped) fixture that also requires LOGIN_URL — proves
  // the rule keys off the fixture's metadata, not a hard-coded provider.
  { _id: 'oktaTest', name: 'Okta', requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'], version: 1 },
  { _id: 'basicIdp', name: 'Basic IdP', requiredFields: ['USERNAME', 'PASSWORD'], version: 1 },
]

function libraryCredBody(libraryId: string, step: Record<string, unknown>, role = 'grantee') {
  return [{
    id: `cred-${role}`,
    role,
    steps: [{ name: 'step-1', method: 'basic', ...step }],
    loginFixtureBinding: { mode: 'library', libraryId, libraryVersion: 1 },
  }]
}

async function put(body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${url}/v1/credentials`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

beforeAll(async () => {
  const mod = await import('@server/routes/testData.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/test-data', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/test-data`
})

afterEach(() => {
  updateOne.mockReset()
  findOne.mockReset()
  stored.doc = null
  catalog.listCatalog.mockReset()
})

beforeEach(() => {
  updateOne.mockResolvedValue({ acknowledged: true })
  catalog.listCatalog.mockResolvedValue(CATALOG_ROWS)
})

describe('credential whitespace at the route boundary', () => {
  it('the route stores a password with a trailing space intact (survives encrypt→decrypt), and trims the username', async () => {
    const putRes = await put([{ id: 'cred-1', role: 'grantee', loginFixtureBinding: { mode: 'auto' }, steps: [{ name: 'step-1', method: 'basic', username: ' bob ', password: 'hunter2 ' }] }])
    expect(putRes.status).toBe(200)
    // What the ROUTE actually encrypted and stored — captured from the write,
    // not a payload the test encrypted itself. Reading it back through the
    // real read path (normalizeCredential decrypts) is the check that proves
    // the surrounding whitespace survived the write/read boundary.
    const upd = updateOne.mock.calls.at(-1)![1] as any
    const storedCreds = upd?.$set?.credentials ?? upd?.credentials
    expect(Array.isArray(storedCreds)).toBe(true)
    const readBack = normalizeCredential(storedCreds[0]).steps[0]
    expect(readBack.password).toBe('hunter2 ') // whitespace intact through encrypt→decrypt
    expect(readBack.username).toBe('bob')       // safe field trimmed by the route on write
  })
})

describe('credential save — a login keeps its fixed key', () => {
  const steps = [{ name: 'step-1', method: 'basic', username: 'u', password: 'p' }]

  it('links unlinked tests to the logins it just saved', async () => {
    const { status } = await put([{ id: 'cred-1', role: 'Admin', steps }])
    expect(status).toBe(200)
    expect(linkUnlinkedToLogins).toHaveBeenCalledWith(expect.any(String), [expect.objectContaining({ id: 'cred-1', key: 'Admin' })])
  })

  it('keeps the stored key when the role is renamed, so its tests keep signing in', async () => {
    stored.doc = { credentials: [{ id: 'cred-1', role: 'Wrokspace Admin', key: 'Wrokspace Admin', steps }] }
    const { status } = await put([{ id: 'cred-1', role: 'Workspace Admin', steps }])
    expect(status).toBe(200)
    const saved = (updateOne.mock.calls.at(-1)![1] as any).$set.credentials[0]
    expect(saved).toMatchObject({ role: 'Workspace Admin', key: 'Wrokspace Admin' })
  })

  it("refuses a new login named after another login's key, with a plain reason", async () => {
    stored.doc = { credentials: [{ id: 'cred-1', role: 'Workspace Admin', key: 'Wrokspace Admin', steps }] }
    const { status, json } = await put([
      { id: 'cred-1', role: 'Workspace Admin', steps },
      { id: 'cred-2', role: 'Wrokspace Admin', steps },
    ])
    expect(status).toBe(400)
    expect(json.error).toContain('Pick a different role name')
    expect(updateOne).not.toHaveBeenCalled()
  })
})

describe('credential save — a login with several roles', () => {
  const steps = [{ name: 'step-1', method: 'basic', username: 'u', password: 'p' }]

  it('stores every listed role, the first as its key, and the first again as the single role a previous version reads', async () => {
    const { status } = await put([{ id: 'cred-1', roles: ['Workspace Admin', 'Workspace Member'], steps }])
    expect(status).toBe(200)
    const saved = (updateOne.mock.calls.at(-1)![1] as any).$set.credentials[0]
    expect(saved).toMatchObject({
      roles: ['Workspace Admin', 'Workspace Member'],
      key: 'Workspace Admin',
      role: 'Workspace Admin',
    })
  })

  it('stores a role typed twice, differing only in capitals or spaces, once', async () => {
    await put([{ id: 'cred-1', roles: ['Admin', ' admin ', 'Member'], steps }])
    const saved = (updateOne.mock.calls.at(-1)![1] as any).$set.credentials[0]
    expect(saved.roles).toEqual(['Admin', 'Member'])
  })

  it('refuses a role listed on two credentials, naming the other one', async () => {
    const { status, json } = await put([
      { id: 'cred-1', roles: ['Workspace Admin', 'Workspace Member'], label: 'QA account', steps },
      { id: 'cred-2', roles: [' workspace member '], steps },
    ])
    expect(status).toBe(400)
    expect(json.error).toContain('"workspace member" is already a role on the credential "QA account"')
    expect(updateOne).not.toHaveBeenCalled()
  })

  it("refuses any listed role equal to another login's key", async () => {
    stored.doc = { credentials: [{ id: 'cred-1', roles: ['Workspace Admin'], key: 'Wrokspace Admin', steps }] }
    const { status, json } = await put([
      { id: 'cred-1', roles: ['Workspace Admin'], steps },
      { id: 'cred-2', roles: ['Reviewer', 'Wrokspace Admin'], steps },
    ])
    expect(status).toBe(400)
    expect(json.error).toContain('Pick a different role name')
    expect(updateOne).not.toHaveBeenCalled()
  })
})

describe('credential save — library fixture requiredFields enforcement', () => {
  it('rejects a library credential missing the required sign-in address (client-and-server)', async () => {
    const { status, json } = await put(libraryCredBody('loginGov', { username: 'u', password: 'p' }))
    expect(status).toBe(400)
    // Plain language only — no env-var shapes, no field enums, no code terms.
    expect(json.error).toMatch(/sign-in address/i)
    expect(json.error).toMatch(/Login\.gov/)
    expect(json.error).not.toMatch(/env var|assertCredentialEnv|LOGIN_URL|AUTH_/)
    // The bypass is closed — nothing was persisted.
    expect(updateOne).not.toHaveBeenCalled()
  })

  it('rejects a DIFFERENT fixture that also requires the sign-in address (metadata-driven)', async () => {
    const { status, json } = await put(libraryCredBody('oktaTest', { username: 'u', password: 'p' }, 'admin'))
    expect(status).toBe(400)
    expect(json.error).toMatch(/sign-in address/i)
    expect(json.error).toMatch(/Okta/)
    expect(updateOne).not.toHaveBeenCalled()
  })

  it('accepts the save once the required sign-in address is supplied', async () => {
    const { status } = await put(
      libraryCredBody('loginGov', { username: 'u', password: 'p', loginUrl: 'https://secure.login.gov/' }),
    )
    expect(status).toBe(200)
    expect(updateOne).toHaveBeenCalledTimes(1)
  })

  it('accepts a library fixture that does not require the sign-in address', async () => {
    const { status } = await put(libraryCredBody('basicIdp', { username: 'u', password: 'p' }))
    expect(status).toBe(200)
    expect(updateOne).toHaveBeenCalledTimes(1)
  })

  it('leaves auto-mode credentials untouched when no helper is installed (URL stays optional)', async () => {
    const body = [{
      id: 'cred-auto', role: 'r', steps: [{ name: 'step-1', method: 'basic', username: 'u' }],
      loginFixtureBinding: { mode: 'auto' },
    }]
    const { status } = await put(body)
    expect(status).toBe(200)
    expect(updateOne).toHaveBeenCalledTimes(1)
    // Nothing resolves to a helper → the catalog is never consulted.
    expect(catalog.listCatalog).not.toHaveBeenCalled()
  })

  // The real replay failure: the credential sat on `auto`
  // while a curated Login.gov helper was ALREADY installed for its role, so
  // the save let a blank sign-in address through and the run then died on
  // `assertCredentialEnv: missing AUTH_<ROLE>_LOGIN_URL`.
  describe('auto-mode credential whose curated helper is already installed', () => {
    beforeEach(() => {
      installedFixtures.plans = [
        { role: 'grantee', sourceLibraryId: 'loginGov', type: 'fixture' },
      ]
    })
    afterEach(() => { installedFixtures.plans = [] })

    it('rejects a save with no sign-in address', async () => {
      const { status, json } = await put([{
        id: 'cred-grantee', role: 'grantee',
        steps: [{ name: 'step-1', method: 'mfa', username: 'u', password: 'p', totpSecret: 't' }],
        loginFixtureBinding: { mode: 'auto' },
      }])
      expect(status).toBe(400)
      expect(json.error).toMatch(/sign-in address/i)
      expect(json.error).toMatch(/Login\.gov/)
      // Plain language — never the runtime symbol the operator can't act on.
      expect(json.error).not.toMatch(/env var|assertCredentialEnv|LOGIN_URL|AUTH_/)
      expect(updateOne).not.toHaveBeenCalled()
    })

    it('accepts the save once the sign-in address is supplied', async () => {
      const { status } = await put([{
        id: 'cred-grantee', role: 'grantee',
        steps: [{
          name: 'step-1', method: 'mfa', username: 'u', password: 'p', totpSecret: 't',
          loginUrl: 'https://app.example/login',
        }],
        loginFixtureBinding: { mode: 'auto' },
      }])
      expect(status).toBe(200)
      expect(updateOne).toHaveBeenCalledTimes(1)
    })

    it('matches the installed helper regardless of role capitalization', async () => {
      const { status } = await put([{
        id: 'cred-grantee', role: 'Grantee',
        steps: [{ name: 'step-1', method: 'mfa', username: 'u', password: 'p', totpSecret: 't' }],
        loginFixtureBinding: { mode: 'auto' },
      }])
      expect(status).toBe(400)
    })
  })
})

describe('deleting a login that tests still use', () => {
  const admin = { id: 'cred-admin', role: 'Workspace Admin', key: 'Wrokspace Admin', steps: [{ name: 'step-1', method: 'basic', username: 'a' }] }
  const member = { id: 'cred-member', role: 'Member', key: 'Member', steps: [{ name: 'step-1', method: 'basic', username: 'm' }] }
  beforeEach(() => {
    stored.doc = { credentials: [admin, member] }
    loginUse.counts = { 'cred-admin': { tests: 6, signInSteps: 1 } }
  })
  afterEach(() => { loginUse.counts = {} })

  it('refuses a save that drops it without the person confirming, and saves nothing', async () => {
    const { status, json } = await put([member])
    expect(status).toBe(409)
    expect(json.code).toBe('login-in-use')
    expect(json.error).toBe('6 tests and 1 sign-in step still sign in with "Workspace Admin", so nothing was saved. Reload the page and delete it again to confirm.')
    expect(updateOne).not.toHaveBeenCalled()
  })

  it('saves the delete once the person confirmed it', async () => {
    const { status } = await put({ credentials: [member], confirmedDeletes: ['cred-admin'] })
    expect(status).toBe(200)
    expect(updateOne).toHaveBeenCalledTimes(1)
  })

  it('deletes a login nothing uses with no confirmation', async () => {
    const { status } = await put([admin])
    expect(status).toBe(200)
    expect(updateOne).toHaveBeenCalledTimes(1)
  })

  it('reads each login with its key and how many tests and sign-in steps use it', async () => {
    findOne.mockReturnValue({ lean: async () => ({ _id: 'v1', credentials: [admin, member] }) })
    const res = await fetch(`${url}/v1`)
    const body = await res.json() as { credentials: Array<{ id: string; key?: string; usedBy: unknown }> }
    expect(body.credentials.map(c => [c.id, c.key, c.usedBy])).toEqual([
      ['cred-admin', 'Wrokspace Admin', { tests: 6, signInSteps: 1 }],
      ['cred-member', 'Member', { tests: 0, signInSteps: 0 }],
    ])
  })

  it('never sends settings a record saved before they were removed still holds', async () => {
    findOne.mockReturnValue({ lean: async () => ({ _id: 'v1', credentials: [admin], settings: [{ name: 'API_TOKEN', value: 'enc:secret', secret: true }] }) })
    const res = await fetch(`${url}/v1`)
    const body = await res.json() as Record<string, unknown>
    expect(res.status).toBe(200)
    expect(body).not.toHaveProperty('settings')
    expect(JSON.stringify(body)).not.toContain('enc:secret')
  })
})
