/**
 * Telling admins when the daily update makes an assigned model unusable
 * (criterion 8 of the slice).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const notifyEvent = vi.fn()
vi.mock('@server/application/notifications/index.js', () => ({
  notifyEvent: (...a: unknown[]) => notifyEvent(...a),
}))

let loaded = false
let unusableNow = new Set<string>()
let unusableAfterReload = new Set<string>()
vi.mock('../availability.js', () => ({
  availabilityLoaded: () => loaded,
  loadAvailability: async () => {
    loaded = true
    unusableNow = unusableAfterReload
  },
  modelAvailability: (spec: string) =>
    unusableNow.has(spec) ? { available: false, reason: 'noPrice', supplier: 'openrouter' } : { available: true },
  unavailableReasonText: () => "OttoTester has no price for this model, so it isn't offered.",
}))
vi.mock('../targets.js', () => ({
  listVerificationTargets: () => [
    { kind: 'agent', agentName: 'generator', displayName: 'Generator', modelSpec: 'openrouter:z-ai/glm-4.7-flash' },
    { kind: 'agent', agentName: 'planner', displayName: 'Planner', modelSpec: 'openrouter:openai/gpt-5.6-luna' },
    { kind: 'embedding', targetId: 'embedding' },
  ],
}))

const { reloadAvailabilityAndAlert } = await import('../unavailableAlerts.js')

beforeEach(() => {
  vi.clearAllMocks()
  loaded = true
  unusableNow = new Set()
  unusableAfterReload = new Set()
})

describe('after the daily update reloads availability', () => {
  it('notifies once for an agent whose model just became unusable', async () => {
    unusableAfterReload = new Set(['openrouter:z-ai/glm-4.7-flash'])
    expect(await reloadAvailabilityAndAlert()).toEqual(['generator'])
    expect(notifyEvent).toHaveBeenCalledTimes(1)
    expect(notifyEvent.mock.calls[0]![0]).toMatchObject({
      eventType: 'model.unavailable',
      payload: {
        displayName: 'Generator',
        modelId: 'openrouter:z-ai/glm-4.7-flash',
        reasonText: "OttoTester has no price for this model, so it isn't offered.",
      },
    })
  })

  it('does not announce a model that was already unusable', async () => {
    unusableNow = new Set(['openrouter:z-ai/glm-4.7-flash'])
    unusableAfterReload = new Set(['openrouter:z-ai/glm-4.7-flash'])
    expect(await reloadAvailabilityAndAlert()).toEqual([])
    expect(notifyEvent).not.toHaveBeenCalled()
  })

  it('only sets the baseline on the first read after a restart', async () => {
    loaded = false
    unusableAfterReload = new Set(['openrouter:z-ai/glm-4.7-flash'])
    expect(await reloadAvailabilityAndAlert()).toEqual([])
    expect(notifyEvent).not.toHaveBeenCalled()
  })

  it('keeps going when a notification cannot be sent', async () => {
    notifyEvent.mockRejectedValueOnce(new Error('mail down'))
    unusableAfterReload = new Set(['openrouter:z-ai/glm-4.7-flash', 'openrouter:openai/gpt-5.6-luna'])
    const log = vi.fn()
    expect(await reloadAvailabilityAndAlert(log)).toEqual(['generator', 'planner'])
    expect(notifyEvent).toHaveBeenCalledTimes(2)
  })

  it('announces a change once when two refreshes finish together', async () => {
    // The price job and a supplier list job can finish at the same time.
    unusableAfterReload = new Set(['openrouter:z-ai/glm-4.7-flash'])
    const [a, b] = await Promise.all([reloadAvailabilityAndAlert(), reloadAvailabilityAndAlert()])
    expect([...a, ...b]).toEqual(['generator'])
    expect(notifyEvent).toHaveBeenCalledTimes(1)
  })
})
