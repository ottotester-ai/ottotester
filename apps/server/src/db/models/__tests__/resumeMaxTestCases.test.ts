/**
 * Schema coverage for `maxTestCases` on the resume kind.
 *
 * Resume batches its generate pass — `selectResumeBatch` takes the oldest N
 * incomplete test cases and logs how many remain — and N comes from
 * `maxTestCases`. The authoring dialog's resume mode has always rendered
 * "Max test cases (this pass)" and included the value in its save payload,
 * but the resume discriminator did not declare the field, so Mongoose's
 * strict mode dropped it on write and the request builder had nothing to
 * read. Every resume pass therefore generated exactly one test case,
 * regardless of what the operator chose.
 *
 * Additive with a default of 1, which is precisely the behavior templates
 * had before the field existed — so no migration, and existing rows are
 * unchanged until someone raises the value.
 */
import { describe, it, expect } from 'vitest'
import { ResumeRunTemplate, GenerationRunTemplate } from '@server/db/models/RunTemplate.js'

const makeResume = (input: Record<string, unknown> = {}) =>
  new ResumeRunTemplate({ workspaceId: 'ws-1', name: 'R', ...input } as Record<string, unknown>)

describe('ResumeRunTemplate — maxTestCases', () => {
  it('defaults to 1, matching the pre-field behavior', () => {
    expect(makeResume().maxTestCases).toBe(1)
  })

  it('persists an operator-chosen batch size instead of dropping it', () => {
    // The regression this guards: strict mode silently discarding the field.
    expect(makeResume({ maxTestCases: 4 }).maxTestCases).toBe(4)
  })

  it('survives toObject() — the shape the request builder reads', () => {
    expect(makeResume({ maxTestCases: 6 }).toObject().maxTestCases).toBe(6)
  })

  it('keeps the generation kind unchanged', () => {
    const gen = new GenerationRunTemplate({ workspaceId: 'ws-1', name: 'G' } as Record<string, unknown>)
    expect(gen.maxTestCases).toBe(1)
    expect(new GenerationRunTemplate({ workspaceId: 'ws-1', name: 'G', maxTestCases: 3 } as Record<string, unknown>).maxTestCases).toBe(3)
  })
})
