/**
 * Unit tests for scanner Tavily web-search escalation.
 *
 * Contract: when the first LLM call returns empty applicationSummary
 * AND empty applicationDomain AND a search provider is configured,
 * scanner fires one search and re-runs Call 1 with the snippets as
 * grounding. In every other case, no search fires.
 *
 * The scanner routes through `callLlm` instead of OpenAI's SDK
 * directly. Tests mock `callLlm` and queue tool-call shaped responses
 * (one `submitScan` per Call 1 / its retry, one `submitContext` per
 * Call 2) — matching the forced-tool migration shape.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock `callLlm` BEFORE importing the scanner. Per the auto-memory
// note on Vitest mocking AI SDK ESM exports: `vi.spyOn` fails on ESM
// namespaces, so we mock the module factory-style at file scope.
// `vi.mock` factories are hoisted above any `const` declarations, so
// defining `callLlmMock` via plain `const` would TDZ when the factory
// runs first. `vi.hoisted` is the supported escape hatch — same shape
// used in `domain/hints/__tests__/extractor.test.ts`.
const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

const download = vi.hoisted(() => ({ fetchRemoteDocument: vi.fn() }))
vi.mock('@server/infrastructure/urlFetch/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/urlFetch/index.js')>()),
  fetchRemoteDocument: download.fetchRemoteDocument,
}))

import { scanVariantUrl } from '@server/application/agents/scanner.js'
import { answerEveryDownload } from './_scanDownload.js'
import {
  _resetSearchProviderForTest,
  type SearchProvider,
} from '@server/infrastructure/search/searchProvider.js'

// Stand in for the scan's download so the scanner doesn't actually touch
// the network for the page step (`_scanDownload.ts`). We don't care about the HTML beyond letting
// the regex detection paths run; the LLM-call helpers are what we
// exercise via the `callLlm` mock.
const STUB_HTML = '<html><head><title>test</title></head><body>some text</body></html>'

/** Build a `callLlm` mock that returns queued tool-call responses in
 * order. Each item is either:
 *   - `{ tool: 'submitScan', applicationSummary, applicationDomain }`
 *   - `{ tool: 'submitContext', applicationUsageContext }`
 * matching the forced-tool name + args shape the scanner reads. */
type QueuedResponse =
  | { tool: 'submitScan'; applicationSummary: string; applicationDomain: string }
  | { tool: 'submitContext'; applicationUsageContext: string }

function queueResponses(responses: QueuedResponse[]) {
  let i = 0
  hoisted.callLlmMock.mockImplementation(async () => {
    const r = responses[i++]
    if (!r) return { toolCalls: [], text: '', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
    if (r.tool === 'submitScan') {
      return {
        toolCalls: [{ toolName: 'submitScan', args: { applicationSummary: r.applicationSummary, applicationDomain: r.applicationDomain } }],
        text: '',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      }
    }
    return {
      toolCalls: [{ toolName: 'submitContext', args: { applicationUsageContext: r.applicationUsageContext } }],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    }
  })
}

beforeEach(() => {
  answerEveryDownload(download.fetchRemoteDocument, { html: STUB_HTML })
  hoisted.callLlmMock.mockReset()
})

afterEach(() => {
  _resetSearchProviderForTest(undefined)
})

function makeSearchProvider(results: { title: string; url: string; snippet: string }[]): SearchProvider {
  return { name: 'mock', search: vi.fn().mockResolvedValue(results) }
}

describe('scanVariantUrl — search escalation', () => {
  it('does NOT fire search when Call 1 returns content', async () => {
    queueResponses([
      { tool: 'submitScan', applicationSummary: 'A test app.', applicationDomain: 'testing' },
      { tool: 'submitContext', applicationUsageContext: 'Stakeholders: testers. Risk: bugs slip through.' },
    ])
    const provider = makeSearchProvider([{ title: 't', url: 'u', snippet: 's' }])
    _resetSearchProviderForTest(provider)

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    expect(result.applicationSummary).toBe('A test app.')
    expect(result.applicationDomain).toBe('testing')
    expect(provider.search).not.toHaveBeenCalled()
  })

  it('does NOT fire search when no provider is configured (key absent)', async () => {
    queueResponses([
      { tool: 'submitScan', applicationSummary: '', applicationDomain: '' },
    ])
    _resetSearchProviderForTest(null)

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    expect(result.applicationSummary).toBe('')
    expect(result.applicationDomain).toBe('')
    // Single LLM call only — no retry, no usage-context (because Call 1 was empty).
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })

  it('fires search and re-runs Call 1 when both fields are empty AND provider is configured', async () => {
    queueResponses([
      // Call 1 — empty
      { tool: 'submitScan', applicationSummary: '', applicationDomain: '' },
      // Call 1 retry — populated after search
      { tool: 'submitScan', applicationSummary: 'Federal grants portal.', applicationDomain: 'grant management system' },
      // Call 2 — usage context
      { tool: 'submitContext', applicationUsageContext: 'Federal program managers and applicants rely on visibility into deadlines and award status.' },
    ])
    const provider = makeSearchProvider([
      { title: 'Grants.gov', url: 'https://www.grants.gov', snippet: 'Federal grant applications' },
    ])
    _resetSearchProviderForTest(provider)

    const result = await scanVariantUrl('https://simpler.grants.gov/', { billing: { orgId: 'org-test' } })

    expect(provider.search).toHaveBeenCalledTimes(1)
    expect((provider.search as any).mock.calls[0][0]).toContain('simpler.grants.gov')
    expect(result.applicationSummary).toBe('Federal grants portal.')
    expect(result.applicationDomain).toBe('grant management system')
    expect(result.applicationUsageContext).toContain('program managers')
  })

  it('falls through gracefully when search returns zero results', async () => {
    queueResponses([
      { tool: 'submitScan', applicationSummary: '', applicationDomain: '' },
    ])
    const provider = makeSearchProvider([])
    _resetSearchProviderForTest(provider)

    const result = await scanVariantUrl('https://obscure-internal-app.example/', { billing: { orgId: 'org-test' } })

    expect(provider.search).toHaveBeenCalledTimes(1)
    // No retry call because there were no results to feed in.
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    expect(result.applicationSummary).toBe('')
    expect(result.applicationDomain).toBe('')
  })

  it('does NOT fire search when scan is login-walled', async () => {
    // Login-wall short-circuits the whole LLM/search escalation block —
    // we never see Call 1, so we never trigger the empty-fields branch.
    // Answer with a login-wall-shaped page (two auth fields + minimal
    // content).
    answerEveryDownload(download.fetchRemoteDocument, {
      html: `<html><body>
        <input type="email" name="email" />
        <input type="password" name="password" />
      </body></html>`,
    })
    const provider = makeSearchProvider([{ title: 't', url: 'u', snippet: 's' }])
    _resetSearchProviderForTest(provider)

    const result = await scanVariantUrl('https://walled.example/', { billing: { orgId: 'org-test' } })

    expect(result.scanLimited).toBe(true)
    expect(provider.search).not.toHaveBeenCalled()
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })
})
