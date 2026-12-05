/**
 * The links between a plan's tests, checked against each other and against
 * the variant's saved tests (ADR 0041): which labels each test provides and
 * requires once saved, which test provides each label, and every way a link
 * can be wrong (`planLinkIssues`).
 *
 * Here, in the plans module, because these read only the plan and the
 * saved tests handed in, and both the planner's `done` and the plan audit
 * need them. They lived in the planner's `done` tool, so the audit imported
 * from a tool: planner checks must not depend on audit-owned code, and the
 * audit should not depend on a tool. The message the planner reads stays on
 * the application side (`planLinkProblems`).
 */
import { PLANNED_DATA_FIELD_SOURCES, sanitizeOwnCopies, type IOwnCopy } from '@server/db/models/plannedDataField.js'
import { isValidStateId, ownCopyChain, walkChain, type ProviderFieldDescriptor } from '@server/domain/testCases/index.js'

/** A saved test or setup step that provides a label, as the plan check
 * reads it. `requires` holds the labels its own links point to; `fields`
 * the data fields it declares, which a `from` can name (ADR 0041).
 * `unlinkedRequires` holds the labels of prerequisite tests it linked to
 * that were deleted: the save step links it to a new test with the label,
 * so the loop check counts them. */
export interface SavedProvider {
  name: string
  type: 'test' | 'fixture'
  stateId: string
  requires: string[]
  unlinkedRequires?: string[]
  fields?: ProviderFieldDescriptor[]
}

/** A saved test that a same-named plan test leaves as it is: the save step
 * drops the repeat and keeps the saved test's links, adding only a label
 * it lacks. `requires` holds the labels its links point to, and `fields`
 * the data fields it keeps. */
export interface KeptSavedTest {
  name: string
  stateId?: string
  requires: string[]
  fields?: ProviderFieldDescriptor[]
  /** The own copies it asks for, kept when the plan sends none. */
  ownCopies?: IOwnCopy[]
  /** A used-up (consumed) test the planner re-plans under its exact name.
   * The save writes it over with the Requires sent, and keeps its saved
   * label when the plan leaves it out, so the check counts that shape. */
  replanned?: boolean
}

/**
 * One broken link in a plan, as `planLinkIssues` finds it (ADR 0041).
 * `testName` is the plan test it is about and `label` the label, where the
 * kind has one; a label two tests provide names every test, and a loop
 * names each test and label in it. The planner's `done` reads these as
 * one message through `planLinkProblems`; the plan grader reads the list.
 */
export type PlanLinkIssue =
  /** A Provides or Requires label on a template with prerequisite tests
   * turned off. Only ever found alone: the other kinds aren't checked. */
  | { kind: 'prerequisites-off'; testName: string }
  /** A Provides label not in the entity:state form. */
  | { kind: 'provides-form'; testName: string; label: string }
  /** A Requires label not in the entity:state form. */
  | { kind: 'requires-form'; testName: string; label: string }
  /** A re-sent saved test sent with a label other than its saved one. */
  | { kind: 'saved-label-kept'; testName: string; label: string; savedLabel: string }
  /** A re-sent saved test sent with Requires other than its saved ones. */
  | { kind: 'saved-requires-kept'; testName: string; savedRequires: string[] }
  /** Two or more plan tests provide one label. */
  | { kind: 'second-provider'; label: string; testNames: string[] }
  /** A plan test provides a label a different saved test provides. */
  | { kind: 'saved-provider'; testName: string; label: string; savedName: string }
  /** A Requires that neither the plan nor the saved tests provide. */
  | { kind: 'nothing-provides'; testName: string; label: string }
  /** A test that requires the label it provides. */
  | { kind: 'requires-itself'; testName: string; label: string }
  /** Tests that require each other in a loop, in order. */
  | { kind: 'loop'; loop: Array<{ testName: string; label: string }> }
  /** A data field with both a `from` and `source: 'handOn'`. */
  | { kind: 'from-and-hand-on'; testName: string; key: string }
  /** A `from` or `handOn` field of `kind: 'file'`: only text is handed on. */
  | { kind: 'hand-on-file'; testName: string; key: string }
  /** A `handOn` field on a test with no Provides label to hand it on under. */
  | { kind: 'hand-on-without-label'; testName: string; key: string }
  /** A `from` naming a label outside the test's own chain. */
  | { kind: 'from-outside-chain'; testName: string; key: string; label: string }
  /** A `from` naming a key the test providing the label doesn't declare. */
  | { kind: 'from-unknown-key'; testName: string; key: string; label: string; providerName: string; fromKey: string }
  /** A `from` naming a field that takes its own value from another test. */
  | { kind: 'from-chained'; testName: string; key: string; label: string; providerName: string; fromKey: string }
  /** A `from` naming a file field. */
  | { kind: 'from-file-field'; testName: string; key: string; label: string; providerName: string; fromKey: string }
  /** A test with a Provides label asking for its own copy of a chain. */
  | { kind: 'own-copy-on-provider'; testName: string; label: string }
  /** An own copy of a label the test doesn't require. */
  | { kind: 'own-copy-not-required'; testName: string; label: string }
  /** An own-copy detail for a label outside the chain the test copies. */
  | { kind: 'own-copy-detail-outside-copy'; testName: string; label: string }
  /** An own-copy detail naming a key the test providing its label doesn't declare. */
  | { kind: 'own-copy-detail-unknown-key'; testName: string; label: string; key: string; providerName: string }
  /** An own-copy detail for a field that test doesn't type in: one it hands
   * on, takes from another test, uploads as a file, or only checks. */
  | { kind: 'own-copy-detail-not-typed'; testName: string; label: string; key: string; providerName: string; why: 'handOn' | 'from' | 'file' | 'checked' }
  /** Two own-copy details setting one field to different values. */
  | { kind: 'own-copy-detail-conflict'; testName: string; label: string; key: string }
  /** A `from` naming a label the test reaches both through its own copy
   * and through a chain it shares, so which run to read isn't clear. */
  | { kind: 'own-copy-ambiguous-from'; testName: string; key: string; label: string }

