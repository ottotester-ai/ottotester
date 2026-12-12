/**
 * Runs that stop early, and reviews and learning that are skipped: the
 * lines the run writes for them, in fixed words. Driving a whole run needs a
 * browser and an app, so these read the source, in the style of
 * `setupStepSummaryWiring.test.ts`; the lines' words are tested in
 * `runLogLines.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const src = (rel: string) => readFileSync(resolve(here, '..', '..', '..', rel), 'utf-8')
const orchestrator = src('application/pipeline/orchestrator.ts')
const generator = src('application/agents/generator.ts')
const startup = src('index.ts')

describe('a run that stops', () => {
  it('ends with its stopped line, in both of the run\'s failure catches', () => {
    // The run's own catch keeps what it stopped on, and the run's end says it
    // after its counts; a failure outside it says it at once.
    expect(orchestrator).toMatch(/progress\.status = 'failed'\n(?:\s*\/\/[^\n]*\n|\s*progress\.summary = [^\n]*\n)*\s*stoppedOn = \{ err \}/)
    expect(orchestrator).toContain('if (stoppedOn) logRunStopped(progress, stoppedOn.err)')
    expect(orchestrator).toMatch(/progress\.status = 'failed'\n\s*logRunStopped\(progress, error\)/)
    // The error's own text is only at debug.
    expect(orchestrator).not.toMatch(/log\(progress, 'error', 'Test run failed'/)
  })

  it('ends with its canceled line when its person cancels it', () => {
    expect(orchestrator).toMatch(/progress\.status = 'cancelled'\s*logRunLine\([^\n]*runCanceledParts\(\)\)/)
  })

  it('is reaped at startup with its reason and last line', () => {
    expect(startup).toMatch(/await reapRunsCutOffByRestart\(\)/)
    expect(startup).not.toMatch(/runRepo\.reapOrphanedRunningRuns\(/)
  })
})

describe('a review that fails', () => {
  it('never stops the run, and says it was skipped', () => {
    expect(orchestrator).not.toMatch(/rethrowSetupRefusal/)
    for (const kind of ['plan-quality', 'gen-quality', 'generator-hint-adoption', 'heal-quality']) {
      expect(orchestrator).toMatch(new RegExp(`sayReviewSkipped\\([^\\n]*'auditor'[^\\n]*, '${kind}', err\\)`))
    }
    expect(orchestrator).not.toMatch(/Auditor \((generator|healer|generator hint adoption)\) failed: \$\{/)
  })
})

describe('learning that fails', () => {
  it('says it was skipped, at the end of the run and in the writer', () => {
    // Partial when the other source still found hints.
    expect(orchestrator).toMatch(/const learningFailed = failureResult\.failedWith \?\? healResult\.failedWith\s*if \(learningFailed !== undefined\) \{\s*logLearningSkipped\(progress, learningFailed, failureResult\.candidates\.length \+ healResult\.candidates\.length > 0\)/)
    expect(orchestrator).toMatch(/logLearningSkipped\(progress, extractErr\)/)
    expect(orchestrator).not.toMatch(/Hint extraction failed: \$\{/)
    // Four where learning runs, one where its model is looked up.
    expect(generator.match(/logRunLineOnce\([^\n]*learningSkippedParts\(skippedWhyOf\(/g)).toHaveLength(5)
    // Its model is looked up once per learning step, never stopping writing.
    expect(generator.match(/learningConfigOrSkip\(\(\) => resolveAgentConfig\('extractor'/g)).toHaveLength(2)
    // Partial when the call still left hints, at the two that read a result.
    expect(generator.match(/learningSkippedParts\(skippedWhyOf\(extracted\.failedWith\), extracted\.candidates\.length > 0\)/g)).toHaveLength(2)
    expect(generator).not.toMatch(/Mid-run hint extraction failed/)
  })
})

describe("a review's skipped line keeps its words through the stage's logger", () => {
  it('in each of the four review stages, so "Problems only" counts it', () => {
    expect(orchestrator.match(/log: \(level, msg, \.\.\.rest: unknown\[\]\) => [^\n]*'auditor', undefined, wordsOf\(rest\)\)/g)).toHaveLength(4)
    expect(orchestrator).not.toMatch(/log: \(level, msg\) => [^\n]*'auditor'\)/)
  })

  it('reaches the run log with its stage and result', async () => {
    const { wordsOf } = await import('../orchestrator.js')
    const { logRunLineOnce, reviewSkippedParts } = await import('../runLogLines.js')
    const saved: Array<{ message: string; agent?: string; words?: unknown }> = []
    // Shaped like the stages' logger: the run log's own log takes the words sixth.
    const runLog = (_level: string, message: string, _details?: string, agent?: string, _model?: string, words?: unknown) => { saved.push({ message, agent, words }) }
    const stageLog = (level: string, msg: string, ...rest: unknown[]) => runLog(level, msg, undefined, 'auditor', undefined, wordsOf(rest))
    logRunLineOnce(stageLog as never, 'warn', reviewSkippedParts('plan-quality', { kind: 'call-failed' }))
    expect(saved).toEqual([{
      message: "review · skipped · the plan review didn't run: its AI call failed · this run's plan wasn't reviewed",
      agent: 'auditor',
      words: { stage: 'review', result: 'skipped' },
    }])
    expect(wordsOf(['x', undefined, undefined, 'not words'])).toBeUndefined()
  })
})

describe("an error's own text", () => {
  it("goes under a skipped review's or learning's line, and stays off the log for a failed run", () => {
    for (const label of ['A review failed', 'Learning from the run failed', 'Test run failed']) {
      expect(orchestrator).toContain(`'${label} (\${errorKindOf(err)})'`.replace(/'/g, '`'))
    }
    expect(orchestrator).not.toMatch(/'debug', '(A review failed|Learning from the run failed|Test run failed)', err instanceof Error \? err\.message/)
    // A review's or learning's line carries what the supplier said
    // (`skippedWhyOf`); a run that failed keeps its error on the trace.
    expect(orchestrator.match(/keepErrorOffTheLog\('(review|learning|run)\.failed', err\)/g)).toEqual(["keepErrorOffTheLog('run.failed', err)"])
  })
})

