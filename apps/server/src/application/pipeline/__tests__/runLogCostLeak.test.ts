/**
 * Anti-recurrence guard for the raw cost-of-goods (COGS) leak into
 * the customer run log.
 *
 * The contract: a customer's run log shows AI *credits*, never
 * a raw cent figure. The cent number is our COGS and is admin-only. The leak
 * that shipped: two internal accounting helpers — `materializeRunMetrics` and
 * `recordRunSpend` — were handed the run-scoped logger at the finalize block,
 * so their "…¢…" diagnostics persisted to `TestRunLog` and streamed to the
 * customer over the WebSocket.
 *
 * Neither typecheck, the unit suite, nor Copilot caught the original leak,
 * because it is not a code bug — it is a content leak on a channel that has no
 * shaper. A source scan is the right kind of gate for that, the same
 * kind used elsewhere to keep private names out of the public code. This one is the
 * gate for the cost channel: it fails the build the next time a raw cent is
 * wired back into a customer-visible run-log line.
 *
 * It is deliberately a source scan, not a behavioral test: the invariant is
 * "which channel does a diagnostic print to", which is decided by wiring
 * (`log` injected or omitted) rather than by a value a unit test could assert.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// apps/server/src — this file lives at src/application/pipeline/__tests__.
const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const read = (rel: string): string => readFileSync(path.join(SERVER_SRC, rel), 'utf8')

describe('run-log cost-of-goods leak guard', () => {
  const ORCHESTRATOR = 'application/pipeline/orchestrator.ts'
  const orchestrator = read(ORCHESTRATOR)

  it('does not wire the customer run-logger into the finalize accounting helpers', () => {
    // The fix is "omit `log`", which routes each helper's diagnostics to its
    // server-console default. Re-adding `log: (…) => log(progress, …)` here is
    // exactly the regression that reopens the leak, so pin its absence.
    for (const fn of ['materializeRunMetrics', 'entitlement().recordRunSpend'] as const) {
      const start = orchestrator.indexOf(`await ${fn}({`)
      expect(start, `${fn}({ … }) call not found — update this guard if the call moved`).toBeGreaterThan(-1)
      // Slice just this call's argument object: from the opening `({` to the
      // first line that closes it (`\n      })` at the call's indentation).
      // Bounding to the object matters — the very next statement,
      // writeCandidateCoverageSnapshot(...), legitimately DOES pass `log`.
      const rest = orchestrator.slice(start)
      const end = rest.indexOf('\n      })')
      const block = end === -1 ? rest : rest.slice(0, end)
      expect(
        /\blog\s*:/.test(block),
        `${fn} must NOT be passed a \`log\` — omitting it sends its ¢ diagnostics to the server console, off the customer run log`,
      ).toBe(false)
    }
  })

  it('never interpolates a raw ¢ into a customer run-log line', () => {
    // Every ¢ in the orchestrator must be either a comment or the
    // token-usage.log FILE write (a server-side artifact, not the run log).
    // Anything else is a cent rendered into runtime text that could reach the
    // run-scoped logger.
    const offenders = orchestrator
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => line.includes('¢'))
      .filter(({ line }) => {
        const t = line.trim()
        const isComment = t.startsWith('//') || t.startsWith('*')
        const isFileArtifact = line.includes('lines.push(') || line.includes('priceTag')
        return !isComment && !isFileArtifact
      })
    expect(
      offenders,
      `raw ¢ outside a comment or the token-usage.log write — customers see AI credits, not cents:\n` +
        offenders.map(o => `  L${o.n}: ${o.line.trim()}`).join('\n'),
    ).toEqual([])
  })

  it('the accounting helpers fall back to the server console when no logger is passed', () => {
    // Omitting `log` (the fix above) is only safe because each helper defaults
    // it to the server console. If that default were ever dropped, an omitted
    // logger would go somewhere else (or nowhere) — so guard the default too.
    for (const rel of ['application/bi/materialization.ts', 'application/spend/recordRunSpend.ts']) {
      expect(
        /inputs\.log\s*\?\?\s*\(\(level,\s*msg\)\s*=>\s*console\[/.test(read(rel)),
        `${rel} must default \`log\` to the server console so an omitted logger never reaches a customer sink`,
      ).toBe(true)
    }
  })
})
