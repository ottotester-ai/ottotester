/**
 * State-fixture dependency-graph utilities.
 *
 * State fixtures can chain via `stateRequires` — e.g., `order:paid`
 * depends on `order:submitted` having already run. The persistence
 * layer (`planner.ts`'s three-pass) topologically sorts these chains
 * and rejects cycles before any rows are committed; the runtime
 * dispatcher does a defense-in-depth sort at config-write time.
 *
 * This module is the SHARED implementation for both seams. Pure
 * functions, no I/O, no Mongoose. Unit-testable against any
 * representation that exposes `(stateId, requires[])` tuples.
 *
 * A normal test can provide a label too since ADR 0041 (a prerequisite
 * test), so callers pass saved and new rows of either type together. The
 * same graph also orders the generator's work list (`orderByLinks`) and
 * splits a run into Playwright projects (`buildRunGroups`).
 */

import type { CopyRef } from '@server/db/models/plannedDataField.js'

/** Minimum shape needed to detect cycles + topo-sort state fixtures.
 * The planner-output stage uses the in-flight plan; the dispatcher
 * uses persisted TestCase rows. Both can flatten into this shape. */
export interface StateFixtureNode {
  /** Canonical `entity:state` identifier. */
  stateId: string
  /** Identities this fixture itself requires before it can run.
   * May be empty. Order is preserved (used for diagnostic output
   * when a cycle includes this node). */
  stateRequires: string[]
}

/** Result of cycle detection. `cycles` carries one entry per
 * detected cycle — most plans will have at most one, but malformed
 * authoring can produce several disjoint loops, and the operator
 * benefits from seeing all of them at once. Each cycle is the path
 * of stateIds in encounter order (the first node repeats at the
 * end so the diagnostic reads as `A → B → C → A`). */
export interface CycleReport {
  hasCycle: boolean
  /** Each detected cycle as an ordered path of stateIds with the
   * first node duplicated at the end. Empty when `hasCycle` is
   * false. */
  cycles: string[][]
  /** Convenience — pre-formatted diagnostic for operator-facing
   * error messages. Empty when `hasCycle` is false. */
  message: string
}

/** Detect cycles in a state-fixture dependency graph using
 * iterative DFS with a visit-stack. Iterative (not recursive) so
 * deep chains can't blow the call stack — Node's default is
 * ~10k frames, and a state-machine graph could theoretically
 * approach that with chained fixtures.
 *
 * The graph is `Map<stateId, requires[]>`. Edges pointing to
 * nodes not present in the map are treated as "external" and
 * skipped — those represent fixtures the LLM referenced that
 * don't exist in this plan; the resolver layer surfaces those
 * as separate validation errors (unresolved dependency).
 *
 * Returns ALL cycles found, not just the first. Two disjoint
 * cycles (A→B→A and C→D→C) are both reported so the operator
 * can fix them in one editing pass.
 *
 * Pure function — no logging, no throws. The caller decides
 * what to do with the report. */
