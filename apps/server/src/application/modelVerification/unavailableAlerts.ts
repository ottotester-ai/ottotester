/**
 * Telling admins when the daily update makes an assigned model unusable.
 *
 * The price and model refresh reloads availability after each pass. This
 * wraps that reload: it notes which agents' models were usable, reloads,
 * and sends a `model.unavailable` notification for each one that is now
 * not. The page already shows the same warning when opened; this is what
 * reaches an admin before a run tries the model.
 *
 * **Only on a change.** An agent whose model was already unusable before
 * the reload is not announced again, so a model that stays unusable does
 * not notify every day.
 *
 * **Not on the first read.** Before availability has been read once in a
 * process, every model reads as usable, so a comparison would announce
 * every unusable model on each restart. The first reload only sets the
 * baseline.
 *
 * A notification that fails to send never fails the refresh.
 *
 * Layer: `application/`. It joins availability, the assigned models and
 * the notifications module.
 */
import { notifyEvent } from '@server/application/notifications/index.js'
import {
  availabilityLoaded,
  loadAvailability,
  modelAvailability,
  unavailableReasonText,
} from './availability.js'
import { listVerificationTargets } from './targets.js'

type Log = (level: 'info' | 'warn', msg: string) => void

/** Each agent's assigned model, and whether it is usable right now. */
function agentStates(): Map<string, { displayName: string; spec: string; available: boolean }> {
  const states = new Map<string, { displayName: string; spec: string; available: boolean }>()
  for (const t of listVerificationTargets()) {
    if (t.kind !== 'agent') continue
    states.set(t.agentName, {
      displayName: t.displayName,
      spec: t.modelSpec,
      available: modelAvailability(t.modelSpec).available,
    })
  }
  return states
}

/** The reload in progress or last finished. Each call waits for it, so
 * two refresh jobs finishing at once compare one after the other. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Reload availability, then notify for each agent whose model became
 * unusable. Returns the agents announced, for the caller's log and tests.
 *
 * One at a time: the price job and the supplier list jobs can finish
 * together, and two comparisons from the same starting point would each
 * announce one change. Queued, the second starts from the first's result
 * and sees nothing new.
 */
export function reloadAvailabilityAndAlert(log?: Log): Promise<string[]> {
  const run = queue.then(() => reloadAndCompare(log))
  queue = run.catch(() => undefined)
  return run
}

async function reloadAndCompare(log?: Log): Promise<string[]> {
  const baseline = availabilityLoaded()
  const before = agentStates()
  await loadAvailability()
  if (!baseline) return []

  const announced: string[] = []
  for (const [agent, now] of agentStates()) {
    const was = before.get(agent)
    // Announce only a model that was usable and now is not. A changed
    // assignment between the two reads is a person's edit, not the update.
    if (!was || !was.available || was.spec !== now.spec) continue
    const availability = modelAvailability(now.spec)
    if (availability.available) continue
    announced.push(agent)
    try {
      await notifyEvent({
        eventType: 'model.unavailable',
        severity: 'warning',
        payload: {
          agent,
          displayName: now.displayName,
          modelId: now.spec,
          reason: availability.reason,
          reasonText: unavailableReasonText(availability.reason, availability.supplier),
        },
      })
    } catch (err) {
      log?.('warn', `${agent}: the no-longer-available notice could not be sent — ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (announced.length > 0) log?.('info', `models no longer available for: ${announced.join(', ')}`)
  return announced
}
