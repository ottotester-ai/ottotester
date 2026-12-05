/**
 * Boot-ordering test for the scheduled-jobs surface.
 *
 * **Why this exists.** The seeder's contract is: every registered
 * job at boot time gets a Mongo catalog row. The registration happens
 * at module load — `import './jobs/index.js'` triggers
 * `registerJob(...)` side-effect calls. If `seedCatalog()` runs
 * BEFORE the jobs module is imported, the registry is empty and the
 * seeder silently flips every existing row to `registered: false`.
 *
 * CLAUDE.md's "pipeline-ordering tests for cross-phase contracts" rule
 * applies: phase B (seedCatalog) depends on phase A (jobs/index.js
 * import) running first. This test pins the contract so a future
 * boot-order refactor can't silently regress it.
 */
import { describe, expect, it } from 'vitest'
import { listRegisteredJobs } from '../jobRegistry.js'
// Side-effect import: triggers the module-load registerJob calls for
// every initial job. The test imports the same way the boot path
// does.
import '../jobs/index.js'

describe('boot ordering — jobs/index.js side-effect import', () => {
  it('after importing jobs/index.js, the registry contains every initial job', () => {
    const ids = listRegisteredJobs()
      .map((j) => j.jobId)
      .sort()
    expect(ids).toContain('candidateEmbedBackfill')
    expect(ids).toContain('hintEmbedBackfill')
    expect(ids).toContain('verifyAllModels')
  })

  it('registers the daily new-release check, seeded active', () => {
    const def = listRegisteredJobs().find((j) => j.jobId === 'releaseCheck')
    expect(def).toBeDefined()
    expect(def?.displayName).toBe('New release check')
    expect(def?.defaultCron).toMatch(/^\d+ \d+ \* \* \*$/)
    // Turned off by RELEASE_CHECK_ENABLED on every run, never by a row
    // seeded disabled that would stay disabled once it is turned back on.
    expect(def?.defaultStatus).toBeUndefined()
  })

  it('the migrated maintenance sweepers register as code-owned-schedule jobs', () => {
    const byId = new Map(listRegisteredJobs().map((j) => [j.jobId, j]))
    // Each migrated sweeper: present, code-owned-schedule, and carries
    // the expected pinned cadence. (poolClaimSweep was retired with the
    // legacy pool-claim mechanism.)
    const expected: Record<string, string> = {
      modelPricingRefresh: '0 6 * * *',
      hardDeleteSweep: '0 3 * * *',
      worktreeSweep: '0 4 * * *',
      signalExtractionSweep: '0 * * * *',
    }
    for (const [jobId, cron] of Object.entries(expected)) {
      const def = byId.get(jobId)
      expect(def, `expected ${jobId} to be registered`).toBeDefined()
      expect(def?.editPolicy).toBe('code-owned-schedule')
      expect(def?.defaultCron).toBe(cron)
      // displayName must NOT leak "pool" or "sweep" jargon into the
      // operator-visible catalog (CLAUDE.md user-facing-vocabulary rule).
      expect(def?.displayName.toLowerCase()).not.toContain('pool')
      expect(def?.displayName.toLowerCase()).not.toContain('sweep')
    }
  })

  it('registers one model-list job per supplier that lists its own models, on the price cadence', () => {
    const byId = new Map(listRegisteredJobs().map((j) => [j.jobId, j]))
    for (const jobId of ['openaiModelList', 'anthropicModelList', 'googleModelList', 'openrouterModelList']) {
      const def = byId.get(jobId)
      expect(def, `expected ${jobId} to be registered`).toBeDefined()
      expect(def?.editPolicy).toBe('code-owned-schedule')
      expect(def?.defaultCron).toBe(byId.get('modelPricingRefresh')?.defaultCron)
    }
    // OttoCloud lists through its price job, not a second one. OpenRouter
    // has its own, from the account's list rather than the public catalog.
    expect(byId.has('ottocloudModelList')).toBe(false)
  })

  it('registers the OpenRouter price refresh on the same cadence as the LiteLLM one', () => {
    const byId = new Map(listRegisteredJobs().map((j) => [j.jobId, j]))
    const litellm = byId.get('modelPricingRefresh')
    const openrouter = byId.get('openrouterPricingRefresh')
    expect(openrouter, 'expected openrouterPricingRefresh to be registered').toBeDefined()
    expect(openrouter?.editPolicy).toBe('code-owned-schedule')
    // Same cadence as the LiteLLM refresh — both reuse resolveRefreshCron.
    expect(openrouter?.defaultCron).toBe(litellm?.defaultCron)
    // Operator-visible name stays plain and names the source.
    expect(openrouter?.displayName).toBe('OpenRouter price list refresh')
  })

  it('the registered jobs carry the expected display + cadence metadata', () => {
    const candidate = listRegisteredJobs().find(
      (j) => j.jobId === 'candidateEmbedBackfill',
    )
    expect(candidate).toBeDefined()
    expect(candidate?.displayName).toBe('Candidate-embedding backfill')
    expect(candidate?.defaultCron).toBe('0 */6 * * *')
    expect(candidate?.editPolicy).toBe('schedule-editable')

    const hint = listRegisteredJobs().find((j) => j.jobId === 'hintEmbedBackfill')
    expect(hint).toBeDefined()
    expect(hint?.displayName).toBe('Hint-embedding backfill')

    const verify = listRegisteredJobs().find((j) => j.jobId === 'verifyAllModels')
    expect(verify).toBeDefined()
    expect(verify?.displayName).toBe('Model health check')
    expect(verify?.defaultCron).toBe('*/20 * * * *')
    expect(verify?.editPolicy).toBe('schedule-editable')
  })
})
