/**
 * What the browser's Sentry SDK may collect. Sentry 11 collects every one
 * of these categories when `dataCollection` is left out, so each must stay
 * closed. The server holds the same list in its own error tracking.
 */
import { describe, it, expect } from 'vitest'

import { SENTRY_DATA_COLLECTION as c } from '../errorTracking'

describe('what Sentry is allowed to collect', () => {
  it('keeps every personal and payload category closed', () => {
    expect(c.userInfo).toBe(false)
    expect(c.cookies).toBe(false)
    expect(c.httpBodies).toEqual([])
    expect(c.genAI).toEqual({ inputs: false, outputs: false })
    expect(c.mcp).toEqual({ inputs: false, outputs: false })
    expect(c.databaseQueryData).toBe(false)
    expect(c.queues).toBe(false)
    expect(c.graphQL).toEqual({ document: false, variables: false })
    expect(c.httpHeaders.request.deny).toContain('-ip')
    expect(c.urlQueryParams.deny).toContain('forwarded')
  })
})
