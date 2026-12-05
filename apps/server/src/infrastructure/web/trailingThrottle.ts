/**
 * Limit how often a stream of updates is sent, without losing the last one.
 *
 * The live run stream used to drop any update that came within the limit of
 * the previous send, and never sent it later. A run changes the same progress
 * object in place, so whatever was dropped stayed unseen until something else
 * happened to get through. That could be a long time: a test can take
 * minutes, and the card would show the test before it all that while.
 *
 * Here a held-back update is sent when the limit runs out. Only the newest
 * value per key is kept, so a burst still becomes one send. Lives in
 * `infrastructure/web/` beside the server's other request plumbing; nothing
 * in the codebase did this already.
 */
export interface TrailingThrottle<T> {
  /** Send now if the limit allows, otherwise send the newest value once it
   * does. `immediate` sends now regardless, and drops anything held back. */
  push(key: string, value: T, opts?: { immediate?: boolean }): void
  /** Forget a key: drop anything held back and its timing. */
  clear(key: string): void
}

export function createTrailingThrottle<T>(
  intervalMs: number,
  send: (key: string, value: T) => void,
  now: () => number = Date.now,
): TrailingThrottle<T> {
  const lastSent = new Map<string, number>()
  const held = new Map<string, { value: T; timer: ReturnType<typeof setTimeout> }>()

  const sendNow = (key: string, value: T) => {
    const pending = held.get(key)
    if (pending) {
      clearTimeout(pending.timer)
      held.delete(key)
    }
    lastSent.set(key, now())
    send(key, value)
  }

  return {
    push(key, value, opts) {
      const wait = intervalMs - (now() - (lastSent.get(key) ?? -Infinity))
      if (opts?.immediate || wait <= 0) {
        sendNow(key, value)
        return
      }
      const pending = held.get(key)
      if (pending) {
        pending.value = value
        return
      }
      const timer = setTimeout(() => {
        const latest = held.get(key)
        if (latest) sendNow(key, latest.value)
      }, wait)
      held.set(key, { value, timer })
    },
    clear(key) {
      const pending = held.get(key)
      if (pending) clearTimeout(pending.timer)
      held.delete(key)
      lastSent.delete(key)
    },
  }
}
