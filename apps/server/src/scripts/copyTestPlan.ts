/**
 * copyTestPlan — put ONE reviewed plan into a freshly seeded variant, by
 * hand.
 *
 * The copy itself lives in `domain/testPlans`; this is argument parsing and
 * a call. It used to hold the logic and was the only way to perform the
 * operation at all, which meant a plan copy went through no permission
 * check and left no audit row.
 * `POST /api/workspaces/:workspaceId/test-plans/:app/:variant/copy-from/:source`
 * is now the real surface, and this script is a convenience for
 * running one against a local database. Every route in this app is
 * workspace-scoped; an unscoped path is always wrong.
 *
 * ## Why a copy rather than a re-plan
 *
 * The planner is non-deterministic. Re-planning per model hands each
 * generator a different — and differently good — plan, so the resulting
 * scores blend generator quality with plan quality. Planning once and
 * copying is what makes the comparison about the generator.
 *
 * ## Why a copy rather than resetting one shared variant
 *
 * Hints are variant-scoped and are retrieved into agent prompts, so a
 * shared variant lets the Nth model work from lessons the 1st model's
 * failures paid for. A reset can clear them, but correctness then depends
 * on a list of things all going right, silently, every run. A fresh variant
 * has nothing to reset and therefore nothing to forget.
 *
 * Usage:
 *   tsx src/scripts/copyTestPlan.ts --from <sourceVariantId> --check [--expect 3]
 *   tsx src/scripts/copyTestPlan.ts --from <src> --to <dst> --to-app <appId> \
 *       --workspace <workspaceId> [--expect 3]
 */
import { randomUUID } from 'crypto'
import mongoose from 'mongoose'
import { connectDB } from '@server/db/connection.js'
import { TestPlanRepository } from '@server/domain/testPlans/index.js'
import { assertCopyable, readPlanCases } from '@server/domain/testCases/index.js'

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n)
  const v = i < 0 ? undefined : process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? undefined : v
}

async function main(): Promise<void> {
  const fromVariant = arg('--from')
  const toVariant = arg('--to')
  const toApp = arg('--to-app')
  const workspaceId = arg('--workspace')
  const expected = Number(arg('--expect') ?? '3')
  // --check validates the SOURCE and writes nothing. The sweep runs it once
  // up front so an unusable plan fails before eight apps are seeded, rather
  // than on whichever model happens to copy first.
  const checkOnly = process.argv.includes('--check')

  if (!fromVariant || !workspaceId || (!checkOnly && (!toVariant || !toApp))) {
    console.error('usage: copyTestPlan.ts --from <sourceVariantId> --to <targetVariantId> --to-app <targetAppId> --workspace <workspaceId> [--expect 3]')
    console.error('       copyTestPlan.ts --from <sourceVariantId> --workspace <workspaceId> --check [--expect 3]   (validate only, writes nothing)')
    console.error('  --expect is ROWS: the tests plus the sign-in fixture that travels with them (default 3 = 2 tests + 1 fixture)')
    process.exit(2)
  }

  await connectDB()

  const planRepo = new TestPlanRepository()
  // Only the variant is named. A variant belongs to one application, so its
  // default plan is reachable without the caller supplying an app id — and
  // the copy may cross applications anyway, since a model comparison gives every
  // model its own.
  const srcPlan = await planRepo.findDefaultByVariant(fromVariant)
  if (!srcPlan) throw new Error(`no default plan found for variant ${fromVariant}`)

  const source = await readPlanCases(String(srcPlan._id), workspaceId)
  assertCopyable(source, expected)

  if (checkOnly) {
    const names = source.map(tc => `${tc.type === 'fixture' ? 'fixture' : 'test'}: ${String(tc.name)}`)
    console.log(names.map(n => '  ' + n).join('\n'))
    console.log(`CHECK_OK=${source.length}`)
    await mongoose.disconnect()
    process.exit(0)
  }

  // The usage guard above already rejects a copy without these, but it does
  // so through a condition TypeScript cannot follow back to the variables.
  if (!toVariant || !toApp) throw new Error('--to and --to-app are required to copy')

  const planId = randomUUID()
  const copied = await planRepo.copyFrom(
    srcPlan,
    { planId, workspaceId, applicationId: toApp, variantId: toVariant },
    expected,
  )

  console.log(`PLAN_ID=${planId}`)
  console.log(`COPIED=${copied}`)
  console.log(`[copy-plan] ${copied} case(s) → variant ${toVariant} (verified by read-back)`)
  await mongoose.disconnect()
}

// Only run when invoked directly.
const invokedDirectly = process.argv[1]?.includes('copyTestPlan')
if (invokedDirectly) {
  main().catch(async e => {
    console.error('[copy-plan] FAILED', e instanceof Error ? e.message : e)
    await mongoose.disconnect().catch(() => {})
    process.exit(1)
  })
}
