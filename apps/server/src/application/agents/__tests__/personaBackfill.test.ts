/**
 * Unit test for the lazy application-context backfill helper
 * (`inferUsageContextFromScan`).
 *
 * Contract under the two-call scanner shape: backfill skips Call 1
 * (`{applicationSummary, applicationDomain}` already live on the
 * cached scan) and runs only Call 2 (usage-context). Call 2 goes
 * through `callLlm` with a forced `submitContext` tool, so
 * tests mock the wrapper instead of the OpenAI SDK. `applicationDomain`
 * is a pass-through of the scan's existing `applicationDomain`, not
 * an LLM output.
 *
 * LLM failure is non-fatal — caller proceeds with the generic-opener
 * fallback. Login-walled scans and scans without `applicationSummary`
 * short-circuit before any LLM call.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock `callLlm` BEFORE importing the scanner. Per the auto-memory
// note on Vitest mocking AI SDK ESM exports: `vi.spyOn` fails on ESM
// namespaces, so we mock the module factory-style at file scope.
// `vi.hoisted` is required so the mock function exists when the
// (also-hoisted) `vi.mock` factory runs — same pattern as
// `domain/hints/__tests__/extractor.test.ts`.
const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

import { inferUsageContextFromScan } from '@server/application/agents/scanner.js'
import type { IScanResult } from '@server/domain/variants/index.js'

const FIXTURE_URL = 'https://tmsearch.uspto.gov/search'

const SCAN_FIXTURE: IScanResult = {
  applicationSummary: 'Trademark search system for clearance and registration verification.',
  scanLimited: false,
  authRequired: false,
  authFields: [],
  renderingType: 'server-rendered',
  framework: 'Next.js',
  applicationDomain: 'trademark clearance search',
  scannedAt: new Date(),
}

/** Configure the `callLlm` mock to return a `submitContext` tool call
 * carrying the supplied prose. Matches the forced-tool shape the
 * scanner reads via `result.toolCalls.find(...).args`. */
function mockUsageContextResponse(applicationUsageContext: string) {
  hoisted.callLlmMock.mockResolvedValue({
    toolCalls: [{ toolName: 'submitContext', args: { applicationUsageContext } }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  })
}

function mockFailingCall() {
  hoisted.callLlmMock.mockRejectedValue(new Error('LLM down'))
}

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
})

describe('inferUsageContextFromScan (lazy backfill, two-call shape)', () => {
  it('returns scan.applicationDomain + LLM usage-context on a successful call', async () => {
    mockUsageContextResponse('Users include trademark attorneys, IP paralegals, and applicants. They value comprehensive prior-mark coverage and accurate owner attribution.')
    const result = await inferUsageContextFromScan(SCAN_FIXTURE, FIXTURE_URL, { orgId: 'org-test' })
    expect(result.applicationDomain).toBe('trademark clearance search')
    expect(result.applicationUsageContext).toContain('trademark attorneys')
  })

  it('strips markdown fences from usage-context output', async () => {
    // Defensive: prompt forbids markdown, but models occasionally
    // wrap output in fences anyway (even inside a tool arg). Helper
    // must strip them.
    mockUsageContextResponse('```\nQA leads validating trademark clearance results.\n```')
    const result = await inferUsageContextFromScan(SCAN_FIXTURE, FIXTURE_URL, { orgId: 'org-test' })
    expect(result.applicationUsageContext).toBe('QA leads validating trademark clearance results.')
    expect(result.applicationUsageContext).not.toContain('```')
  })

  it('returns empty fields on LLM failure (caller proceeds with fallback)', async () => {
    mockFailingCall()
    const result = await inferUsageContextFromScan(SCAN_FIXTURE, FIXTURE_URL, { orgId: 'org-test' })
    expect(result).toEqual({ applicationDomain: SCAN_FIXTURE.applicationDomain, applicationUsageContext: '' })
  })

  it('returns empty usage-context on empty model response', async () => {
    // An empty tool-arg string collapses to an empty usage-context,
    // preserving the generic-opener fallback contract.
    mockUsageContextResponse('')
    const result = await inferUsageContextFromScan(SCAN_FIXTURE, FIXTURE_URL, { orgId: 'org-test' })
    expect(result).toEqual({ applicationDomain: SCAN_FIXTURE.applicationDomain, applicationUsageContext: '' })
  })

  it('skips the LLM call when the scan is login-walled', async () => {
    mockUsageContextResponse('should not be returned')
    const limitedScan: IScanResult = { ...SCAN_FIXTURE, scanLimited: true, applicationSummary: '' }
    const result = await inferUsageContextFromScan(limitedScan, FIXTURE_URL, { orgId: 'org-test' })
    expect(result).toEqual({ applicationDomain: '', applicationUsageContext: '' })
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('skips the LLM call when the scan has no applicationSummary', async () => {
    mockUsageContextResponse('should not be returned')
    const emptyScan: IScanResult = { ...SCAN_FIXTURE, applicationSummary: '' }
    const result = await inferUsageContextFromScan(emptyScan, FIXTURE_URL, { orgId: 'org-test' })
    expect(result).toEqual({ applicationDomain: '', applicationUsageContext: '' })
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('caps oversized usage-context output at 500 chars', async () => {
    // Helper hard-caps at 500 to bound prompt size for downstream
    // agents that inject the context. No periods → falls through to
    // hard slice (last-sentence backoff only kicks in when there's a
    // period in the latter half).
    const longText = 'y'.repeat(2000)
    mockUsageContextResponse(longText)
    const result = await inferUsageContextFromScan(SCAN_FIXTURE, FIXTURE_URL, { orgId: 'org-test' })
    expect(result.applicationUsageContext.length).toBeLessThanOrEqual(500)
    // applicationDomain is a pass-through of the scan's existing
    // applicationDomain — never mutated by Call 2.
    expect(result.applicationDomain).toBe(SCAN_FIXTURE.applicationDomain)
  })

  it('truncates oversized usage-context at the last sentence boundary, not mid-word', async () => {
    // Real-world case: model produces ~520 chars with periods mid-text.
    // Helper should back off to the last period so the context ends
    // cleanly instead of mid-word like "...probing for omissio".
    const sentence = 'Stakeholders rely on this for high-stakes decisions.'  // 52 chars
    // Build something definitely > 500 chars with periods scattered
    const longText = `${sentence} `.repeat(11) + 'tail without period that exceeds the cap and should be discarded wholesale to keep the prose clean'
    expect(longText.length).toBeGreaterThan(500)
    mockUsageContextResponse(longText)
    const result = await inferUsageContextFromScan(SCAN_FIXTURE, FIXTURE_URL, { orgId: 'org-test' })
    expect(result.applicationUsageContext.length).toBeLessThanOrEqual(500)
    expect(result.applicationUsageContext.endsWith('.')).toBe(true)
    // No mid-word fragment from the trailing tail
    expect(result.applicationUsageContext).not.toContain('discarded wholesale')
  })
})
