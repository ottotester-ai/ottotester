/**
 * A content-only fingerprint of a script's source: did the runnable text
 * change? It hashes the source and nothing else, so a rename or any other
 * field leaves it alone.
 *
 * In the script module because two things ask that one question of a
 * script: a curated sign-in helper's copy (has a person edited it since it
 * was installed?) and OttoTester's reviews of a script (is the code the
 * review judged still the code?). It lived with the sign-in helper code
 * until the reviews needed it. Not the script's dedupe `hash`, which folds
 * in the test's name.
 */
import { createHash } from 'node:crypto'

export function fingerprintScriptSource(scriptCode: string): string {
  return createHash('sha256').update(scriptCode, 'utf8').digest('hex').slice(0, 16)
}
