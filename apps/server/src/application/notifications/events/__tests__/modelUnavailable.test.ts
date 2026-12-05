/**
 * The words of the `model.unavailable` notification: the Assignments
 * page's own warning, so the bell and the page say the same thing.
 */
import { describe, it, expect } from 'vitest'
import { modelUnavailableText } from '../model.unavailable.js'
import { getRenderer } from '../index.js'

describe('the model no longer available notification', () => {
  it('names the agent, the model and why, and links to Assignments', () => {
    const row = {
      payload: {
        displayName: 'Generator',
        modelId: 'openrouter:z-ai/glm-4.7-flash',
        reasonText: "OttoTester has no price for this model, so it isn't offered.",
      },
    }
    const out = getRenderer('model.unavailable')(row as never)
    expect(out.title).toBe("The generator's model is no longer available")
    expect(out.body).toBe(
      "openrouter:z-ai/glm-4.7-flash: OttoTester has no price for this model, so it isn't offered. The generator won't run until you pick another model.",
    )
    expect(out.deepLinkPath).toBe('/admin/models/assignment')
  })

  it('still reads plainly with nothing in the payload', () => {
    expect(modelUnavailableText({})).toEqual({
      title: "An agent's model is no longer available",
      body: "That agent won't run until you pick another model.",
    })
  })
})
