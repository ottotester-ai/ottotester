/**
 * One copy of `@opentelemetry/api`, and one of the AI SDK core.
 *
 * The OpenTelemetry API keeps the active span and the registered tracer in
 * module state. Two copies would each hold their own, so the AI SDK's spans
 * could be written outside the trace the tracing tool and Sentry read,
 * with nothing failing. `@ai-sdk/otel` pins an older API exactly, which is
 * why `pnpm-workspace.yaml` overrides it. A dependency update that brings
 * back a second copy fails here.
 *
 * The AI SDK core is checked the same way, because `@ai-sdk/otel` pins it
 * exactly too, and a second copy would register telemetry with the wrong one.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const lock = readFileSync(path.join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8').replace(/\r\n/g, '\n')

/** The versions of `name` in the lockfile's package list. pnpm 12 writes a
 * leading section for its own binary, so the main one is the last. */
function versionsOf(name) {
  const start = lock.lastIndexOf('\npackages:\n')
  const end = lock.lastIndexOf('\nsnapshots:\n')
  assert.ok(start >= 0 && end > start, 'the lockfile has a package list')
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const re = new RegExp(`^  '?${escaped}@([^(:'\\s]+)`, 'gm')
  return [...new Set([...lock.slice(start, end).matchAll(re)].map((m) => m[1]))]
}

test('exactly one version of @opentelemetry/api is installed', () => {
  assert.equal(versionsOf('@opentelemetry/api').length, 1, `found ${versionsOf('@opentelemetry/api').join(', ')}`)
})

test('exactly one version of the AI SDK core is installed', () => {
  assert.equal(versionsOf('ai').length, 1, `found ${versionsOf('ai').join(', ')}`)
})