/** A plan test as the link check reads it. */
type PlanTest = { name?: string; type?: string; stateId?: unknown; stateRequires?: unknown; plannedDataFields?: unknown; ownCopies?: unknown }

/** Every test in a plan, across its suites. */
function planTestsOf(plan: unknown): PlanTest[] {
  const suites = (plan as { suites?: Array<{ tests?: PlanTest[] }> } | undefined)?.suites ?? []
  return suites.flatMap(suite => suite.tests ?? [])
}

const nameOf = (t: PlanTest) => t.name ?? '(unnamed test)'
const providesOf = (t: PlanTest) => (typeof t.stateId === 'string' ? t.stateId.trim() : '')
// A label that was sent is checked even when it is blank: only a field
// left out means "no label". Otherwise a blank label is dropped at save
// instead of going back to the planner.
const requiresOf = (t: PlanTest) => (Array.isArray(t.stateRequires) ? t.stateRequires : [])
  .filter((r): r is string => typeof r === 'string')
  .map(r => r.trim())

/**
 * What one plan test's label and Requires will be once saved. A re-sent
 * saved test (named in `keptByName`) keeps its saved label if it has one,
 * and its saved Requires if it has any, gaining the ones sent only where
 * it has none. A re-planned test's Requires are written over with the
 * ones sent. Every other test is saved as sent. The one rule for this:
 * `planLinkIssues` checks the links it gives, and `planLinksOnceSaved`
 * hands them to the plan grader.
 */
function linksOnceSaved(t: PlanTest, keptByName: ReadonlyMap<string, KeptSavedTest>) {
  const savedTest = t.type !== 'fixture' && t.name !== undefined ? keptByName.get(t.name) : undefined
  const sent = providesOf(t)
  const savedRequires = savedTest && !savedTest.replanned ? savedTest.requires : []
  return {
    savedTest,
    savedRequires,
    provides: savedTest ? (savedTest.stateId ?? sent) : sent,
    requires: savedTest && savedRequires.length > 0 ? savedRequires : requiresOf(t),
  }
}

/** Each plan test's name, type, label and Requires as they will be saved
 * (`linksOnceSaved`), in plan order. Labels are as sent, so one not in the
 * entity:state form is still here: a reader checks it with
 * `isValidStateId`, as `planLinkIssues` does. */
export function planLinksOnceSaved(
  plan: unknown,
  kept: readonly KeptSavedTest[],
): Array<{ name: string; type?: string; provides: string; requires: string[] }> {
  const keptByName = new Map(kept.map(k => [k.name, k]))
  return planTestsOf(plan).map(t => {
    const { provides, requires } = linksOnceSaved(t, keptByName)
    return { name: nameOf(t), ...(t.type !== undefined ? { type: t.type } : {}), provides, requires }
  })
}

