/**
 * The trace fields a finished run saves: its trace id and the tool that
 * got the trace, both or neither. A trace id saved without its tool would
 * link to whatever tool is on later; a tool without a trace id has
 * nothing to link to. The tool is read for the run's own trace
 * (`toolIdOf`), so a settings change after the top span ended does not
 * move the run's link.
 */
import { describe, it, expect } from 'vitest'
import { traceRefFor } from '../orchestrator.js'
import type { TraceHandle } from '@server/infrastructure/observability/index.js'

const handle = {} as TraceHandle

describe('traceRefFor', () => {
  it('saves the trace id with the tool that got it', () => {
    const provider = { traceIdOf: () => '0af7651916cd43dd8448eb211c80319c', toolIdOf: () => 'langfuse' }
    expect(traceRefFor(provider, handle)).toEqual({
      phoenixTraceId: '0af7651916cd43dd8448eb211c80319c',
      traceTool: 'langfuse',
    })
  })

  it('asks for the tool of this run\'s trace', () => {
    const asked: Array<TraceHandle | null> = []
    traceRefFor({ traceIdOf: () => 'abc', toolIdOf: (h) => { asked.push(h); return 'phoenix' } }, handle)
    expect(asked).toEqual([handle])
  })

  it('saves neither when tracing was off for the run', () => {
    expect(traceRefFor({ traceIdOf: () => null, toolIdOf: () => null }, null)).toEqual({})
  })

  it('saves neither when either half is missing', () => {
    expect(traceRefFor({ traceIdOf: () => null, toolIdOf: () => 'phoenix' }, handle)).toEqual({})
    expect(traceRefFor({ traceIdOf: () => 'abc', toolIdOf: () => null }, handle)).toEqual({})
  })
})