export function detectCycles(nodes: StateFixtureNode[]): CycleReport {
  // Build the adjacency map. Dedup by stateId — a malformed plan
  // with two nodes carrying the same stateId would be caught at
  // persistence by the partial unique index, but here we're
  // upstream of that, so keep the FIRST occurrence (matches Mongo
  // upsert ordering).
  const graph = new Map<string, string[]>()
  for (const node of nodes) {
    if (!graph.has(node.stateId)) {
      graph.set(node.stateId, node.stateRequires ?? [])
    }
  }

  const VISITING = 1
  const VISITED = 2
  const state = new Map<string, number>()
  const cycles: string[][] = []
  // Track the cycles we've already reported (by their canonical
  // rotation) so we don't surface the same loop twice when entered
  // from different starting nodes. Canonical = the rotation that
  // begins at the smallest-lexicographic node in the cycle.
  const seenCycles = new Set<string>()

  // Iterative DFS frame. `requireIndex` is the next index into
  // `requires` we'll explore for this node when we resume it.
  interface Frame {
    stateId: string
    requires: string[]
    requireIndex: number
  }

  function canonicalKey(cycle: string[]): string {
    // Cycle is given as A → B → C → A. Drop the trailing
    // duplicate, rotate so the lexicographically smallest node
    // is first, then re-attach the duplicate.
    const ring = cycle.slice(0, -1)
    if (ring.length === 0) return ''
    let minIdx = 0
    for (let i = 1; i < ring.length; i++) {
      if (ring[i]! < ring[minIdx]!) minIdx = i
    }
    const rotated = [...ring.slice(minIdx), ...ring.slice(0, minIdx)]
    return rotated.join('→') + '→' + rotated[0]
  }

  for (const root of graph.keys()) {
    if (state.get(root) === VISITED) continue
    // path[] is the current DFS path of fully-entered nodes;
    // pathIndex maps stateId → its index in path for O(1) cycle
    // extraction when a back-edge fires.
    const path: string[] = []
    const pathIndex = new Map<string, number>()
    const stack: Frame[] = [{ stateId: root, requires: graph.get(root) ?? [], requireIndex: 0 }]

    while (stack.length > 0) {
      const top = stack[stack.length - 1]!

      // First time entering this node: mark VISITING + push onto
      // path. (We detect first-entry by the absence of a state
      // marker — VISITING is set lazily here, not when we push
      // the frame, because the frame might have been pushed and
      // immediately rejected when its requireIndex starts past
      // the end. Setting on first iteration covers all cases.)
      if (state.get(top.stateId) === undefined) {
        state.set(top.stateId, VISITING)
        pathIndex.set(top.stateId, path.length)
        path.push(top.stateId)
      }

      if (top.requireIndex >= top.requires.length) {
        // All requires explored — pop, mark VISITED.
        state.set(top.stateId, VISITED)
        pathIndex.delete(top.stateId)
        path.pop()
        stack.pop()
        continue
      }

      const next = top.requires[top.requireIndex]!
      top.requireIndex++

      // Edge to a node outside the graph (unresolved external
      // reference). Skip — separate validation surfaces those.
      if (!graph.has(next)) continue

      const nextState = state.get(next)
      if (nextState === VISITING) {
        // Back-edge → cycle. Extract the loop slice from the
        // current path.
        const startIdx = pathIndex.get(next)!
        const loop = [...path.slice(startIdx), next]
        const key = canonicalKey(loop)
        if (!seenCycles.has(key)) {
          seenCycles.add(key)
          cycles.push(loop)
        }
        // Continue exploring siblings — there may be more cycles
        // in this subtree. Don't recurse into `next` (it's already
        // on the path).
        continue
      }
      if (nextState === VISITED) {
        // Already fully explored from elsewhere; nothing to add.
        continue
      }
      // Unvisited — descend.
      stack.push({ stateId: next, requires: graph.get(next) ?? [], requireIndex: 0 })
    }
  }

  if (cycles.length === 0) {
    return { hasCycle: false, cycles: [], message: '' }
  }

  // Pre-formatted operator-readable diagnostic. Each cycle on its
  // own line; an empty trailing line so embedding in a larger
  // error renders cleanly.
  const lines = ['Cycle(s) detected in state-fixture dependencies:']
  for (const cycle of cycles) {
    lines.push('  ' + cycle.join(' → '))
  }
  lines.push('')
  lines.push('Plan rejected. Resolve the chain(s) above and re-plan.')

  return {
    hasCycle: true,
    cycles,
    message: lines.join('\n'),
  }
}

/** Topologically sort a state-fixture graph. Returns the order
 * fixtures should be dispatched (a dependency appears BEFORE the
 * node that requires it). Throws if the graph contains a cycle
 * — caller should `detectCycles` first if cycle handling matters.
 *
 * Used by both the persistence layer (to validate the chain
 * before writes) and the dispatcher (to emit fixtures in the
 * right order). */
export function topologicalSort(nodes: StateFixtureNode[]): string[] {
  const cycleReport = detectCycles(nodes)
  if (cycleReport.hasCycle) {
    throw new Error(cycleReport.message)
  }
  // Kahn's algorithm — build in-degree map, repeatedly emit zero-
  // in-degree nodes. Stable ordering: process nodes in the order
  // they appear in the input so the result is reproducible for
  // identical inputs.
  //
  // O(V + E) overall: the previous implementation used `Array.includes`
  // (O(n)) inside the seed + dequeue loops and `Array.shift` (O(n) on
  // every dequeue) — total O(V²). For small graphs (10–50 nodes) the
  // difference is invisible, but state-machine plans could easily
  // grow into the hundreds; the Set + head-index pattern keeps the
  // operations constant-time so the sort stays linear.
  const graph = new Map<string, string[]>()
  const inDegree = new Map<string, number>()
  for (const node of nodes) {
    if (!graph.has(node.stateId)) {
      graph.set(node.stateId, [])
      inDegree.set(node.stateId, 0)
    }
  }
  for (const node of nodes) {
    for (const req of node.stateRequires ?? []) {
      if (!graph.has(req)) continue // external dep — skip
      graph.get(req)!.push(node.stateId)
      inDegree.set(node.stateId, (inDegree.get(node.stateId) ?? 0) + 1)
    }
  }

  const result: string[] = []
  const emitted = new Set<string>()
  // Use an Array as a deque with a head-index pointer; avoids the
  // O(n) cost of Array.shift on every dequeue. Cleared via the
  // index, not by splicing.
  const queue: string[] = []
  let head = 0
  // Seed in input-order for determinism. Track enqueued separately
  // so duplicate nodes (same stateId twice in input) don't get
  // enqueued twice.
  const enqueued = new Set<string>()
  for (const node of nodes) {
    if (!enqueued.has(node.stateId) && inDegree.get(node.stateId) === 0) {
      queue.push(node.stateId)
      enqueued.add(node.stateId)
    }
  }

  while (head < queue.length) {
    const id = queue[head]!
    head++
    if (emitted.has(id)) continue
    emitted.add(id)
    result.push(id)
    for (const successor of graph.get(id) ?? []) {
      const remaining = (inDegree.get(successor) ?? 0) - 1
      inDegree.set(successor, remaining)
      if (remaining === 0 && !enqueued.has(successor)) {
        queue.push(successor)
        enqueued.add(successor)
      }
    }
  }

  if (result.length !== graph.size) {
    // Shouldn't happen — detectCycles above would have caught it.
    // Defensive: surface the discrepancy rather than returning a
    // silently incomplete sort.
    throw new Error(
      `topologicalSort: incomplete sort (${result.length} of ${graph.size} nodes). ` +
      'Likely an internal bug in cycle detection — please report.',
    )
  }
  return result
}