/**
 * Which test provides each label once the plan is saved (ADR 0041): the
 * variant's saved test, unless a plan test provides the same label, in
 * which case the plan test stands in for it, as the save links a Requires
 * to the plan's own provider before a saved one. With two plan tests for
 * one label, which `done` refuses, the later one is used. Only plan labels
 * in the entity:state form count. Saved labels come first in the map, so a
 * reader walks the labels in a fixed order. The one rule for this:
 * `planLinkIssues` checks Requires and loops against it, and the plan
 * grader counts the tests toward the limit by it.
 */
export function providersOnceSaved<T extends { provides: string }>(
  planTests: readonly T[],
  saved: readonly SavedProvider[],
): Map<string, { planTest: T } | { saved: SavedProvider }> {
  const byLabel = new Map<string, { planTest: T } | { saved: SavedProvider }>()
  for (const s of saved) byLabel.set(s.stateId, { saved: s })
  for (const t of planTests) {
    if (isValidStateId(t.provides)) byLabel.set(t.provides, { planTest: t })
  }
  return byLabel
}

/**
 * Every broken link in a plan, in the order `planLinkProblems` lists them,
 * or an empty list when every link holds (ADR 0041). The one link check:
 * the planner's `done` and the plan grader both read it.
 *
 * It refuses a label not in `entity:state` form, a second test for one
 * label, a Requires nothing provides, a test that requires its own label,
 * and any loop. Saved tests count: a new test can't provide a label a saved
 * test already provides, and a loop can run through saved tests.
 *
 * Re-sending a saved test by its exact name is not a second provider: the
 * save step treats it as the same test. A setup step re-sent with a saved
 * setup step's label is the same step too, since setup steps are saved by
 * their label. The label rule itself is `isValidStateId`, not a copy.
 *
 * With `planPrerequisiteTests` false (a template with "Automatically plan
 * prerequisite tests" cleared), any Provides or Requires label is an issue
 * instead.
 *
 * The check runs on the links that will be saved, not only the ones sent.
 * A re-sent test named in `kept` keeps its saved label and Requires if it
 * has them, and gains the ones sent if it has none, so that is what the
 * check counts for it. A changed label or a different set of Requires on
 * it is refused, since the save would not keep either.
 */
