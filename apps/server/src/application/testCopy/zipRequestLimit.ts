/**
 * How many zip requests one server works on at once: importing tests and
 * adding existing tests, preview, save and the check on drop alike.
 *
 * Each of those reads the whole upload into memory and then unpacks it
 * into memory. Each is capped in size, but a few large ones at once could
 * still use up the server's memory and stop it for every workspace. So at
 * most {@link ZIP_REQUESTS_AT_ONCE} are worked on at a time, across
 * workspaces, and the rest wait in the order they came. A request is let
 * in before its upload is read, so a waiting one holds no upload.
 *
 * A waiting request leaves the line after {@link ZIP_WAIT_MS}, or when its
 * client goes away, and then never runs. A full line answers busy at once.
 * The count is per server process, because it is this machine's memory
 * being protected.
 *
 * Lives in `application/` beside the import code it serves; no module owned
 * request admission before. The scheduler's `runWithConcurrency` runs a
 * fixed list, with no line or deadline, so it doesn't fit callers that
 * arrive over time. HTTP wiring stays in the routes.
 */

export const ZIP_REQUESTS_AT_ONCE = 2
export const ZIP_WAIT_MS = 60_000
/** How many may wait. More than this, and a request is answered busy at
 * once rather than holding a connection open for a minute. */
export const ZIP_MAX_WAITING = 20
export const ZIP_BUSY_MESSAGE = 'OttoTester is busy with other imports. Try again in a minute.'

/** No turn came: the line was full, or the wait ran out. Nothing ran. */
export class ZipBusyError extends Error {
  constructor() {
    super(ZIP_BUSY_MESSAGE)
    this.name = 'ZipBusyError'
  }
}

/** The client went away while waiting. Nothing ran, and nobody is left to
 * answer. */
export class ZipRequestGoneError extends Error {
  constructor() {
    super('The request was closed while it waited for its turn.')
    this.name = 'ZipRequestGoneError'
  }
}

let working = 0
const line: Array<{ admit: () => void }> = []

/** Hand a freed turn to the next one waiting, or put it back. */
function freeTurn(): void {
  const next = line.shift()
  if (next) next.admit()
  else working--
}

/**
 * Wait for a turn. Resolves with the function that gives it back, which
 * the caller runs once its work has ended, errors included; calling it
 * again does nothing. Rejects with {@link ZipBusyError} when the line is
 * full or `waitMs` passes, and with {@link ZipRequestGoneError} when
 * `signal` aborts first.
 *
 * A turn given back goes straight to the next one waiting, so `working`
 * counts it throughout and a newcomer can't slip in between.
 */
export function takeZipTurn(signal?: AbortSignal, waitMs = ZIP_WAIT_MS): Promise<() => void> {
  const giveBack = () => {
    let given = false
    return () => {
      if (given) return
      given = true
      freeTurn()
    }
  }
  if (signal?.aborted) return Promise.reject(new ZipRequestGoneError())
  if (working < ZIP_REQUESTS_AT_ONCE) {
    working++
    return Promise.resolve(giveBack())
  }
  if (line.length >= ZIP_MAX_WAITING) return Promise.reject(new ZipBusyError())

  return new Promise((resolve, reject) => {
    const leave = (err: Error) => {
      const at = line.indexOf(entry)
      if (at >= 0) line.splice(at, 1)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    }
    const onAbort = () => leave(new ZipRequestGoneError())
    const entry = {
      admit: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(giveBack())
      },
    }
    const timer = setTimeout(() => leave(new ZipBusyError()), waitMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    line.push(entry)
  })
}
