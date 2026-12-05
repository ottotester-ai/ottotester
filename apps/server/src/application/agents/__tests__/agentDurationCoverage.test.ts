/**
 * Every agent that spends tokens is also timed.
 *
 * The defect this guards was not a broken function — it was an omission.
 * Duration was recorded by hand at two sites out of twelve, so the run
 * drill-down showed the generator at 460s beside a healer, auditor and
 * extractor all at `0.0s`, and a zero there reads as *instant* rather
 * than *not measured*. Unit tests of the recording mechanism would all
 * have passed the whole time it was wrong.
 *
 * So this is a SOURCE-LEVEL guard, not a behavioral one. It reads the
 * shipped code and asserts two things the next contributor cannot
 * accidentally undo:
 *
 *   1. No site closes an agent span without accounting for it — every
 *      close goes through `endAndRecordAgentSpan`.
 *   2. Every canonical token-consuming agent is named at such a site
 *      (or, for embedding, records its own wall time through the usage
 *      sink, having no agent phase to open and close).
 *
 * A new agent added six months from now fails this test until it is
 * timed, which is the entire point — the previous mechanism was
 * forgettable, and it was duly forgotten.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { EMBEDDING_AGENT } from '@server/infrastructure/embed/index.js'

// `import.meta.url`, not `process.cwd()` — vitest may be invoked from the
// repo root or from `apps/server`, and a cwd-relative path silently walks
// zero files from one of them, turning this guard into a no-op that
// passes.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

/** The agents whose spend appears in the per-agent table. `scanner` and
 * `dedupJudge` are deliberately absent: they run outside a test run, so
 * they have no row in a run's rollup to leave untimed. */
const TIMED_AGENTS = ['planner', 'generator', 'healer', 'auditor', 'extractor', EMBEDDING_AGENT]

/** Walk every `.ts` file under `src/`, excluding tests and the two
 * modules that legitimately mention the raw span close: the provider
 * port that declares it and the helper that calls it. */
function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue
        walk(full)
      } else if (entry.name.endsWith('.ts')) {
        out.push(full)
      }
    }
  }
  walk(SRC)
  return out
}

const OWNS_RAW_CLOSE = [
  path.join('infrastructure', 'observability'),
  path.join('application', 'agents', 'agentSpanClose.ts'),
]

describe('agent duration coverage', () => {
  it('finds source files to check — the guard is not silently walking nothing', () => {
    // Without this, a bad root path makes every assertion below pass without checking anything.
    expect(sourceFiles().length).toBeGreaterThan(100)
  })

  it('no site closes an agent span outside the helper that also times it', () => {
    const offenders = sourceFiles()
      .filter(f => !OWNS_RAW_CLOSE.some(owner => f.includes(owner)))
      // Plain substring match on the call, deliberately. An earlier
      // draft required a non-dot character before the name, which
      // excluded `getProvider().endAgentSpan(...)` and
      // `observability.endAgentSpan(...)` — i.e. every real call site,
      // leaving the guard passing against code it was meant to reject.
      .filter(f => /endAgentSpan\s*\(/.test(fs.readFileSync(f, 'utf8')))
      .map(f => path.relative(SRC, f))

    // The failure message matters more than the assertion: whoever trips
    // this is adding an agent and needs to know what to do about it.
    expect(
      offenders,
      `These files end an agent span directly, so the agent's duration is never recorded `
      + `and its row will render "—" in the run drill-down. Call endAndRecordAgentSpan `
      + `instead, passing the agent name and ctx.tokenTracker.`,
    ).toEqual([])
  })

  it('every agent that spends tokens in a run is timed somewhere', () => {
    const sources = sourceFiles().map(f => fs.readFileSync(f, 'utf8')).join('\n')

    const untimed = TIMED_AGENTS.filter(agent => {
      // A span-closing agent names itself at the call; embedding has no
      // agent phase, so it reports its own wall time through the usage
      // sink instead.
      const atSpanClose = new RegExp(`endAndRecordAgentSpan\\([^)]*['"]${agent}['"]`).test(sources)
      const viaUsageSink = new RegExp(`agent:\\s*${agent.toUpperCase()}_AGENT[,\\s]`, 'i').test(sources)
      return !atSpanClose && !viaUsageSink
    })

    expect(
      untimed,
      `These agents consume tokens but nothing records how long they ran, so the run `
      + `drill-down would show a dash where a duration belongs.`,
    ).toEqual([])
  })

  it('every close hands the helper a tracker to record into', () => {
    // Naming the agent is not enough. `endAndRecordAgentSpan` takes the
    // tracker as an OPTIONAL fourth argument — so a call that omits it
    // compiles, closes the span, and silently drops the duration. Five
    // orchestrator sites shipped exactly that way in this PR and the
    // test above passed on all of them, because the agent name was
    // right there in the call (caught in review).
    const offenders: string[] = []
    for (const file of sourceFiles()) {
      const src = fs.readFileSync(file, 'utf8')
      // Each call spans several lines; match from the call to the close
      // paren that follows its result-object literal.
      for (const call of src.match(/endAndRecordAgentSpan\([\s\S]*?\n\s*\}(?:,[^)]*)?\)/g) ?? []) {
        if (!/tokenTracker/.test(call)) {
          offenders.push(`${path.relative(SRC, file)} — ${call.split('\n')[0]!.trim()}`)
        }
      }
    }

    expect(
      offenders,
      `These calls close the span but pass no tracker, so the elapsed time is computed `
      + `and thrown away. Pass the run's tokenTracker as the fourth argument.`,
    ).toEqual([])
  })
})
