/**
 * The run's data resolver serving a test's own copy of a chain (ADR 0041).
 * The repos are stood in for, as in `runtimeDataResolver.handOn.test.ts`;
 * hand-on files are real, under a temp run folder.
 *
 * "Create an employee" provides `employee:exists` and types in
 * `employeeFirstName` (new each run) and `city`, and hands on `employeeId`.
 * "Open a leave period" provides `leave:pending` and hands on `leaveId`; it
 * needs no employee, so nothing it reads is also in the copy. "Terminate an
 * employee" requires both, asks for its own copy of `employee:exists` with
 * Houston as the city, and reads the employee's name, city and id from its
 * copy and the leave id from the shared run: a mixed read `done` accepts,
 * since no label is reached both ways.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const hoisted = vi.hoisted(() => ({
  runFindById: vi.fn<(...a: unknown[]) => unknown>(),
  caseFindById: vi.fn<(...a: unknown[]) => unknown>(),
  findProviderByStateId: vi.fn<(...a: unknown[]) => unknown>(),
  findProvidersForVariant: vi.fn<(...a: unknown[]) => unknown>(),
  findAllByTestCaseId: vi.fn<(...a: unknown[]) => unknown>(),
  findSetById: vi.fn<(...a: unknown[]) => unknown>(),
  runDir: '',
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({ findById: hoisted.runFindById, addFileCellSnapshots: vi.fn() }))
vi.mock('@server/domain/testCases/index.js', async () => ({
  // The real label rules, for the plan check below; only the reads are stood in for.
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/index.js')),
  testCaseRepo: { findById: hoisted.caseFindById, findProviderByStateId: hoisted.findProviderByStateId, findProvidersForVariant: hoisted.findProvidersForVariant },
}))
vi.mock('@server/domain/dataBindings/index.js', async () => ({ ...(await import('@server/domain/dataBindings/readByRuns.js')), findAllByTestCaseId: hoisted.findAllByTestCaseId }))
vi.mock('@server/domain/testDataSets/index.js', () => ({ findById: hoisted.findSetById, pickRow: vi.fn() }))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getWorkspaceByIdActive: async () => ({ orgId: 'org-1' }) }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({ findById: async () => ({ applicationId: 'app-1', workspaceId: 'ws-1' }) }))
vi.mock('@server/infrastructure/git/canonicalNames.js', () => ({ appRepoSlug: () => 'org1-app1' }))
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({ getWorktreePath: () => hoisted.runDir }))

import { resolveRuntimeData, resolveFromValuesForPass } from '@server/application/runs/runtimeDataResolver.js'
import { handOnFile } from '@server/application/fixtures/runtime.js'

const RUN_ID = '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17'
const COPY = '7d4c2a10-0b6e-4f3a-8c21-5e9f1d3b7a64'

const create = {
  _id: 'tc-create', name: 'Create an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', stateId: 'employee:exists',
  plannedDataFields: [
    { key: 'employeeFirstName', source: 'fill', freshPerRun: true },
    { key: 'city', source: 'fill' },
    { key: 'employeeId', source: 'handOn' },
  ],
}
const leave = {
  _id: 'tc-leave', name: 'Open a leave period', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', stateId: 'leave:pending', dependencies: [],
  plannedDataFields: [{ key: 'leaveId', source: 'handOn' }],
}
const from = (stateId: string, key: string) => ({ key, source: 'fill', from: { stateId, key } })
const terminate = {
  _id: COPY, name: 'Terminate an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', dependencies: ['tc-create', 'tc-leave'],
  ownCopies: [{ stateId: 'employee:exists', details: [{ stateId: 'employee:exists', key: 'city', value: 'Houston' }] }],
  plannedDataFields: [from('employee:exists', 'employeeFirstName'), from('employee:exists', 'city'), from('employee:exists', 'employeeId'), from('leave:pending', 'leaveId')],
}
const cases: Record<string, unknown> = { 'tc-create': create, 'tc-leave': leave, [COPY]: terminate }
const createSet = {
  _id: 'set-create', workspaceId: 'ws-1', name: 'Create an employee',
  columns: [
    { id: 'col-first', name: 'employeeFirstName', type: 'string', system: false, sensitive: false, freshPerRun: true },
    { id: 'col-city', name: 'city', type: 'string', system: false, sensitive: false },
  ],
  rows: [{ id: 'row-1', values: { employeeFirstName: 'AutoTestFirst', city: 'Austin' } }],
}

function handOn(stateId: string, values: Record<string, unknown>, copy?: string, pass?: string) {
  const file = handOnFile(hoisted.runDir, RUN_ID, pass, stateId, copy)!
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(values))
}
const valuesOf = async (id: string, copy?: string) => {
  const r = await resolveRuntimeData(RUN_ID, id, copy ? { copy } : {})
  if (r.kind !== 'ok') throw new Error(JSON.stringify(r))
  return { ...r.values }
}

beforeEach(() => {
  hoisted.runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-copy-resolver-'))
  hoisted.runFindById.mockResolvedValue({ _id: RUN_ID, workspaceId: 'ws-1', variantId: 'var-1' })
  hoisted.caseFindById.mockImplementation(async (id: unknown) => cases[id as string] ?? null)
  hoisted.findProviderByStateId.mockImplementation(async (_v: unknown, label: unknown) => (label === 'employee:exists' ? create : label === 'leave:pending' ? leave : null))
  hoisted.findProvidersForVariant.mockResolvedValue([
    { _id: 'tc-create', name: 'Create an employee', type: 'test', stateId: 'employee:exists', dependencies: [], requires: [], fields: [] },
    { _id: 'tc-leave', name: 'Open a leave period', type: 'test', stateId: 'leave:pending', dependencies: [], requires: [], fields: [] },
  ])
  hoisted.findAllByTestCaseId.mockImplementation(async (_w: unknown, id: unknown) =>
    (id === 'tc-create' ? [{ _id: 'b-create', setId: 'set-create', consumption: 'reusable', archived: false, wasOrphaned: false }] : []))
  hoisted.findSetById.mockImplementation(async (_w: unknown, id: unknown) => (id === 'set-create' ? createSet : null))
})
afterEach(() => {
  fs.rmSync(hoisted.runDir, { recursive: true, force: true })
  vi.clearAllMocks()
})

describe('a prerequisite test in a test\'s own copy', () => {
  it('types in a new value of its own, and the copy\'s detail in place of the field\'s own value', async () => {
    const shared = await valuesOf('tc-create')
    const copied = await valuesOf('tc-create', COPY)

    expect(shared.city).toBe('Austin')
    expect(copied.city).toBe('Houston')
    expect(copied.employeeFirstName).not.toBe(shared.employeeFirstName)
    expect(copied.employeeFirstName).not.toBe('AutoTestFirst')
  })

  it('gives the shared run exactly the values it had before copies existed', async () => {
    const again = await valuesOf('tc-create')
    expect(again).toEqual(await valuesOf('tc-create'))
    expect(hoisted.findProvidersForVariant).not.toHaveBeenCalled()
  })
})

describe('the test a copy is for', () => {
  it('reads the copied label from its copy and the shared label from the shared run', async () => {
    handOn('employee:exists', { employeeId: 'E-shared' })
    handOn('employee:exists', { employeeId: 'E-copy' }, COPY)
    handOn('leave:pending', { leaveId: 'L-shared' })
    handOn('leave:pending', { leaveId: 'L-copy' }, COPY)
    const copied = await valuesOf('tc-create', COPY)

    expect(await valuesOf(COPY, COPY)).toEqual({
      employeeFirstName: copied.employeeFirstName,
      city: 'Houston',
      employeeId: 'E-copy',
      leaveId: 'L-shared',
    })
  })

  it('refuses a copy no test of the variant asks for, never reading the shared run instead', async () => {
    const r = await resolveRuntimeData(RUN_ID, 'tc-create', { copy: 'tc-leave' })
    expect(r).toMatchObject({ kind: 'error', code: 'copy-not-found' })
    const elsewhere = { ...terminate, variantId: 'var-2' }
    hoisted.caseFindById.mockImplementation(async (id: unknown) => (id === COPY ? elsewhere : cases[id as string] ?? null))
    expect(await resolveRuntimeData(RUN_ID, 'tc-create', { copy: COPY })).toMatchObject({ kind: 'error', code: 'copy-not-found' })
  })
})

describe('the values a test explores with after a setup in its own copy', () => {
  const exploreValues = async (pass: string, copy?: string) => {
    const r = await resolveFromValuesForPass(RUN_ID, COPY, pass, copy)
    if (r.kind !== 'ok') throw new Error(JSON.stringify(r))
    return r.values
  }
  /** What each chain handed on in a setup's pass. */
  function setUpIn(pass: string) {
    handOn('employee:exists', { employeeId: `E-shared-${pass}` }, undefined, pass)
    handOn('employee:exists', { employeeId: `E-copy-${pass}` }, COPY, pass)
    handOn('leave:pending', { leaveId: `L-shared-${pass}` }, undefined, pass)
    handOn('leave:pending', { leaveId: `L-copy-${pass}` }, COPY, pass)
  }

  it('reads the copied label from the copy and the shared label from the shared run, typed-in and app-made alike', async () => {
    setUpIn('explore-1')
    const created = await resolveRuntimeData(RUN_ID, 'tc-create', { copy: COPY, pass: 'explore-1' })
    if (created.kind !== 'ok') throw new Error(JSON.stringify(created))

    expect(await exploreValues('explore-1', COPY)).toEqual({
      employeeFirstName: created.values.employeeFirstName,
      city: 'Houston',
      employeeId: 'E-copy-explore-1',
      leaveId: 'L-shared-explore-1',
    })
  })

  it('reads a second setup\'s own values, never the first pass\'s', async () => {
    setUpIn('explore-1')
    setUpIn('explore-2')
    const first = await exploreValues('explore-1', COPY)
    const second = await exploreValues('explore-2', COPY)

    expect(second.employeeId).toBe('E-copy-explore-2')
    expect(second.leaveId).toBe('L-shared-explore-2')
    expect(second.employeeFirstName).not.toBe(first.employeeFirstName)
  })

  it('reads the shared run, as before, with no copy', async () => {
    setUpIn('explore-1')
    expect(await exploreValues('explore-1')).toMatchObject({ city: 'Austin', employeeId: 'E-shared-explore-1', leaveId: 'L-shared-explore-1' })
  })

  it('refuses a copy no test of the variant asks for, never reading the shared run instead', async () => {
    setUpIn('explore-1')
    expect(await resolveFromValuesForPass(RUN_ID, COPY, 'explore-1', 'tc-leave')).toMatchObject({ kind: 'error', code: 'copy-not-found' })
  })
})

describe('the plan behind these reads', () => {
  it('is one the planner\'s done check accepts', async () => {
    const { planLinkIssues } = await import('@server/domain/testPlans/checks/linkChecks.js')
    const asPlan = (tc: { name: string; stateId?: string; plannedDataFields: unknown; ownCopies?: unknown }, requires: string[]) =>
      ({ name: tc.name, stateId: tc.stateId, stateRequires: requires, plannedDataFields: tc.plannedDataFields, ownCopies: tc.ownCopies })
    const plan = { overview: 'o', suites: [{ name: 's', tests: [asPlan(create, []), asPlan(leave, []), asPlan(terminate, ['employee:exists', 'leave:pending'])] }] }
    expect(planLinkIssues(plan, [], [], true)).toEqual([])
  })
})