/**
 * The one walk up a chain (ADR 0041): every id reachable from `startIds`
 * through `linksOf`, links of links included, not counting the start ids
 * themselves unless a link leads back to one. `linksOf` returns undefined
 * for an id it doesn't know, which ends the walk there. Every walk up a
 * test's links calls this: a test's prerequisite chain, the
 * rows a counted test brings along, the prerequisites a skipped test
 * waited for, and, over links turned around, the rows that need a deleted
 * test (`rowsNeeding`).
 */
export function walkChain(
  startIds: Iterable<string>,
  linksOf: (id: string) => readonly string[] | undefined,
): string[] {
  const starts = [...startIds]
  const found = new Set<string>()
  const pending = starts.flatMap(id => [...(linksOf(id) ?? [])])
  while (pending.length > 0) {
    const id = pending.pop()!
    if (found.has(id)) continue
    const links = linksOf(id)
    if (links === undefined) continue
    found.add(id)
    pending.push(...links)
  }
  return [...found]
}

/** The `linksOf` for `walkChain` over rows loaded by id: each row's
 * `dependencies`, and undefined for an id that wasn't loaded, which ends
 * the walk there. */
export function linksFromRows(
  rowsById: ReadonlyMap<string, { dependencies?: readonly string[] }>,
): (id: string) => readonly string[] | undefined {
  return id => (rowsById.has(id) ? rowsById.get(id)!.dependencies ?? [] : undefined)
}

/** The links up `id`'s chain, `id`'s own included, to a row `rowsById`
 * doesn't hold: a prerequisite that no longer exists, or one the reader
 * left out because it is in another workspace. `walkChain` passes over
 * such a link silently, so without this a test would run without the
 * setup it needs. Each id once. */
export function unreadLinksIn(
  id: string,
  rowsById: ReadonlyMap<string, { dependencies?: readonly string[] }>,
): string[] {
  const reached = [id, ...walkChain([id], linksFromRows(rowsById))]
  const unread = reached.flatMap(row => (rowsById.get(row)?.dependencies ?? []).filter(dep => !rowsById.has(dep)))
  return [...new Set(unread)]
}

/** Every row that needs one of `ids` to run first, directly or through
 * another row (ADR 0041): `walkChain` over the links turned around. `ids`
 * themselves are left out. Rows that link straight to one come first, the
 * rest after, each in `rows` order. `rows` must hold every row that links
 * into the chain; the repository loads them once. What a delete warns
 * about and blocks. */
export function rowsNeeding<R extends { _id: string; dependencies?: readonly string[] }>(
  ids: readonly string[],
  rows: readonly R[],
): R[] {
  const dependentsOf = new Map<string, string[]>()
  for (const row of rows) {
    for (const dep of row.dependencies ?? []) dependentsOf.set(dep, [...(dependentsOf.get(dep) ?? []), row._id])
  }
  const start = new Set(ids)
  const reached = new Set(walkChain(ids, id => dependentsOf.get(id) ?? []))
  const linksStraight = (row: R) => (row.dependencies ?? []).some(dep => start.has(dep))
  const needing = rows.filter(row => reached.has(row._id) && !start.has(row._id))
  return [...needing.filter(linksStraight), ...needing.filter(row => !linksStraight(row))]
}

/** Every deleted-prerequisite note still open in a row's chain, itself
 * included, once per label, its own first: the one rule for whether a
 * deleted prerequisite test cuts a test or setup step off, and what its
 * block reason names (ADR 0041). Empty when nothing is missing. `rowsById`
 * must hold the chain. */
export function deletedPrerequisitesIn(
  id: string,
  rowsById: ReadonlyMap<string, { dependencies?: readonly string[]; deletedPrerequisites?: ReadonlyArray<{ stateId: string; name: string }> }>,
): Array<{ stateId: string; name: string }> {
  const byLabel = new Map<string, { stateId: string; name: string }>()
  for (const dep of [id, ...walkChain([id], linksFromRows(rowsById))]) {
    for (const note of rowsById.get(dep)?.deletedPrerequisites ?? []) {
      if (!byLabel.has(note.stateId)) byLabel.set(note.stateId, { stateId: note.stateId, name: note.name })
    }
  }
  return [...byLabel.values()]
}

/** The ids up `id`'s chain whose rows `keep` accepts, in the order the
 * walk finds them, never `id` itself. `rowsById` must hold every row the
 * chain reaches, or the walk stops short. Callers choose the rows: the
 * run folder wants prerequisite tests only, the healer every row that
 * provides a label. */
