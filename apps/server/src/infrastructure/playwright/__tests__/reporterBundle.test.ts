/**
 * Where the run reporter's text comes from when the server runs from
 * source: a fresh in-memory build, never a built file beside the source.
 *
 * `fs` is stood in so a `results-reporter.cjs` appears beside the source,
 * as one left by a hand-run build would. The bundler runs outside the
 * stand-in, so the build itself is real.
 */
import { describe, it, expect, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({ stale: '// a stale build of the reporter' }))

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>()
  const isBuiltFile = (p: unknown) => String(p).endsWith('results-reporter.cjs')
  const existsSync = ((p: string) => isBuiltFile(p) || real.existsSync(p)) as typeof real.existsSync
  const readFileSync = ((p: string, ...rest: unknown[]) =>
    isBuiltFile(p) ? hoisted.stale : (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)) as typeof real.readFileSync
  return { ...real, default: { ...real, existsSync, readFileSync }, existsSync, readFileSync }
})

const { resultsReporterSource } = await import('../reporterBundle.js')

describe('resultsReporterSource, running from source', () => {
  it('builds the bundle and never reads a built file beside the source', () => {
    const source = resultsReporterSource()

    expect(source).not.toBe(hoisted.stale)
    expect(source).toContain('ResultsReporter')
  })
})
