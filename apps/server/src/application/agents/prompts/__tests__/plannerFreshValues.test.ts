/**
 * The planner's guidance on "new value each run" names.
 *
 * A test that creates or renames a named thing must not collide with
 * what an earlier run left in the app, and a test must not lean on a
 * thing another test made. The planner's instructions and both copies
 * of the flag's tool description say so; these pin the wording that
 * carries it.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { buildPlannerSystemPrompt } from '@server/application/agents/prompts/planner.js'
import { plannedDataFieldSchema } from '@server/db/models/plannedDataField.js'
import { getPlannerDoneTool } from '@server/application/mcp/tools/done.planner.js'

describe('planner guidance on new-each-run names', () => {
  let prompt = ''
  beforeAll(async () => {
    prompt = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it("names a rename's new name, and keeps a lookup value fixed", () => {
    expect(prompt).toContain('or the new name you give a thing when you rename it')
    expect(prompt).toContain('a search term for an existing record')
  })

  it('says a test must not rely on something another test creates', () => {
    expect(prompt).toContain('Never rely on something another test creates or leaves behind')
    expect(prompt).toContain('create it in this test\'s own steps with a `freshPerRun` name, or require the label of the test that makes it')
  })

  it("carries the rename in the planner tool's own descriptions of the flag", () => {
    const zodText = plannedDataFieldSchema.shape.freshPerRun.description ?? ''
    expect(zodText).toContain('or the new name you give a thing when you rename it')
    expect(JSON.stringify(getPlannerDoneTool())).toContain('or the new name you give a thing when you rename it')
  })
})
