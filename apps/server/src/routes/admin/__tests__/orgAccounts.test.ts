/**
 * What reaches the audit row when an organization is pointed at an account.
 *
 * **Why the real `auditedAction` and not a mock of it.** The point is
 * what lands in the audit row, not what the route intended to
 * pass. Mocking the wrapper and asserting its arguments proves the caller's
 * intention and would still pass if the wrapper serialized the whole write
 * result on top of them. So this lets the real wrapper run and inspects the
 * row it recorded.
 *
 * The credential is the thing that must never be there. An audit row is
 * durable, widely read, and exported; a bearer secret in one is worse than
 * in a log line, because a log rotates.
 */
import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

/** Rows the audit sink was asked to record. */
const recorded: Array<Record<string, unknown>> = []

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'user-1' }
    next()
  },
  requireSuperadmin: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

// The sink, not the wrapper. `auditedAction` runs for real on top of this,
// so what is asserted below is what it actually chose to store.
vi.mock('@server/infrastructure/audit/repo.js', () => ({
  auditRepo: {
    record: vi.fn(async (row: Record<string, unknown>) => {
      recorded.push(row)
    }),
  },
}))

const upsertAccountKeyByOrgId = vi.fn(async () => ({}) as never)
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', () => ({
  upsertAccountKeyByOrgId,
}))

const router = (await import('../orgAccounts.js')).default

const app = express()
app.use(express.json())
app.use('/api/admin/orgs', router)

async function put(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const server = app.listen(0)
  const port = (server.address() as { port: number }).port
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/orgs/org-1/account`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
  } finally {
    server.close()
  }
}

beforeEach(() => {
  recorded.length = 0
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

const SECRET = 'occ_a_real_looking_secret'

describe('the audit row', () => {
  it('never contains the credential, anywhere in it', async () => {
    await put({ credential: SECRET })

    expect(recorded).toHaveLength(1)
    // Serialized whole rather than field by field, so a future addition has
    // to survive this rather than only the fields somebody thought to name.
    expect(JSON.stringify(recorded[0])).not.toContain(SECRET)
  })

  it('says a credential was set, without saying what it was', async () => {
    await put({ credential: SECRET })

    const row = JSON.stringify(recorded[0])
    expect(row).toContain('"credentialSet":true')
  })

  it('records a clear as a clear', async () => {
    await put({})

    expect(JSON.stringify(recorded[0])).toContain('"credentialSet":false')
  })
})

describe('the response', () => {
  it('does not hand the credential back either', async () => {
    const res = await put({ credential: SECRET })

    expect(res.status).toBe(200)
    expect(JSON.stringify(res.body)).not.toContain(SECRET)
  })

  it('saves the key alone', async () => {
    await put({ credential: SECRET })

    expect(upsertAccountKeyByOrgId).toHaveBeenCalledWith('org-1', { credential: SECRET })
  })

  it('ignores an account id an older caller still sends', async () => {
    const res = await put({ accountId: 'acct_1', credential: SECRET })

    expect(res.status).toBe(200)
    expect(upsertAccountKeyByOrgId).toHaveBeenCalledWith('org-1', { credential: SECRET })
    expect(JSON.stringify(recorded[0])).not.toContain('acct_1')
  })

  it('treats an account id with no credential as a clear', async () => {
    await put({ accountId: 'acct_1' })

    expect(upsertAccountKeyByOrgId).toHaveBeenCalledWith('org-1', null)
  })
})