export function chainOf<R extends { dependencies?: readonly string[] }>(
  id: string,
  rowsById: ReadonlyMap<string, R>,
  keep: (row: R) => boolean,
): string[] {
  return walkChain([id], linksFromRows(rowsById)).filter(dep => dep !== id && keep(rowsById.get(dep)!))
}

/** `ids` and every row their links reach, links of links included, by id,
 * read one level at a time through `findByIds`. The one chain read: the
 * run folder's walk (`loadChainRows`) and the repository's checks on
 * deleted prerequisite tests both use it, each with its own reader. */
export async function readChainRows<R extends { _id: string; dependencies?: readonly string[] }>(
  ids: readonly string[],
  findByIds: (ids: string[]) => Promise<R[]>,
): Promise<Map<string, R>> {
  const seen = new Set(ids)
  const byId = new Map<string, R>()
  let frontier = [...seen]
  while (frontier.length > 0) {
    const rows = await findByIds(frontier)
    const next: string[] = []
    for (const row of rows) {
      byId.set(row._id, row)
      for (const dep of row.dependencies ?? []) {
        if (!seen.has(dep)) { seen.add(dep); next.push(dep) }
      }
    }
    frontier = next
  }
  return byId
}

/** The one way to turn link ids into labels: the label of each linked row
 * that provides one, once each, in link order. A link to a row with no
 * label, such as a sign-in step, is not a Requires and is left out. */
export function linkLabels(linkIds: readonly string[] | undefined, labelById: ReadonlyMap<string, string>): string[] {
  return [...new Set((linkIds ?? []).map(id => labelById.get(id)).filter((l): l is string => !!l))]
}

/** The one chain-order sort: each row after every row in the list it
 * needs, keyed by `keyOf`, and rows keep their input order otherwise.
 * Needs pointing outside the list are ignored, since nothing in it can be
 * ordered against them.
 *
 * Reuses `topologicalSort`. A loop, which the plan check refuses before
 * anything is saved, leaves the input order as it is rather than throwing:
 * the order then is no worse than before chains existed. */
export function chainOrder<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
  needsOf: (row: T) => readonly string[] | undefined,
): T[] {
  let order: string[]
  try {
    order = topologicalSort(rows.map(r => ({ stateId: keyOf(r), stateRequires: [...(needsOf(r) ?? [])] })))
  } catch {
    return [...rows]
  }
  const rank = new Map(order.map((key, i) => [key, i]))
  return [...rows].sort((a, b) => (rank.get(keyOf(a)) ?? 0) - (rank.get(keyOf(b)) ?? 0))
}

/** Rows in chain order by their links (`chainOrder` keyed by id), so
 * prerequisite tests and older setup steps are ordered by one rule.
 *
 * Ordered by the whole chain, not only direct links: `linksOf` gives the
 * links of rows outside the list, so "Create an employee" still goes
 * before "Terminate an employee" when the saved "Make the employee active"
 * between them is not in the list. */
export function orderByLinks<T extends { _id: string; dependencies?: string[] }>(
  rows: readonly T[],
  linksOf: (id: string) => readonly string[] | undefined = () => undefined,
): T[] {
  const lookup = chainLookup(rows, linksOf)
  const inList = new Set(rows.map(r => r._id))
  return chainOrder(rows, r => r._id, r => walkChain([r._id], lookup).filter(id => inList.has(id) && id !== r._id))
}

/** How a walk finds a row's links: from the list first, then `linksOf`
 * for rows outside it. */
function chainLookup<T extends { _id: string; dependencies?: string[] }>(
  rows: readonly T[],
  linksOf: (id: string) => readonly string[] | undefined,
): (id: string) => readonly string[] | undefined {
  const byId = new Map(rows.map(r => [r._id, r]))
  return id => (byId.has(id) ? byId.get(id)!.dependencies ?? [] : linksOf(id))
}

/** One row as the run groups read it: its spec file under the run folder
 * (`tests/...`), its label if it provides one, its links, its name for a
 * plain message, the Requires whose chain it runs on its own, and the
 * sign-in steps it needs itself (`signIns`, by id). `maySignIn` names the
 * ones it may need and no one can say: it waits for those too, except where
 * that would close a loop (`settleSignIns`). `testCaseIds` names the tests
 * in its file when they are not just the row, as in a skip-the-rest
 * bundle. */
export interface RunGroupRow {
  _id: string
  name?: string
  type?: 'test' | 'fixture'
  file?: string
  stateId?: string
  dependencies?: string[]
  ownCopies?: ReadonlyArray<{ stateId: string }>
  signIns?: readonly string[]
  maySignIn?: readonly string[]
  testCaseIds?: readonly string[]
}

/** A sign-in step as the run groups read it. `signIns` are the other
 * sign-in steps it needs first, such as one whose saved session its own
 * script opens, and `maySignIn` the ones it may need, as a row's. */
export interface SignInStepRow {
  _id: string
  name: string
  role?: string
  file: string
  dependencies?: string[]
  signIns?: readonly string[]
  maySignIn?: readonly string[]
}

/** A sign-in step the run runs, as a Playwright project of its own, after
 * the projects named in `dependsOn`. Carries the step's id, name and role
 * as data. */
