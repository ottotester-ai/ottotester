/**
 * A run's end is told once, after everything else, and only a saved end
 * is reported. Until then its callers hear it as still running. A save
 * that fails, after the tests passed, ends the run failed on a stopped
 * line, and sends no report.
 */
import { describe, it, expect, vi } from 'vitest'
import type { TestRunProgress } from '@server/types/index.js'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const { runEndGate, saveRunEnd } = await import('../orchestrator.js')
const { RESULTS_NOT_SAVED_REASON } = await import('../runLogLines.js')

const passedRun = (): TestRunProgress => ({
  runId: 'run-1', status: 'completed', progress: 100, logs: [], results: [],
  summary: { total: 2, passed: 2, failed: 0, skipped: 0 },
} as unknown as TestRunProgress)

describe('runEndGate', () => {
  it('tells callers a finished run is still running until its end is told, then tells nothing more', async () => {
    const heard: string[] = []
    const { live, tellEnd } = runEndGate((p) => { heard.push(p.status) })
    const progress = passedRun()
    await live(progress)
    await tellEnd(progress)
    await live(progress)
    expect(heard).toEqual(['running', 'completed'])
    // The run's own progress keeps its status.
    expect(progress.status).toBe('completed')
  })

  it('passes a save failure back to the run', async () => {
    const { tellEnd } = runEndGate(async () => { throw new Error('database down') })
    await expect(tellEnd(passedRun())).rejects.toThrow('database down')
  })
})

describe('saveRunEnd', () => {
  const lines = () => {
    const said: Array<{ level: string; message: string }> = []
    return { said, sayLine: (level: 'info' | 'warn' | 'error', message: string) => { said.push({ level, message }) } }
  }

  it('reports a run once its end is saved', async () => {
    const { said, sayLine } = lines()
    const report = vi.fn(async () => {})
    const tellEnd = vi.fn(async () => {})
    const progress = passedRun()
    await expect(saveRunEnd(progress, { tellEnd, sayLine, debug: () => {}, reports: [report] })).resolves.toBe(true)
    expect(tellEnd).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    expect(progress.status).toBe('completed')
    expect(said).toEqual([])
  })

  it('ends a run whose save fails after its tests passed on a stopped line, saved as failed, with no report', async () => {
    const { said, sayLine } = lines()
    const report = vi.fn(async () => {})
    const saves: string[] = []
    const tellEnd = vi.fn(async (p: TestRunProgress) => {
      saves.push(p.status)
      if (saves.length === 1) throw new Error('E11000 secret-looking database text')
    })
    const debug = vi.fn()
    const progress = passedRun()
    await expect(saveRunEnd(progress, { tellEnd, sayLine, debug, reports: [report] })).resolves.toBe(false)

    expect(saves).toEqual(['completed', 'failed'])
    expect(progress.status).toBe('failed')
    expect(progress.errorReason).toBe(RESULTS_NOT_SAVED_REASON)
    expect(said).toEqual([{ level: 'error', message: `finish · stopped · ${RESULTS_NOT_SAVED_REASON.replace(/\.$/, '')}` }])
    expect(report).not.toHaveBeenCalled()
    // The error's own text stays out of the run log.
    expect(JSON.stringify(said)).not.toContain('E11000')
  })

  it('still ends on the stopped line when the second save fails too', async () => {
    const { said, sayLine } = lines()
    const tellEnd = vi.fn(async () => { throw new Error('database down') })
    const progress = passedRun()
    await expect(saveRunEnd(progress, { tellEnd, sayLine, debug: () => {}, reports: [] })).resolves.toBe(false)
    expect(tellEnd).toHaveBeenCalledTimes(2)
    expect(said.at(-1)?.message).toMatch(/^finish · stopped · /)
  })
})

describe('where the run tells its end', () => {
  const orchestrator = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'orchestrator.ts'), 'utf-8')

  it('tells it once, after the Git save, with the last lines first', () => {
    expect(orchestrator).toMatch(/await finalizeRunRepo\([^\n]*\)\n\s*await endRun\(\)/)
    expect([...orchestrator.matchAll(/await endRun\(\)/g)]).toHaveLength(1)
    const endRun = orchestrator.slice(orchestrator.indexOf('const endRun = async'))
    expect(endRun.indexOf('sayFinalCounts()')).toBeLessThan(endRun.indexOf('await saveRunEnd('))
  })

  it('sends every alert only after the save, never during the run', () => {
    expect(orchestrator).not.toMatch(/\n\s*await notifyRunCompleted\(/)
    expect([...orchestrator.matchAll(/afterSave\.push\(/g)].length).toBeGreaterThanOrEqual(5)
  })
})