export function planLinkIssues(
  plan: unknown,
  saved: readonly SavedProvider[],
  kept: readonly KeptSavedTest[],
  planPrerequisiteTests: boolean,
): PlanLinkIssue[] {
  const tests = planTestsOf(plan)

  // A Create Tests template with "Automatically plan prerequisite tests"
  // cleared: no test may provide or require a state, so any label sends the
  // plan back, before the link rules below have anything to check. A blank
  // one saves nothing, so it passes.
  if (!planPrerequisiteTests) {
    return tests
      .filter(t => providesOf(t) !== '' || requiresOf(t).some(r => r !== '')
        || planFieldsOf(t).some(f => f.hasFrom || f.source === 'handOn')
        || (sanitizeOwnCopies(t.ownCopies)?.length ?? 0) > 0)
      .map(t => ({ kind: 'prerequisites-off', testName: nameOf(t) }))
  }
  const issues: PlanLinkIssue[] = []

  for (const t of tests) {
    const provides = providesOf(t)
    if (typeof t.stateId === 'string' && !isValidStateId(provides)) issues.push({ kind: 'provides-form', testName: nameOf(t), label: provides })
    for (const r of requiresOf(t)) {
      if (!isValidStateId(r)) issues.push({ kind: 'requires-form', testName: nameOf(t), label: r })
    }
  }

  // What each plan test will be once saved. A re-sent saved test keeps its
  // saved links and label; every other test is saved as sent.
  const keptByName = new Map(kept.map(k => [k.name, k]))
  const effective = tests.map(t => {
    const { savedTest, savedRequires, provides, requires } = linksOnceSaved(t, keptByName)
    const sent = providesOf(t)
    if (savedTest?.stateId && sent && sent !== savedTest.stateId) {
      issues.push({ kind: 'saved-label-kept', testName: nameOf(t), label: sent, savedLabel: savedTest.stateId })
    }
    // A saved test with Requires keeps them, and a different set is
    // refused, since the save would not keep it.
    const sentRequires = requiresOf(t)
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x))
    if (savedTest && savedRequires.length > 0 && sentRequires.length > 0 && !sameSet([...new Set(sentRequires)], savedRequires)) {
      issues.push({ kind: 'saved-requires-kept', testName: nameOf(t), savedRequires })
    }
    return { t, name: nameOf(t), provides, requires }
  })

  // One test per label, in the plan and against what is saved.
  const planProviders = new Map<string, typeof effective>()
  for (const e of effective) {
    if (!isValidStateId(e.provides)) continue
    planProviders.set(e.provides, [...(planProviders.get(e.provides) ?? []), e])
  }
  const savedByLabel = new Map(saved.map(s => [s.stateId, s]))
  for (const [label, providers] of planProviders) {
    if (providers.length > 1) {
      issues.push({ kind: 'second-provider', label, testNames: providers.map(e => e.name) })
    }
    const savedProvider = savedByLabel.get(label)
    if (!savedProvider) continue
    for (const e of providers) {
      // The same test only when neither is a setup step: a normal test sent
      // under a saved setup step's name would turn that step into a test.
      const sameTest = savedProvider.name === e.t.name && savedProvider.type !== 'fixture' && e.t.type !== 'fixture'
      const sameSetupStep = savedProvider.type === 'fixture' && e.t.type === 'fixture'
      if (!sameTest && !sameSetupStep) {
        issues.push({ kind: 'saved-provider', testName: e.name, label, savedName: savedProvider.name })
      }
    }
  }

  // Every Requires has a provider, in the plan or saved.
  const providers = providersOnceSaved(effective, saved)
  for (const e of effective) {
    for (const r of e.requires) {
      if (!isValidStateId(r) || providers.has(r)) continue
      issues.push({ kind: 'nothing-provides', testName: e.name, label: r })
    }
  }

  // Self-links, then loops across new and saved tests, each label's
  // links being its provider's once saved.
  for (const e of effective) {
    if (isValidStateId(e.provides) && e.requires.filter(isValidStateId).includes(e.provides)) {
      issues.push({ kind: 'requires-itself', testName: e.name, label: e.provides })
    }
  }
  // Every link once the plan is saved, by label: plan tests' Requires,
  // saved tests' links, and each deleted-prerequisite note resolved by its
  // label to whichever test provides it once saved, saved or new (the save
  // step links a note to it when it can). A label nothing provides adds no
  // link. A plan test with a saved provider's label is that saved test sent
  // again, and the save keeps its notes.
  const graph = new Map<string, string[]>()
  const nameByLabel = new Map<string, string>()
  const notesByLabel = new Map(saved.map(s => [s.stateId, s.unlinkedRequires ?? []]))
  const savedRequiresByLabel = new Map(saved.map(s => [s.stateId, new Set(s.requires)]))
  const savedLabels = new Set(saved.map(s => s.stateId))
  // The links this plan adds: a Requires a plan test has that its saved row
  // doesn't, and a note whose label a test new in this plan provides.
  const addedLinks: Array<[string, string]> = []
  for (const [label, provider] of providers) {
    const notes = notesByLabel.get(label) ?? []
    const requires = 'planTest' in provider ? provider.planTest.requires.filter(isValidStateId) : provider.saved.requires
    graph.set(label, [...requires, ...notes].filter(r => r !== label))
    nameByLabel.set(label, 'planTest' in provider ? provider.planTest.name : provider.saved.name)
    if ('planTest' in provider) {
      const before = savedRequiresByLabel.get(label) ?? new Set<string>()
      for (const r of requires) if (r !== label && !before.has(r)) addedLinks.push([label, r])
    }
    for (const n of notes) if (n !== label && !savedLabels.has(n) && providers.has(n)) addedLinks.push([label, n])
  }
  // A loop is refused when a link this plan adds closes one: the test it
  // points at can already reach the test that asks. Checked link by link,
  // so no loop hides behind another one sharing its tests. A loop the
  // saved tests already make, through a note the relink kept so as not to
  // close it, has no added link in it and isn't this plan's to fix.
  const pathFrom = (start: string, goal: string): string[] | undefined => {
    const cameFrom = new Map<string, string>([[start, start]])
    const queue = [start]
    while (queue.length > 0) {
      const at = queue.shift()!
      if (at === goal) {
        const path = [at]
        for (let step = at; step !== start; ) { step = cameFrom.get(step)!; path.unshift(step) }
        return path
      }
      for (const next of graph.get(at) ?? []) {
        if (!cameFrom.has(next)) { cameFrom.set(next, at); queue.push(next) }
      }
    }
    return undefined
  }
  const reported = new Set<string>()
  for (const [from, to] of addedLinks) {
    const back = pathFrom(to, from)
    if (!back) continue
    const loop = [from, ...back.slice(0, -1)]
    const key = [...new Set(loop)].sort().join('|')
    if (reported.has(key)) continue
    reported.add(key)
    issues.push({ kind: 'loop', loop: loop.map(l => ({ testName: nameByLabel.get(l) ?? l, label: l })) })
  }

  // Values handed on between tests (ADR 0041), checked on the fields as
  // they will be saved, like the links (`fieldsOnceSaved`). The test that
  // provides a label once saved is found by the same rule as the Requires
  // check (`providersOnceSaved`).
  const providerFieldsOf = (label: string): { name: string; fields: ProviderFieldDescriptor[] } | undefined => {
    const provider = providers.get(label)
    if (!provider) return undefined
    if ('saved' in provider) return { name: provider.saved.name, fields: provider.saved.fields ?? [] }
    return { name: provider.planTest.name, fields: fieldsOnceSaved(provider.planTest.t, keptByName) }
  }
  for (const e of effective) {
    // A test's chain: the labels it requires, and theirs, through slice 1's
    // walk over the same links the loop check reads.
    const chain = new Set([...e.requires, ...walkChain(e.requires, label => graph.get(label))])
    for (const f of fieldsOnceSaved(e.t, keptByName)) {
      const from = f.from
      if (from && f.source === 'handOn') issues.push({ kind: 'from-and-hand-on', testName: e.name, key: f.key })
      if ((from || f.source === 'handOn') && f.kind === 'file') issues.push({ kind: 'hand-on-file', testName: e.name, key: f.key })
      // The helper hands a value on under the test's own label, as it will
      // be saved; with none, nothing can read it.
      if (f.source === 'handOn' && !from && !isValidStateId(e.provides)) issues.push({ kind: 'hand-on-without-label', testName: e.name, key: f.key })
      if (!from) continue
      if (!chain.has(from.stateId)) {
        issues.push({ kind: 'from-outside-chain', testName: e.name, key: f.key, label: from.stateId })
        continue
      }
      const provider = providerFieldsOf(from.stateId)
      // A required label nothing provides is already its own issue above.
      if (!provider) continue
      const where = { testName: e.name, key: f.key, label: from.stateId, providerName: provider.name, fromKey: from.key }
      const target = provider.fields.find(p => p.key === from.key)
      if (!target) issues.push({ kind: 'from-unknown-key', ...where })
      else if (target.hasFrom) issues.push({ kind: 'from-chained', ...where })
      else if (target.kind === 'file') issues.push({ kind: 'from-file-field', ...where })
    }
  }

  // Own copies (ADR 0041), on the copies as they will be saved. A test's
  // copy is one private chain: the labels it copies and everything they
  // need, walked over the same links as above. The labels it requires but
  // doesn't copy, and theirs, are read from the shared run.
  for (const e of effective) {
    const copies = ownCopiesOnceSaved(e.t, keptByName)
    if (copies.length === 0) continue
    if (isValidStateId(e.provides)) {
      issues.push({ kind: 'own-copy-on-provider', testName: e.name, label: e.provides })
      continue
    }
    const copied = new Set<string>()
    for (const c of copies) {
      if (e.requires.includes(c.stateId)) copied.add(c.stateId)
      else issues.push({ kind: 'own-copy-not-required', testName: e.name, label: c.stateId })
    }
    // The run's own rule for which labels a copy runs. A copied label nothing
    // provides is in no chain; its own issue is already above.
    const ownChain = ownCopyChain(copied, label => graph.get(label))
    const sharedRoots = e.requires.filter(r => !copied.has(r))
    const sharedChain = new Set([...sharedRoots, ...walkChain(sharedRoots, label => graph.get(label))])
    const valueByField = new Map<string, string>()
    for (const d of copies.flatMap(c => c.details ?? [])) {
      if (!ownChain.has(d.stateId) && !copied.has(d.stateId)) {
        issues.push({ kind: 'own-copy-detail-outside-copy', testName: e.name, label: d.stateId })
        continue
      }
      // A field set twice is checked once: the same value again is fine,
      // and a different one is refused once, however many details repeat it.
      const field = `${d.stateId} ${d.key}`
      const before = valueByField.get(field)
      if (before !== undefined) {
        if (before !== d.value && !issues.some(i => i.kind === 'own-copy-detail-conflict' && i.testName === e.name && `${i.label} ${i.key}` === field)) {
          issues.push({ kind: 'own-copy-detail-conflict', testName: e.name, label: d.stateId, key: d.key })
        }
        continue
      }
      valueByField.set(field, d.value)
      const provider = providerFieldsOf(d.stateId)
      // A label nothing provides is already its own issue above.
      if (!provider) continue
      const where = { testName: e.name, label: d.stateId, key: d.key, providerName: provider.name }
      const targets = provider.fields.filter(f => f.key === d.key)
      if (targets.length === 0) {
        issues.push({ kind: 'own-copy-detail-unknown-key', ...where })
        continue
      }
      const why = targets.some(f => f.source === 'handOn') ? 'handOn'
        : targets.some(f => f.hasFrom) ? 'from'
          : targets.some(f => f.kind === 'file') ? 'file'
            : targets.some(f => f.source === 'fill') ? undefined : 'checked'
      if (why) issues.push({ kind: 'own-copy-detail-not-typed', ...where, why })
    }
    for (const f of fieldsOnceSaved(e.t, keptByName)) {
      if (f.from && ownChain.has(f.from.stateId) && sharedChain.has(f.from.stateId)) {
        issues.push({ kind: 'own-copy-ambiguous-from', testName: e.name, key: f.key, label: f.from.stateId })
      }
    }
  }

  return issues
}