export interface RunSignIn {
  name: string
  file: string
  dependsOn: string[]
  testCaseId: string
  stepName: string
  role?: string
}

/** A set of spec files the run runs as one Playwright project, after the
 * projects named in `dependsOn`. Also carries, as data, the label its test
 * provides (a Provides group), the labels its tests require, the sign-in
 * steps they need themselves (`signIns`, by id), its tests' ids, and the own
 * copy it runs (`copy`, `copyFor`; ADR 0041), if any, so nothing has to read
 * them back out of the group's name. */
export interface RunGroup extends Partial<CopyRef> {
  name: string
  files: string[]
  dependsOn: string[]
  stateId?: string
  requires: string[]
  signIns: string[]
  testCaseIds: string[]
}

/** A run's projects beside its main one: the groups its tests run in, and
 * the sign-in steps those reach. A row in no group needs nothing first and
 * runs in the main project. */
export interface RunGroups {
  groups: RunGroup[]
  signIns: RunSignIn[]
  problem?: string
}

/**
 * The labels a test's own copy runs (ADR 0041): the Requires it asks to
 * copy, and every label they need, links of links included. A copy is one
 * private chain, so a label two copied Requires both need is in it once.
 * `requiresOfLabel` gives a label's own Requires, or undefined for a label
 * nothing provides, which is left out.
 *
 * The one rule for which labels are a copy's own: the run groups write a
 * project for each, and the data resolver reads their values from the
 * copy. Labels the test requires but doesn't copy are read from the shared
 * run.
 */
export function ownCopyChain(
  copiedLabels: Iterable<string>,
  requiresOfLabel: (label: string) => readonly string[] | undefined,
): Set<string> {
  const copied = [...copiedLabels].filter(l => requiresOfLabel(l) !== undefined)
  return new Set([...copied, ...walkChain(copied, requiresOfLabel)])
}

/** A test's own copies of the labels it requires, the first per label, in
 * the order asked. A copy of a label it doesn't require would never run.
 * The one rule, for what the save keeps and what the run expands. */
export function requiredOwnCopies<T extends { stateId: string }>(ownCopies: readonly T[] | undefined, requires: readonly string[]): T[] {
  const seen = new Set<string>()
  return (ownCopies ?? []).filter(c => requires.includes(c.stateId) && !seen.has(c.stateId) && seen.add(c.stateId))
}

/** The labels of `requiredOwnCopies`. */
export function copiedLabels(ownCopies: ReadonlyArray<{ stateId: string }> | undefined, requires: readonly string[]): string[] {
  return requiredOwnCopies(ownCopies, requires).map(c => c.stateId)
}

/** How a sign-in step is known to a person: its role, or its own name when
 * it has none. */
function signInLabel(step: SignInStepRow): string {
  return step.role?.trim() || step.name
}

/** Each sign-in step's project name, by its id. Playwright refuses two
 * projects of one name, so a second step of one name adds its id. */
function signInProjectNames(steps: readonly SignInStepRow[]): Map<string, string> {
  const names = new Map<string, string>()
  const used = new Set<string>()
  for (const s of steps) {
    const name = `Sign in as ${signInLabel(s)}`
    names.set(s._id, used.has(name) ? `${name} (${s._id})` : name)
    used.add(name)
  }
  return names
}

/** How a sign-in step is named among the labels, where a loop is looked
 * for: never a label, which has no space. */
const signInNode = (id: string): string => `sign-in ${id}`

/**
 * The rows and sign-in steps with what they may need settled, and only the
 * steps the run reaches.
 *
 * A step or a provider that may need a sign-in waits for it unless that
 * sign-in already waits for it, directly or through other steps and labels:
 * a guess never closes a loop. Steps are settled from the last file name to
 * the first, so of two that may need each other, the later one waits. That
 * is the order they ran in when one project held every step, so it is the
 * only one such a script can have relied on. A row with no label has
 * nothing waiting for it, so it waits for all it may need.
 *
 * A step no row reaches, through the steps' own needs too, is dropped
 * before anything looks for a loop: an unused step's links never undo the
 * order of a chain that has nothing to do with it.
 */
