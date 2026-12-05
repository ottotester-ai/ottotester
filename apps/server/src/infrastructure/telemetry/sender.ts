/**
 * The call that carries a record to the pool, and the local record of
 * what left.
 *
 * **Layer: `infrastructure/`.** It is an HTTP client and a log file, and
 * any project would have both under a different name. It knows nothing
 * about the outbox: it takes a record, tries to deliver it, and says what
 * happened. Mapping that answer onto the queue's state machine is the
 * application layer's job, which is why `DispatchOutcome` does not appear
 * in this file.
 *
 * **No credential, and none is coming.** Contributing needs no account,
 * which is the reason the pool can grow from self-hosted installs at
 * all. There is nothing here to authenticate with.
 *
 * **The timeout is the point, not a detail.** A telemetry outage must
 * leave a run untouched, verified separately with the
 * receiver refusing connections and with it hanging. A refused connection
 * fails immediately and is easy; a receiver that accepts a socket and
 * never answers is the one that hangs a process forever if nothing bounds
 * it. Both land on the same branch here because of the abort signal.
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import * as path from 'node:path'
// `getStateDir` lives under `git/` because the per-app repos were the
// first thing to need a durable directory. It is the general answer to
// "where does this install keep state that outlives a container", and
// reading OTTOTESTER_STATE_DIR again here would be a second source of
// truth for one env var.
import { getStateDir } from '@server/infrastructure/git/stateLayout.js'
import type { RunRecord } from '@server/domain/telemetry/runRecord.js'
import type { ProposalRecord } from '@server/domain/telemetry/proposalRecord.js'
import { accountServiceUrl, withoutRetiredDomain } from '@server/infrastructure/accounts/index.js'
import { isPass, savePass } from './pass.js'

/** Where records are sent. An optional override, so a self-hoster can
 * point it at their own collector and a test at a local server. Unset, it
 * follows the account service's address (see {@link telemetryUrl}). */
export const TELEMETRY_URL_SETTING = 'TELEMETRY_URL'

/** The two kinds of record, and the receiver's path for each. */
export type RecordKind = 'run' | 'proposal'
const RECORD_PATHS: Record<RecordKind, string> = {
  run: '/v1/run-records',
  proposal: '/v1/proposal-records',
}

type AnyRecord = RunRecord | ProposalRecord

/** Prints what would be sent and sends nothing. */
export const TELEMETRY_DRY_RUN_SETTING = 'TELEMETRY_DRY_RUN'

/**
 * How long a delivery may take before it is abandoned.
 *
 * Longer than the webhook channel's five seconds, because nothing is
 * waiting on this: the run finished before the row was queued. Short
 * enough that a hanging receiver cannot hold a dispatcher slot for the
 * whole lease.
 */
const SEND_TIMEOUT_MS = 10_000

/** The log rotates at this size, keeping one previous file. A record is
 * a couple of kilobytes, so this is months of ordinary use, and the cap
 * exists so an install that runs for years does not fill a disk with a
 * file nobody trims. */
const LOG_ROTATE_BYTES = 8 * 1024 * 1024

/**
 * What the far end said, in terms this engine can act on.
 *
 * `refused` and `retry` are kept apart on purpose. A refusal
 * is a disagreement about the shape of the record: the same bytes sent
 * again get the same answer, so retrying is not a fix, it is a loop. A
 * retry is anything that might be different in a minute.
 */
export type SendResult =
  | { kind: 'accepted' }
  | { kind: 'refused'; status: number; reason: string }
  | { kind: 'retry'; reason: string; retryAfterSeconds?: number }
  | { kind: 'dry-run' }

/**
 * Where a record goes: `TELEMETRY_URL` when set, otherwise the route for
 * its kind under the account service's address.
 *
 * Derived rather than given its own default host. A second hard-coded host
 * is what went stale last time, and deriving it means an install pointed at
 * another OttoCloud sends its records there too, with nothing else to set.
 *
 * A set `TELEMETRY_URL` is a complete address and receives both kinds. It
 * is not treated as a base to add a path to: a collector already pointed
 * at a full address would then stop receiving anything.
 */
export function telemetryUrl(env: NodeJS.ProcessEnv = process.env, kind: RecordKind = 'run'): string {
  const raw = (env[TELEMETRY_URL_SETTING] ?? '').trim()
  if (raw) return withoutRetiredDomain(raw)
  return `${accountServiceUrl(env).replace(/\/+$/, '')}${RECORD_PATHS[kind]}`
}

export function isDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[TELEMETRY_DRY_RUN_SETTING]
  if (raw === undefined) return false
  const trimmed = raw.trim().toLowerCase()
  return trimmed === 'true' || trimmed === '1'
}

/** The file an operator reads to see what this install has sent. */
export function sentLogPath(): string {
  return path.join(getStateDir(), 'telemetry', 'sent.log')
}

/**
 * Append one line to the local record of what left.
 *
 * A local log shows every record sent, readable without our
 * help. One JSON object per line, holding the whole record rather than a
 * summary of it, because the question an operator actually has is "what
 * did you send about me", and a summary answers a different question.
 *
 * Never throws. A log that cannot be written must not stop a record
 * being sent, and an install with a read-only state directory is a
 * deployment choice rather than a fault.
 */
export async function appendSentLog(
  entry: { at: string; outcome: string; url: string; record: AnyRecord },
): Promise<void> {
  const file = sentLogPath()
  try {
    await mkdir(path.dirname(file), { recursive: true })
    // Rotate before appending rather than after, so the cap is a cap
    // rather than a line somebody crossed once.
    const size = await stat(file).then((s) => s.size).catch(() => 0)
    if (size >= LOG_ROTATE_BYTES) await rename(file, `${file}.1`).catch(() => {})
    await appendFile(file, JSON.stringify(entry) + '\n', 'utf8')
  } catch (err) {
    console.warn('[telemetry] could not write the sent log:', err)
  }
}

