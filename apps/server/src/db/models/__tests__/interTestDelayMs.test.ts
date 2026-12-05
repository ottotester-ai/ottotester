/**
 * Schema-default tests for the between-tests pause.
 *
 * `interTestDelayMs` lives on the RunTemplate BASE schema, so all three
 * kinds (replay / generation / resume) inherit it identically. Default 0
 * (no pause) — additive, so a doc that predates the field reads back as 0
 * on the hydrated path and `undefined` on a lean read (downstream
 * coalesces to 0). No Mongo migration needed.
 */
import { describe, it, expect } from 'vitest'
import {
  ReplayRunTemplate,
  GenerationRunTemplate,
  ResumeRunTemplate,
} from '@server/db/models/RunTemplate.js'

const KINDS = [
  ['ReplayRunTemplate', ReplayRunTemplate, { variantId: 'v-1' }],
  ['GenerationRunTemplate', GenerationRunTemplate, {}],
  ['ResumeRunTemplate', ResumeRunTemplate, {}],
] as const

describe('RunTemplate — interTestDelayMs schema default', () => {
  for (const [label, Model, extra] of KINDS) {
    describe(label, () => {
      const make = (input: Record<string, unknown> = {}) =>
        new Model({ workspaceId: 'ws-1', name: 'T', ...extra, ...input } as Record<string, unknown>)

      it('defaults interTestDelayMs to 0 when omitted', () => {
        expect(make().interTestDelayMs).toBe(0)
      })

      it('preserves an explicit value', () => {
        expect(make({ interTestDelayMs: 3000 }).interTestDelayMs).toBe(3000)
      })
    })
  }

  it('a lean-style raw doc lacking the field reads as undefined (coalesce to 0 downstream)', () => {
    const raw = { _id: 't', kind: 'replay', name: 'L', workspaceId: 'ws-1' } as Record<string, unknown>
    expect(raw.interTestDelayMs).toBeUndefined()
    expect((raw.interTestDelayMs as number | undefined) ?? 0).toBe(0)
  })
})

describe('RunTemplate — slowMotionMs schema', () => {
  for (const [label, Model, extra] of KINDS) {
    describe(label, () => {
      const make = (input: Record<string, unknown> = {}) =>
        new Model({ workspaceId: 'ws-1', name: 'T', ...extra, ...input } as Record<string, unknown>)

      it('has NO schema default — slow-motion is opt-in per template; unset stays undefined', () => {
        // resolveSlowMotionMs treats > 0 as set and 0 / undefined as "no
        // slow-motion"; a schema default would be pointless noise since the
        // field is purely the operator's per-template choice.
        expect(make().slowMotionMs).toBeUndefined()
      })

      it('preserves an explicit value', () => {
        expect(make({ slowMotionMs: 250 }).slowMotionMs).toBe(250)
      })
    })
  }
})