function settleSignIns(
  allRows: readonly RunGroupRow[],
  allSteps: readonly SignInStepRow[],
  signInsToRun: readonly string[],
): { rows: RunGroupRow[]; steps: SignInStepRow[] } {
  const known = new Set(allSteps.map(s => s._id))
  const providers = allRows.filter(r => r.stateId && r.file)
  const labelById = new Map(providers.map(r => [r._id, r.stateId!]))
  const waitsFor = new Map<string, string[]>()
  const strong = (r: { _id: string; dependencies?: string[]; signIns?: readonly string[] }) =>
    [...linkLabels(r.dependencies, labelById), ...(r.signIns ?? []).filter(id => id !== r._id).map(signInNode)]
  for (const p of providers) waitsFor.set(p.stateId!, strong(p))
  for (const s of allSteps) waitsFor.set(signInNode(s._id), strong(s))

  const settled = new Map<string, string[]>()
  const settle = (node: string | undefined, r: { _id: string; signIns?: readonly string[]; maySignIn?: readonly string[] }) => {
    const ids = new Set((r.signIns ?? []).filter(id => id !== r._id && known.has(id)))
    for (const id of r.maySignIn ?? []) {
      if (id === r._id || ids.has(id) || !known.has(id)) continue
      if (node !== undefined) {
        if (walkChain([signInNode(id)], n => waitsFor.get(n)).includes(node)) continue
        waitsFor.get(node)!.push(signInNode(id))
      }
      ids.add(id)
    }
    settled.set(r._id, [...ids])
  }
  for (const s of [...allSteps].sort((a, b) => (a.file < b.file ? 1 : -1))) settle(signInNode(s._id), s)
  for (const r of allRows) settle(labelById.has(r._id) ? r.stateId : undefined, r)

  const rows = allRows.map(r => ({ ...r, signIns: settled.get(r._id)! }))
  const wanted = [...rows.filter(r => r.file).flatMap(r => r.signIns), ...signInsToRun]
  const reached = new Set([...wanted, ...walkChain(wanted, id => settled.get(id))])
  return { rows, steps: allSteps.filter(s => reached.has(s._id)).map(s => ({ ...s, signIns: settled.get(s._id)! })) }
}

/** The group the data setup steps go in when a loop leaves no chain order. */
const UNORDERED_SETUP_GROUP = 'Sets up data'

/** Group a run's tests so Playwright keeps chain order (ADR 0041) and signs
 * in only for the tests that need it.
 *
 * One group per label, holding the row that provides it, and one per
 * different set of Requires and sign-ins, holding the rows that need exactly
 * those. Each group depends on the groups of the labels it requires, and on
 * the sign-in steps its own rows need. Playwright runs a project only after
 * the projects it depends on pass, and skips it when one fails, so a failed
 * prerequisite or sign-in skips only the tests that need it. One project per
 * chain level was rejected: a failure anywhere in a level would skip every
 * test in the next one. One project for every sign-in step was rejected for
 * the same reason, and because every test then waited for it.
 *
 * Every sign-in step reached gets a project of its own (`signIns`); one no
 * row reaches is left out, so it doesn't run, unless the run runs it for
 * its own sake (`signInsToRun`).
 *
 * Rows that neither provide nor require a label nor sign in, and rows with
 * no file, are left out: they stay in the run's main project. Groups come
 * back in chain order. A loop among the labels, which the plan check
 * refuses, returns a plain reason naming the tests, and groups that keep
 * sign-ins and put data setup steps first but have no chain order, so the
 * caller never writes a config Playwright rejects.
 *
 * A row that asks for its own copy of a Requires (ADR 0041) gets, after
 * the shared groups, a group for each label in its copy (`ownCopyChain`),
 * named "Provides employee:active (copy for Terminate an employee)" and
 * depending on the copy's own groups, then a group of its own that
 * depends on its copied labels' copy groups and on the shared groups of
 * the labels it doesn't copy. It runs only there, not in the shared
 * Requires group. Each of those groups carries `copy`, so the run tells
 * the copy's values apart. Rows with no copy group exactly as before. The
 * caller decides which rows' copies count: only the tests in this run. */