/**
 * Try to deliver one record.
 *
 * The status mapping follows `webhookDelivery.ts`, which had the same
 * problem first, with three additions the receiver publishes: 409 means
 * a second totals record for a run that already has one, 413 means the
 * body is over 64 KB, and both are disagreements rather than outages. A
 * repeat of the same record id answers 202 and is stored once, so a
 * retry after an uncertain failure is safe.
 */
export async function sendRunRecord(
  record: RunRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SendResult> {
  return sendRecord('run', record, env)
}

/** Deliver one proposal record. The same delivery as a run record, to
 * the proposal route. */
export async function sendProposalRecord(
  record: ProposalRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SendResult> {
  return sendRecord('proposal', record, env)
}

/** The one delivery both kinds go through. */
async function sendRecord(
  kind: RecordKind,
  record: AnyRecord,
  env: NodeJS.ProcessEnv,
): Promise<SendResult> {
  const url = telemetryUrl(env, kind)
  // Strip any persistent identifier before the record is logged or sent. A
  // record built now has none, but a row queued by an earlier version still
  // holds `installId` in its stored payload, and the dispatcher passes stored
  // payloads through untouched. Doing it here, at the one place a record
  // actually leaves and is written to the local log, keeps the "no persistent
  // identifier" promise true for the backlog too.
  const clean = withoutPersistentIds(record)
  const body = JSON.stringify(clean)

  if (isDryRun(env)) {
    // The exact bytes, not a description of them, so what is printed is
    // what would have gone.
    console.log(`[telemetry] dry run, would POST to ${url}:\n${body}`)
    await appendSentLog({ at: new Date().toISOString(), outcome: 'dry-run', url, record: clean })
    return { kind: 'dry-run' }
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  } catch (err) {
    // A refused connection and a receiver that never answers both land
    // here, the second because of the signal above.
    const reason = err instanceof Error ? err.message : String(err)
    return { kind: 'retry', reason: `network: ${reason}` }
  }

  const status = response.status

  if (status >= 200 && status < 300) {
    await appendSentLog({ at: new Date().toISOString(), outcome: `sent ${status}`, url, record: clean })
    await keepPassFrom(response)
    return { kind: 'accepted' }
  }

  if (status === 429) {
    const retryAfterSeconds = parseRetryAfter(response.headers.get('Retry-After'))
    return {
      kind: 'retry',
      reason: '429 rate-limited',
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    }
  }

  if (status === 408 || status >= 500) {
    return { kind: 'retry', reason: `receiver returned ${status}` }
  }

  if (status >= 400 && status < 500) {
    // The receiver names the field at fault in the body, and that
    // sentence is the whole value of a refusal: without it somebody has
    // to guess which field of a closed shape was wrong. Read
    // defensively, because a refusal that cannot be parsed is still a
    // refusal.
    const reason = await refusalReason(response)
    await appendSentLog({
      at: new Date().toISOString(),
      outcome: `refused ${status}: ${reason}`,
      url,
      record: clean,
    })
    return { kind: 'refused', status, reason }
  }

  return { kind: 'retry', reason: `unexpected status ${status}` }
}

/**
 * Remove any persistent identifier from a record before it leaves.
 *
 * The current builder emits none, so this is a no-op for a freshly built
 * record. It exists for the upgrade gap: a row queued by an earlier version
 * still carries `installId` in its stored payload, and the dispatcher sends
 * stored payloads unchanged. Stripping at the send boundary is the seam that
 * makes "no persistent identifier" hold for the whole outbox, not just new
 * records. A defense-in-depth layer, not the primary rule.
 */
function withoutPersistentIds<T extends AnyRecord>(record: T): T {
  const asObject = record as unknown as Record<string, unknown>
  if (!asObject.installId) return record
  const clean = { ...asObject }
  delete clean.installId
  return clean as unknown as T
}

/**
 * Keep the pass an accepting reply carries, for model recommendations.
 *
 * Read from any 2xx, since every 2xx counts as delivered. A reply with no
 * body, a body that is not JSON, or no `pass` in it changes nothing: an
 * older receiver answers with an empty body.
 */
async function keepPassFrom(response: Response): Promise<void> {
  try {
    const text = await response.text()
    if (!text) return
    const parsed = JSON.parse(text) as { pass?: unknown }
    if (isPass(parsed.pass)) await savePass(parsed.pass)
  } catch {
    // Not JSON, or unreadable. Nothing to keep.
  }
}

/** Pull the reason out of a refusal body, however malformed. Capped so a
 * receiver returning an HTML error page cannot fill the row. */
async function refusalReason(response: Response): Promise<string> {
  try {
    const text = (await response.text()).slice(0, 500)
    try {
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string' && parsed.error !== '') return parsed.error
    } catch {
      // Not JSON. The raw text is still the best answer available.
    }
    return text.trim() === '' ? 'no reason given' : text
  } catch {
    return 'no reason given'
  }
}

/** Seconds from a `Retry-After` header, accepting both the number form
 * and the date form. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  const asNumber = Number.parseInt(trimmed, 10)
  if (Number.isFinite(asNumber) && asNumber >= 0) return asNumber
  const asDate = Date.parse(trimmed)
  if (Number.isFinite(asDate)) {
    return Math.max(0, Math.round((asDate - Date.now()) / 1000))
  }
  return undefined
}