/** A plan test's own copies as they will be saved: the ones sent, read by
 * the shredder's own reader (`sanitizeOwnCopies`), or, when a re-sent saved
 * test sends none, the ones it keeps. The save writes the sent ones over
 * the saved test's, so a plan can ask for a copy on a test that is already
 * saved. */
function ownCopiesOnceSaved(t: PlanTest, keptByName: ReadonlyMap<string, KeptSavedTest>): IOwnCopy[] {
  const sent = sanitizeOwnCopies(t.ownCopies) ?? []
  if (sent.length > 0) return sent
  const keptTest = t.type !== 'fixture' && t.name !== undefined ? keptByName.get(t.name) : undefined
  return keptTest && !keptTest.replanned ? (keptTest.ownCopies ?? []) : []
}

/** A plan test's data fields as sent, as descriptors: its `from` is kept
 * when it is a well-formed `{ stateId, key }`. The `done` schema checks the
 * shape; this reads leniently, so a plan the check runs on before parsing
 * can't make it throw. A field with no key or an unknown source is left
 * out, as the shredder leaves it out. */
function planFieldsOf(t: { plannedDataFields?: unknown }): ProviderFieldDescriptor[] {
  if (!Array.isArray(t.plannedDataFields)) return []
  return t.plannedDataFields.flatMap((raw: unknown): ProviderFieldDescriptor[] => {
    if (!raw || typeof raw !== 'object') return []
    const f = raw as { key?: unknown; source?: unknown; kind?: unknown; from?: unknown }
    if (typeof f.key !== 'string' || !PLANNED_DATA_FIELD_SOURCES.includes(f.source as never)) return []
    const from = f.from as { stateId?: unknown; key?: unknown } | undefined
    const wellFormed = from && typeof from === 'object' && typeof from.stateId === 'string' && typeof from.key === 'string'
    return [{
      key: f.key.trim(),
      source: f.source as ProviderFieldDescriptor['source'],
      kind: f.kind === 'file' ? 'file' : 'text',
      hasFrom: Boolean(from),
      ...(wellFormed ? { from: { stateId: (from.stateId as string).trim(), key: (from.key as string).trim() } } : {}),
    }]
  })
}

/** A plan test's data fields as they will be saved: a re-sent saved test
 * keeps its saved fields, since the save drops the repeat; every other test,
 * a re-planned one included, is saved as sent. The one rule for which fields
 * the `from` check reads, for a test and for the test it names alike. */
function fieldsOnceSaved(t: PlanTest, keptByName: ReadonlyMap<string, KeptSavedTest>): ProviderFieldDescriptor[] {
  const keptTest = t.type !== 'fixture' && t.name !== undefined ? keptByName.get(t.name) : undefined
  return keptTest && !keptTest.replanned ? (keptTest.fields ?? []) : planFieldsOf(t)
}
