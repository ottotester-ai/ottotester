/**
 * Keeps a domain we do not own out of every tracked file.
 *
 * Earlier releases defaulted OttoCloud's address to a domain nobody here
 * registered. Anything sent there, telemetry or account calls, would reach
 * whoever does. OttoCloud now lives on our own domain, and this fails the
 * moment the old one is written back into a source, script, doc or
 * `.env.example`.
 *
 * The domain is built from parts so this file does not match itself. The
 * engine's one deliberate mention, which moves an old address to the new
 * one, is built the same way.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const RETIRED = ['ottocloud', 'ai'].join('.')

test('no tracked file names the domain OttoCloud used to default to', () => {
  // -I skips binary files; -i catches any capitalization. Exit 1 means no
  // match, which is the pass case; anything above 1 is git failing.
  const run = spawnSync('git', ['grep', '-n', '-I', '-i', '-F', RETIRED], { cwd: ROOT, encoding: 'utf8' })
  assert.ok(run.status === 0 || run.status === 1, `git grep failed: ${run.stderr}`)
  assert.equal(run.stdout, '', `Use cloud.ottotester.ai instead. Found:\n${run.stdout}`)
})
