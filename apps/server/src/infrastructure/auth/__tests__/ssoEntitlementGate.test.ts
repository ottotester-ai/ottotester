/**
 * The plan gate in front of the sign-on plugin's own endpoints.
 *
 * The point of this middleware is that our screen is not the only way
 * in: installing the plugin exposes `/api/auth/sso/register` and
 * friends to any org owner or admin, whatever their plan. So the test
 * that matters is the one that calls the endpoint directly, without
 * going anywhere near the UI.
 */
import { describe, it, expect, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'
import { ssoEntitlementGate } from '../ssoEntitlementGate.js'

function planRefusal(): Error & { status: number } {
  return Object.assign(new Error('not entitled'), { status: 403 })
}

function run(
  gate: ReturnType<typeof ssoEntitlementGate>,
  path: string,
  body: unknown = {},
): Promise<{ next: boolean; status?: number; json?: unknown; err?: unknown }> {
  return new Promise((resolve) => {
    const req = { path, body, headers: {}, originalUrl: `/api/auth/sso${path}` } as unknown as Request
    let status: number | undefined
    const res = {
      status(code: number) {
        status = code
        return this
      },
      json(payload: unknown) {
        resolve({ next: false, status, json: payload })
        return this
      },
    } as unknown as Response
    const next = ((err?: unknown) => resolve({ next: true, err })) as NextFunction
    void gate(req, res, next)
  })
}

const entitled = {
  resolveOrgId: async () => 'org-1',
  assertEntitled: async () => undefined,
}

describe('a customer whose plan lacks single sign-on', () => {
  it('is refused when it calls the plugin endpoint directly', async () => {
    const gate = ssoEntitlementGate({
      resolveOrgId: async () => 'org-1',
      assertEntitled: async () => {
        throw planRefusal()
      },
    })
    const out = await run(gate, '/register', { organizationId: 'org-1' })
    expect(out.next).toBe(false)
    expect(out.status).toBe(403)
    // Plain language, no jargon: this is a string a customer reads.
    expect(out.json).toMatchObject({
      message: "Your plan doesn't include single sign-on. Change your plan to turn this on.",
    })
  })

  it('is refused on update as well as register', async () => {
    const gate = ssoEntitlementGate({
      resolveOrgId: async () => 'org-1',
      assertEntitled: async () => {
        throw planRefusal()
      },
    })
    const out = await run(gate, '/update-provider', { organizationId: 'org-1' })
    expect(out.status).toBe(403)
  })

  it('still has its removal recorded, even unentitled', async () => {
    // Removal skips the plan check. It must not skip the audit row with
    // it: the connection lives in a plugin-owned collection the plugin
    // can delete, so this row is the only record it ever existed.
    const audit = vi.fn(async () => undefined)
    const gate = ssoEntitlementGate({
      resolveOrgId: async () => 'org-1',
      assertEntitled: async () => {
        throw planRefusal()
      },
      audit,
    })
    const out = await run(gate, '/delete-provider', { organizationId: 'org-1' })
    expect(out.next).toBe(true)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'removed' }))
  })

  it('can still remove a connection it already has', async () => {
    // A lapsed plan must not trap a customer's people on a sign-in
    // method they can no longer manage. Deleting stays open.
    const gate = ssoEntitlementGate({
      resolveOrgId: async () => 'org-1',
      assertEntitled: async () => {
        throw planRefusal()
      },
    })
    const out = await run(gate, '/delete-provider', { organizationId: 'org-1' })
    expect(out.next).toBe(true)
  })
})

describe('a customer whose plan includes it', () => {
  it('is let through', async () => {
    const out = await run(ssoEntitlementGate(entitled), '/register', { organizationId: 'org-1' })
    expect(out.next).toBe(true)
    expect(out.err).toBeUndefined()
  })

  it('has the attempt recorded', async () => {
    const audit = vi.fn(async () => undefined)
    const out = await run(ssoEntitlementGate({ ...entitled, audit }), '/register', {
      organizationId: 'org-1',
    })
    expect(out.next).toBe(true)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'created' }))
  })

  it('records a change as a change, not as a removal', async () => {
    // One shared list for "gate this" and "log this" is what made an
    // update read as a removal in the audit trail.
    const audit = vi.fn(async () => undefined)
    await run(ssoEntitlementGate({ ...entitled, audit }), '/update-provider', {
      organizationId: 'org-1',
    })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated' }))
  })

  it('leaves reads alone entirely', async () => {
    const audit = vi.fn(async () => undefined)
    const out = await run(ssoEntitlementGate({ ...entitled, audit }), '/providers', {})
    expect(out.next).toBe(true)
    expect(audit).not.toHaveBeenCalled()
  })

  it('is still let through when the audit write fails', async () => {
    const audit = vi.fn(async () => {
      throw new Error('audit down')
    })
    const out = await run(ssoEntitlementGate({ ...entitled, audit }), '/register', {
      organizationId: 'org-1',
    })
    expect(out.next).toBe(true)
  })
})

describe('failures that are not a plan refusal', () => {
  it('are passed on rather than reported as "not entitled"', async () => {
    // Reporting a database blip as a plan problem would send a paying
    // customer to the billing page to fix something billing cannot fix.
    const gate = ssoEntitlementGate({
      resolveOrgId: async () => 'org-1',
      assertEntitled: async () => {
        throw new Error('mongo unreachable')
      },
    })
    const out = await run(gate, '/register', { organizationId: 'org-1' })
    expect(out.next).toBe(true)
    expect((out.err as Error).message).toBe('mongo unreachable')
  })
})

describe('requests naming no organization', () => {
  it('are left to the plugin to judge', async () => {
    const gate = ssoEntitlementGate({
      resolveOrgId: async () => null,
      assertEntitled: async () => {
        throw planRefusal()
      },
    })
    const out = await run(gate, '/register', {})
    expect(out.next).toBe(true)
  })
})
