/**
 * auditUnscoredScripts — score generated scripts that the in-run auditor
 * never saw.
 *
 * The generation auditor grades exactly `casesToGenerate` — the resume batch,
 * capped by `maxTestCases`. A run that persists MORE scripts than its batch
 * (a dependency fixture, a case generated outside the slice) leaves those
 * extra scripts permanently unscored: they exist in `testScripts`, they show
 * in the run's `generatedCount`, and they are absent from `runScore` and
 * therefore from every Analytics surface. The run's TQI is then a mean over a
 * subset, which reads as a whole-run number.
 *
 * This repairs that after the fact. It is sound because the generator auditor
 * is a STATIC judge: it reads the script text against its plan and never
 * executes anything, so a late audit produces the same verdict the in-run
 * audit would have. Nothing here re-runs the pipeline, the browser, or the
 * target app.
 *
 * Safe to re-run: `writeRunScores` upserts on `(runId, testName)`, so a second
 * pass overwrites rather than duplicating.
 *
 * Run INSIDE the backend container (Mongo + BI + LLM all wired):
 *   docker exec ottotester-backend-1 pnpm exec tsx \
 *     src/scripts/auditUnscoredScripts.ts --workspace <id> [--dry-run]
 *
 * TEMPORARY — delete after running.
 *
 * The gap this repairs is fixed at source: the auditor now grades the cases
 * the generator actually wrote, not the shorter batch it was asked for, so
 * no run started after that fix can leave a script unscored. This exists
 * only for runs recorded before it. Once it has been run against the
 * environments that need it, delete the file — a standing repair job for a
 * fixed defect is how a subset silently becomes the norm again.
 *
 * Not a product feature — operator repair scaffolding.
 */
import mongoose from 'mongoose'
import { connectDB } from '@server/db/connection.js'
// The scores live in the BI database, which the app entrypoint opens
// separately from the operational one. A standalone script must open it too:
// without this, every BI read fails, and the failure mode is quiet in code
// paths that catch and fall back to "unknown" rather than throwing.
import { connectBiDB } from '@server/db/biConnection.js'
import { Application } from '@server/db/models/Application.js'
import { Variant } from '@server/db/models/Variant.js'
import { TestRun } from '@server/db/models/TestRun.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { auditGeneratorBatch } from '@server/application/agents/auditor/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { getCredentialSecretValues } from '@server/domain/credentials/index.js'
import { withRegisteredSecrets } from '@server/infrastructure/observability/redaction.js'

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name)
  if (i < 0) return undefined
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? undefined : v
}

async function main(): Promise<void> {
  const workspaceId = arg('--workspace')
  const dryRun = process.argv.includes('--dry-run')
  if (!workspaceId) {
    console.error('usage: auditUnscoredScripts.ts --workspace <workspaceId> [--dry-run]')
    process.exit(2)
  }

  await connectDB()
  await connectBiDB()

  // The judge's calls are charged to the organization whose scripts are
  // being scored, as they are in a run. A dry run makes no calls, so it
  // needs none. A real repair requires one, which every workspace that has
  // scripts to repair already holds: a run refuses to start in a workspace
  // without an organization, so no script exists there to score.
  let orgId = ''
  if (!dryRun) {
    const found = await getOrgIdForWorkspace(workspaceId)
    if (!found) {
      console.error(`workspace ${workspaceId} has no organization, so the judge's calls could not be charged`)
      process.exit(2)
    }
    orgId = found
  }

  const apps = await Application.find({ workspaceId }).lean()
  let scored = 0
  let skipped = 0

  for (const app of apps) {
    const variants = await Variant.find({ applicationId: app._id }).lean()
    for (const variant of variants) {
      const allScripts = await TestScript.find({ variantId: variant._id }).lean()
      if (allScripts.length === 0) continue

      // Curated sign-in helpers must not be graded. They are
      // copied from the library rather than written by a model, they carry
      // the run id like anything else, and the generator rubric has no basis
      // to judge them — the live path excludes them, so the repair must too
      // or it invents score rows while claiming to fix missing ones.
      //
      // The discriminator is `sourceLibraryId`, NOT `type === 'fixture'`:
      // a planner-authored sign-in fixture IS graded by the live path, and
      // excluding every fixture would under-repair exactly the rows this
      // script was written to recover.
      const curatedCaseIds = new Set(
        (await TestCase.find(
          { variantId: variant._id, sourceLibraryId: { $exists: true, $ne: null } },
          { _id: 1 },
        ).lean()).map(tc => String(tc._id)),
      )
      const scripts = allScripts.filter(s => !curatedCaseIds.has(String(s.testCaseId)))
      const skippedCurated = allScripts.length - scripts.length
      if (skippedCurated > 0) {
        console.log(`${app.name}: skipping ${skippedCurated} curated sign-in helper script(s) — not generator output`)
      }
      if (scripts.length === 0) continue

      // Group by the run that produced each script: `runScore` is keyed on
      // (runId, testName), so a script can only be repaired against the run
      // that actually generated it.
      const byRun = new Map<string, typeof scripts>()
      for (const s of scripts) {
        const runId = String(s.createdByRunId ?? '')
        if (!runId) { skipped++; continue }
        byRun.set(runId, [...(byRun.get(runId) ?? []), s])
      }

      for (const [runId, runScripts] of byRun) {
        const existing = await getMetricsRepository().findRunScoresByRunId(runId)
        const haveNames = new Set(existing.map(r => r.testName))
        const missing = runScripts.filter(s => !haveNames.has(s.name))
        if (missing.length === 0) continue

        const run = await TestRun.findById(runId).lean()
        console.log(
          `${app.name} / run ${runId.slice(0, 8)}: ${existing.length} scored, `
          + `${missing.length} unscored -> ${missing.map(m => m.name).join(' | ')}`,
        )
        if (dryRun) continue

        // The variant's secret values are registered while the audit runs,
        // as a run registers its own, so the review's text is masked when
        // it is saved (`maskRecursive` changes nothing with none registered).
        // Same ctx the orchestrator passes, so the repaired rows carry the
        // identical BI scope and land beside the in-run ones. No auditor model
        // override: the sweep used the instance default, and changing the
        // judge between rows of one comparison would invalidate it.
        await withRegisteredSecrets(await getCredentialSecretValues(String(variant._id)), () => auditGeneratorBatch(
          {
            runId,
            workspaceId,
            orgId,
            applicationId: String(run?.applicationId ?? app._id),
            variantId: String(run?.variantId ?? variant._id),
          },
          missing.map(s => ({
            _id: String(s._id),
            name: s.name,
            scriptCode: s.scriptCode,
            testCaseId: s.testCaseId ? String(s.testCaseId) : undefined,
            ...(s.generatedByModel ? { generatedByModel: s.generatedByModel } : {}),
          })),
          { log: (level, msg) => console.log(`   [${level}] ${msg}`) },
        ))
        scored += missing.length
      }
    }
  }

  console.log(`=== ${dryRun ? 'DRY RUN — ' : ''}scored ${scored} script(s), skipped ${skipped} with no run id ===`)
  await mongoose.disconnect()
  process.exit(0)
}

main().catch((e) => {
  console.error('[auditUnscoredScripts] FAILED', e)
  process.exit(1)
})
