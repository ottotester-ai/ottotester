/**
 * The pass OttoCloud hands back when it accepts a telemetry record.
 *
 * OttoCloud answers each accepted record with `{ "pass": "<token>" }`.
 * Presenting the newest pass when asking for model recommendations adds
 * the community picks to the seeded ones. Every pass issued in a month
 * under one signing key is identical, so it identifies no install; this
 * file treats it as an opaque string and never decodes it.
 *
 * Saved in the install's state folder beside the sent log, so it
 * survives a restart and an update. One small file, overwritten each
 * time: only the newest pass is ever needed.
 *
 * Layer: `infrastructure/`. A file read and write, like the sent log.
 * The sender writes it; the recommendations client reads it.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { getStateDir } from '@server/infrastructure/git/stateLayout.js'

/** A signed token is three base64url parts. Anything else in a reply is
 * not a pass and is not kept. The length cap keeps a misbehaving reply
 * from writing a large file. */
const PASS_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const MAX_PASS_LENGTH = 4096

export function passPath(): string {
  return path.join(getStateDir(), 'telemetry', 'pass')
}

export function isPass(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_PASS_LENGTH && PASS_SHAPE.test(value)
}

/** Keep the newest pass. Never throws: a pass that cannot be saved only
 * means the next request gets the seeded picks. */
export async function savePass(pass: string): Promise<void> {
  if (!isPass(pass)) return
  try {
    // The server's alone: a team's test code runs on this machine as
    // another user (`infrastructure/playwright/testUser.ts`), and must not
    // read the server's credentials. The folder is closed to others even if
    // an older version made it open.
    await mkdir(path.dirname(passPath()), { recursive: true, mode: 0o700 })
    await chmod(path.dirname(passPath()), 0o700)
    await writeFile(passPath(), pass, { encoding: 'utf8', mode: 0o600 })
    await chmod(passPath(), 0o600)
  } catch (err) {
    console.warn('[telemetry] could not save the pass:', err)
  }
}

/** The saved pass, or null when there is none or it is not one. */
export async function readPass(): Promise<string | null> {
  try {
    const text = (await readFile(passPath(), 'utf8')).trim()
    return isPass(text) ? text : null
  } catch {
    return null
  }
}
