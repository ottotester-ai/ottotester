/**
 * Pipeline-ordering guard: the run worktree's node_modules link is established
 * BEFORE the planner/generator agent phase, and INSIDE the run's `try` so a
 * failure to create it still reaches finalization.
 *
 * The unit test beside `ensureNodeModulesLink` proves the link makes
 * `@playwright/test` resolvable from a worktree outside the app tree; it cannot
 * prove the orchestrator calls it in time. Without this guard, moving the call
 * after the agent phase — or removing it — would leave that unit test green
 * while agent-phase `setup_page` again fails to resolve Playwright on a deploy
 * whose state directory is a separate mount. Source-order inspection, matching
 * `coverageSnapshotOrdering.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '../orchestrator.ts'), 'utf-8')

describe('run worktree node_modules link ordering', () => {
  // indexOf finds the FIRST `ensureNodeModulesLink(runDir)`. The later
  // execute-phase call stays; this guard is about the early one.
  const linkAt = orchestrator.indexOf('ensureNodeModulesLink(runDir)')
  const runArtifactsLogAt = orchestrator.indexOf('Run artifacts: ${repoHandle')
  const plannerAt = orchestrator.indexOf('await runPlannerPhase(')
  const finalizeAt = orchestrator.indexOf('observability.endRunTrace(trace,')

  it('links node_modules before the planner/generator agent phase', () => {
    expect(linkAt).toBeGreaterThan(-1)
    expect(plannerAt).toBeGreaterThan(-1)
    // If the early call were removed, indexOf would land on the later
    // execute-phase call, which is after the planner — so this catches removal
    // as well as reordering.
    expect(linkAt).toBeLessThan(plannerAt)
  })

  it('links inside the run try (after it opens, before finalization) so a failure still finalizes', () => {
    // After the try's first statement (the Run-artifacts log) places it inside
    // the try body; before finalization means the finally still runs on a
    // throw from the link call.
    expect(runArtifactsLogAt).toBeGreaterThan(-1)
    expect(finalizeAt).toBeGreaterThan(-1)
    expect(linkAt).toBeGreaterThan(runArtifactsLogAt)
    expect(linkAt).toBeLessThan(finalizeAt)
  })
})