export function buildRunGroups(
  allRows: readonly RunGroupRow[],
  allSignInSteps: readonly SignInStepRow[] = [],
  signInsToRun: readonly string[] = [],
): RunGroups {
  const { rows, steps: signInSteps } = settleSignIns(allRows, allSignInSteps, signInsToRun)
  const providers = rows.filter(r => r.stateId && r.file)
  const labelById = new Map(providers.map(r => [r._id, r.stateId!]))
  const requiresOf = (r: { dependencies?: string[] }): string[] => linkLabels(r.dependencies, labelById).sort()

  const stepById = new Map(signInSteps.map(s => [s._id, s]))
  const stepProjects = signInProjectNames(signInSteps)
  const projectOf = (s: SignInStepRow) => stepProjects.get(s._id)!
  // Sorted by project name, so two rows that need the same sign-ins agree.
  const stepsOf = (r: { _id: string; signIns?: readonly string[] }): SignInStepRow[] =>
    [...new Set(r.signIns ?? [])]
      .filter(id => id !== r._id)
      .flatMap(id => stepById.get(id) ?? [])
      .sort((a, b) => (projectOf(a) < projectOf(b) ? -1 : 1))
  const signInNames = (r: { _id: string; signIns?: readonly string[] }) => stepsOf(r).map(projectOf)
  const signInLabels = (steps: readonly SignInStepRow[]) => steps.map(signInLabel).join(', ')

  const cycles = detectCycles([
    ...providers.map(r => ({ stateId: r.stateId!, stateRequires: [...requiresOf(r), ...stepsOf(r).map(s => signInNode(s._id))] })),
    ...signInSteps.map(s => ({ stateId: signInNode(s._id), stateRequires: [...requiresOf(s), ...stepsOf(s).map(n => signInNode(n._id))] })),
  ])

  const providesName = (label: string) => `Provides ${label}`
  /** The sign-in steps' projects. A loop leaves them no order. */
  const signInProjects = (inOrder: boolean): RunSignIn[] => signInSteps.map(s => ({
    name: projectOf(s),
    file: s.file,
    dependsOn: inOrder ? [...signInNames(s), ...requiresOf(s).map(providesName)] : [],
    testCaseId: s._id,
    stepName: s.name,
    ...(s.role?.trim() ? { role: s.role.trim() } : {}),
  }))

  if (cycles.hasCycle) {
    const describe = (node: string) => {
      const step = signInSteps.find(s => signInNode(s._id) === node)
      if (step) return `"${step.name}"`
      const name = providers.find(r => r.stateId === node)?.name
      return name ? `"${name}" (${node})` : node
    }
    const groups = groupsWithoutChains(rows, stepsOf, projectOf)
    return {
      groups,
      signIns: signInProjects(false),
      problem: `These tests require each other, so they can't be put in order: ${cycles.cycles.map(c => c.map(describe).join(' → ')).join('; ')}.`,
    }
  }

  const idsOf = (r: RunGroupRow) => [...(r.testCaseIds ?? [r._id])]
  const groups: RunGroup[] = chainOrder(providers, r => r.stateId!, requiresOf).map(row => {
    const requires = requiresOf(row)
    return {
      name: providesName(row.stateId!),
      files: [row.file!],
      dependsOn: [...signInNames(row), ...requires.map(providesName)],
      stateId: row.stateId!,
      requires,
      signIns: stepsOf(row).map(s => s._id),
      testCaseIds: [row._id],
    }
  })
  // Own copies: only a row with no label of its own may ask, and only for
  // labels it requires.
  const providerByLabel = new Map(providers.map(r => [r.stateId!, r]))
  const requiresOfLabel = (label: string) => {
    const provider = providerByLabel.get(label)
    return provider ? requiresOf(provider) : undefined
  }
  const copyOf = new Map<string, string[]>()
  for (const r of rows) {
    if (r.stateId || !r.file) continue
    const copied = copiedLabels(r.ownCopies, requiresOf(r))
    if (copied.length > 0) copyOf.set(r._id, copied)
  }

  const bySet = new Map<string, RunGroup>()
  for (const r of rows) {
    if (r.stateId || !r.file || copyOf.has(r._id)) continue
    const requires = requiresOf(r)
    const steps = stepsOf(r)
    if (requires.length === 0 && steps.length === 0) continue
    // Keyed by the ids: a role can hold a comma, so two sets may read alike.
    const key = JSON.stringify([requires, steps.map(s => s._id)])
    const group = bySet.get(key) ?? {
      name: requires.length === 0
        ? `Signed in as ${signInLabels(steps)}`
        : `Requires ${requires.join(', ')}${steps.length > 0 ? ` (signed in as ${signInLabels(steps)})` : ''}`,
      files: [],
      dependsOn: [...signInNames(r), ...requires.map(providesName)],
      requires,
      signIns: steps.map(s => s._id),
      testCaseIds: [],
    }
    if (!group.files.includes(r.file)) group.files.push(r.file)
    for (const id of idsOf(r)) if (!group.testCaseIds.includes(id)) group.testCaseIds.push(id)
    bySet.set(key, group)
  }

  const copyGroups: RunGroup[] = []
  const copyFor = new Set<string>()
  for (const r of rows) {
    const copied = copyOf.get(r._id)
    if (!copied) continue
    const copy: CopyRef = { copy: r._id, copyFor: r.name || r._id }
    // Project names must be unique, so a second test of one name adds its id.
    const suffix = copyFor.has(copy.copyFor) ? `(copy for ${copy.copyFor}, ${r._id})` : `(copy for ${copy.copyFor})`
    copyFor.add(copy.copyFor)
    const copyName = (label: string) => `Provides ${label} ${suffix}`
    const chain = ownCopyChain(copied, requiresOfLabel)
    for (const p of chainOrder(providers.filter(p => chain.has(p.stateId!)), p => p.stateId!, requiresOf)) {
      const requires = requiresOf(p)
      copyGroups.push({
        name: copyName(p.stateId!),
        files: [p.file!],
        dependsOn: [...signInNames(p), ...requires.map(copyName)],
        stateId: p.stateId!,
        requires,
        signIns: stepsOf(p).map(s => s._id),
        testCaseIds: [p._id],
        ...copy,
      })
    }
    const requires = requiresOf(r)
    copyGroups.push({
      name: `Requires ${requires.join(', ')} ${suffix}`,
      files: [r.file!],
      dependsOn: [...signInNames(r), ...requires.map(l => (copied.includes(l) ? copyName(l) : providesName(l)))],
      requires,
      signIns: stepsOf(r).map(s => s._id),
      testCaseIds: [r._id],
      ...copy,
    })
  }
  const all = withUniqueNames([...groups, ...bySet.values(), ...copyGroups])
  return { groups: all, signIns: signInProjects(true) }
}

/** `groups` with a number added to a name an earlier group has: Playwright
 * refuses two projects of one name. Only a role holding a comma can make
 * two sets read alike, and nothing depends on those groups by name. */
