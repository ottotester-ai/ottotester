/**
 * Checks on renovate.json that Renovate itself won't make.
 *
 * Held-back packages are named twice: in the weekly group's rule with a
 * leading `!`, which keeps them out of the batch, and in the held-back rule,
 * which makes them wait for approval. Approval applies to a whole PR, so a
 * package in the second list but not the first would hold the entire weekly
 * batch, and one in the first but not the second would update with no
 * approval in a PR of its own. With nothing held back there is no held-back
 * rule, and the weekly group names no packages, so it takes every one.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const config = JSON.parse(readFileSync(path.join(REPO_ROOT, 'renovate.json'), 'utf8'))
const rules = config.packageRules

const weekly = rules.findIndex(r => r.groupName === 'all non-major dependencies')
const heldBack = rules.findIndex(r => r.dependencyDashboardApproval === true && !r.matchUpdateTypes)

test('the weekly group exists, and a held-back rule, when there is one, comes after it', () => {
  assert.ok(weekly >= 0, 'a rule groups "all non-major dependencies"')
  if (heldBack >= 0) assert.ok(heldBack > weekly, 'the held-back rule comes after the weekly group')
})

test('the weekly group leaves out exactly the held-back packages, and names nothing else', () => {
  const names = rules[weekly].matchPackageNames
  if (heldBack < 0) {
    // An empty list matches no package, which would stop the weekly PR.
    assert.equal(names, undefined, 'with nothing held back, the weekly group names no packages')
    return
  }
  // Only `!` names: a list of nothing but exclusions matches every other
  // package, which is how the batch takes everything but the held-back ones.
  assert.ok(names.length > 0 && names.every(n => n.startsWith('!')), 'every name in the weekly rule starts with !')
  assert.deepEqual(names.map(n => n.slice(1)).sort(), [...rules[heldBack].matchPackageNames].sort())
})

test('every rule that waits for approval says what it holds', () => {
  // One with no match condition would hold every update in the repo.
  for (const [i, rule] of rules.entries()) {
    if (rule.dependencyDashboardApproval !== true) continue
    const matchers = Object.entries(rule).filter(([key, value]) => key.startsWith('match') && (!Array.isArray(value) || value.length > 0))
    assert.ok(matchers.length > 0, `packageRules[${i}] waits for approval but matches every update`)
  }
})

test('no rule mixes * or ** with other names, which Renovate refuses', () => {
  // Renovate rejects the whole config for this and stops opening PRs.
  for (const [i, rule] of rules.entries()) {
    for (const [key, list] of Object.entries(rule)) {
      if (!key.startsWith('match') || !Array.isArray(list) || list.length < 2) continue
      assert.ok(!list.some(n => n === '*' || n === '**'), `packageRules[${i}].${key} has * or ** beside other names`)
    }
  }
})

test('the weekly group is the last rule that sets a group, so it wins over the family groups', () => {
  const lastGrouping = rules.map((r, i) => ('groupName' in r ? i : -1)).filter(i => i >= 0).at(-1)
  assert.equal(lastGrouping, weekly)
})

test('majors wait for approval, and at most 3 PRs are open', () => {
  assert.ok(rules.some(r => r.matchUpdateTypes?.includes('major') && r.dependencyDashboardApproval === true))
  assert.equal(config.prConcurrentLimit, 3)
})

test('new versions wait a day, so Renovate proposes only what pnpm will install', () => {
  // pnpm refuses a version published less than a day ago. Without the wait,
  // a weekly batch built hours after a release fails at install in every CI job.
  assert.equal(config.minimumReleaseAge, '1 day')
  // Strict keeps a too-new version out of the PR, not just flagged in it.
  assert.equal(config.internalChecksFilter, 'strict')
})
