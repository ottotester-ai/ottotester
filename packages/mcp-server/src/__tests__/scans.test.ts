/**
 * Rescanning a variant: the tool starts a scan and answers at once, and
 * the status tool reads it. What comes back is named field by field, and
 * free text from a scan or its failure is cleaned (`cleanText`).
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { fakeApi, TOKEN, VARIANT, WORKSPACE } from './fakeApi.js'

const { routes, sent, call, connect, reset } = fakeApi()
const variantPath = `/api/workspaces/${WORKSPACE}/variants/${VARIANT}`

beforeEach(reset)

describe('rescan_variant', () => {
  it('starts a scan and answers at once with its id', async () => {
    routes[`POST ${variantPath}/scans`] = () => ({ status: 202, body: { scanId: 'scan-1', state: 'running' } })
    const { isError, data } = await call('rescan_variant', { workspaceId: WORKSPACE, variantId: VARIANT })
    expect(isError).toBe(false)
    expect(data).toEqual({ scanId: 'scan-1', state: 'running' })
    expect(sent.map(s => `${s.method} ${s.path}`)).toEqual([`POST ${variantPath}/scans`])
  })

  it('says when the scan was already running', async () => {
    routes[`POST ${variantPath}/scans`] = () => ({ body: { scanId: 'scan-0', state: 'running', alreadyRunning: true } })
    const { data } = await call('rescan_variant', { workspaceId: WORKSPACE, variantId: VARIANT })
    expect(data).toEqual({ scanId: 'scan-0', state: 'running', alreadyRunning: true })
  })

  it("passes on a reviewer's refusal", async () => {
    routes[`POST ${variantPath}/scans`] = () => ({
      status: 403,
      body: { error: "Workspace role 'reviewer' cannot perform 'variants.write'" },
    })
    const { isError, text } = await call('rescan_variant', { workspaceId: WORKSPACE, variantId: VARIANT })
    expect(isError).toBe(true)
    expect(text).toBe("Workspace role 'reviewer' cannot perform 'variants.write'")
  })

  it('says it spends AI credits, and is not marked safe to repeat', async () => {
    const { tools } = await (await connect()).listTools()
    const tool = tools.find(t => t.name === 'rescan_variant')
    expect(tool?.description).toMatch(/spends AI credits/)
    // A second call after a scan ends starts, and pays for, another.
    expect(tool?.annotations?.idempotentHint).toBe(false)
  })
})

describe('get_scan_status', () => {
  const args = { workspaceId: WORKSPACE, variantId: VARIANT, scanId: 'scan-1' }

  it('shows a running scan without reading what it found', async () => {
    routes[`GET ${variantPath}/scans/scan-1`] = () => ({
      body: { scanId: 'scan-1', state: 'running', startedAt: '2026-11-15T10:00:00.000Z' },
    })
    const { data } = await call('get_scan_status', args)
    expect(data).toEqual({ scanId: 'scan-1', state: 'running', startedAt: '2026-11-15T10:00:00.000Z' })
    expect(sent).toHaveLength(1)
  })

  it('once done, names what the scan found, from the same reply, cleaned, and nothing else', async () => {
    routes[`GET ${variantPath}/scans/scan-1`] = () => ({
      body: {
        scanId: 'scan-1',
        state: 'done',
        startedAt: '2026-11-15T10:00:00.000Z',
        finishedAt: '2026-11-15T10:01:00.000Z',
        found: {
          applicationSummary: `A shop. Admin login password=hunter2 and token ${TOKEN}`,
          applicationDomain: 'retail',
          applicationUsageContext: 'Shoppers check out at https://pay.example.com/cb?session=secretSession',
          authRequired: true,
          scanLimited: false,
          // Not a field the tool names, so it never goes out.
          authCandidates: [{ url: 'https://idp.example.com/login?client_secret=abc', source: 'redirect' }],
          startedBy: 'u-1',
          scannedAt: '2026-11-15T10:01:00.000Z',
        },
      },
    })
    const { data, text } = await call('get_scan_status', args)
    expect(sent).toHaveLength(1)
    expect(data).toEqual({
      scanId: 'scan-1',
      state: 'done',
      startedAt: '2026-11-15T10:00:00.000Z',
      finishedAt: '2026-11-15T10:01:00.000Z',
      found: {
        summary: 'A shop. Admin login password=[redacted] and token [redacted]',
        domain: 'retail',
        howItIsUsed: 'Shoppers check out at https://pay.example.com/cb?session=[redacted]',
        needsSignIn: true,
        // Said either way, so the agent can tell a full page from an unknown.
        pageWasLimited: false,
        scannedAt: '2026-11-15T10:01:00.000Z',
      },
    })
    for (const leak of ['hunter2', TOKEN, 'secretSession', 'client_secret', 'idp.example.com', 'u-1']) {
      expect(text).not.toContain(leak)
    }
  })

  it('shows a failed scan with its message, cleaned', async () => {
    routes[`GET ${variantPath}/scans/scan-1`] = () => ({
      body: {
        scanId: 'scan-1',
        state: 'failed',
        startedAt: '2026-11-15T10:00:00.000Z',
        finishedAt: '2026-11-15T10:00:05.000Z',
        error: `Scan failed at https://x.example.com/?key=leakedKey with Bearer ${TOKEN}`,
      },
    })
    const { data, text } = await call('get_scan_status', args)
    expect(data.state).toBe('failed')
    expect(data.failure).toBeDefined()
    expect(text).not.toContain('leakedKey')
    expect(text).not.toContain(TOKEN)
    expect(sent).toHaveLength(1)
  })

  it("passes on the API's answer for an id that isn't the latest scan", async () => {
    routes[`GET ${variantPath}/scans/scan-1`] = () => ({
      status: 404,
      body: { error: "OttoTester can't find that scan. Only a variant's latest scan can be read." },
    })
    const { isError, text } = await call('get_scan_status', args)
    expect(isError).toBe(true)
    expect(text).toBe("OttoTester can't find that scan. Only a variant's latest scan can be read.")
  })
})