function withUniqueNames(groups: RunGroup[]): RunGroup[] {
  const used = new Set<string>()
  return groups.map(g => {
    let name = g.name
    for (let n = 2; used.has(name); n++) name = `${g.name} (${n})`
    used.add(name)
    return name === g.name ? g : { ...g, name }
  })
}

/** The groups of a run whose labels loop (`buildRunGroups`): each row by
 * the sign-in steps it needs, and the data setup steps together in one
 * group that runs before the rows that link to one, as they did before
 * chains existed. `requires` is empty on all of them, so none is a group a
 * test can be set up under. */
function groupsWithoutChains(
  rows: readonly RunGroupRow[],
  stepsOf: (r: RunGroupRow) => SignInStepRow[],
  projectOf: (s: SignInStepRow) => string,
): RunGroup[] {
  const withFile = rows.filter(r => r.file)
  const setup = withFile.filter(r => r.type === 'fixture')
  const setupIds = new Set(setup.map(r => r._id))
  const byId = new Map(rows.map(r => [r._id, r]))
  const byKey = new Map<string, RunGroup>()
  const add = (key: string, name: string, after: string[], r: RunGroupRow, steps: SignInStepRow[]) => {
    const group = byKey.get(key) ?? { name, files: [], dependsOn: [], requires: [], signIns: [], testCaseIds: [] }
    if (!group.files.includes(r.file!)) group.files.push(r.file!)
    for (const id of r.testCaseIds ?? [r._id]) if (!group.testCaseIds.includes(id)) group.testCaseIds.push(id)
    group.signIns = [...new Set([...group.signIns, ...steps.map(s => s._id)])]
    group.dependsOn = [...new Set([...group.dependsOn, ...steps.map(projectOf), ...after])]
    byKey.set(key, group)
  }
  for (const r of setup) add(UNORDERED_SETUP_GROUP, UNORDERED_SETUP_GROUP, [], r, stepsOf(r))
  for (const r of withFile) {
    if (setupIds.has(r._id)) continue
    const steps = stepsOf(r)
    const needsSetup = walkChain([r._id], linksFromRows(byId)).some(id => setupIds.has(id))
    if (steps.length === 0 && !needsSetup) continue
    const labels = steps.map(signInLabel).join(', ')
    add(
      JSON.stringify([needsSetup, steps.map(s => s._id)]),
      [needsSetup ? 'Needs data' : '', labels ? `Signed in as ${labels}` : ''].filter(Boolean).join(', '),
      needsSetup ? [UNORDERED_SETUP_GROUP] : [],
      r,
      steps,
    )
  }
  return withUniqueNames([...byKey.values()])
}

/** The sign-in steps that run before a project of the run, through
 * everything it depends on, its own included. */
export function signInsBefore(run: Pick<RunGroups, 'groups' | 'signIns'>, project: string): RunSignIn[] {
  const dependsOn = new Map([...run.signIns, ...run.groups].map(p => [p.name, p.dependsOn]))
  const before = new Set(walkChain([project], name => dependsOn.get(name)))
  return run.signIns.filter(s => before.has(s.name))
}

/**
 * The one counting rule for "Max test cases (this pass)" (ADR 0041), used
 * by Resume's pick and by the generator's cap, so the two can't count the
 * limit differently.
 *
 * Only tests that nothing requires are counted: not setup steps, and not a
 * test another row in `rows` links to, or one `alsoNeeded` names (the links
 * of tests kept outside this list, such as a Resume's retried tests). A
 * prerequisite test is a normal test, so counting every test would let a
 * limit of 2 pick two prerequisite tests and none of the tests asked for.
 *
 * Takes the first `maxTests` counted tests, in order, and keeps each one's
 * whole chain from `rows`, links of links included, plus the chains of
 * `alsoNeeded`, none of which take a slot. A setup step nothing kept links
 * to is dropped with the tests that would have needed it. When the counted
 * tests already fit, every row is kept as it is.
 *
 * `linksOf` gives the links of rows outside the list, so a chain that
 * passes through a saved row the list doesn't hold still counts and keeps
 * the way the whole chain says.
 */
export function pickTestsWithChains<T extends { _id: string; type?: string; dependencies?: string[] }>(
  rows: readonly T[],
  maxTests: number,
  alsoNeeded: Iterable<string> = [],
  linksOf: (id: string) => readonly string[] | undefined = () => undefined,
): { kept: T[]; counted: T[]; countable: number } {
  const needed = [...alsoNeeded]
  const lookup = chainLookup(rows, linksOf)
  const required = new Set([...walkChain(rows.map(r => r._id), lookup), ...needed, ...walkChain(needed, lookup)])
  const countable = rows.filter(r => r.type !== 'fixture' && !required.has(r._id))
  const limit = Math.max(0, Math.floor(maxTests))
  if (countable.length <= limit) return { kept: [...rows], counted: countable, countable: countable.length }

  const counted = countable.slice(0, limit)
  const keptIds = new Set([
    ...counted.map(r => r._id),
    ...walkChain(counted.map(r => r._id), lookup),
    ...needed,
    ...walkChain(needed, lookup),
  ])
  return { kept: rows.filter(r => keptIds.has(r._id)), counted, countable: countable.length }
}
