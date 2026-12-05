/**
 * The run's data resolver serving values a prerequisite test provides
 * (ADR 0041). The repos are stood in for, as in `runtimeDataResolver.test.ts`;
 * the hand-on file is real: written where `handOnFile` puts it under a temp
 * run folder, and read back by the resolver through the same reader a run
 * uses.
 *
 * "Create an employee" provides `employee:exists`. It types in
 * `employeeFirstName`, new each run, and hands on `employeeId`, which the
 * app makes up. "Terminate an employee" takes both with `from`, and has no
 * fields of its own.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const hoisted = vi.hoisted(() => ({
  runFindById: vi.fn<(...a: unknown[]) => unknown>(),
  caseFindById: vi.fn<(...a: unknown[]) => unknown>(),
  findProviderByStateId: vi.fn<(...a: unknown[]) => unknown>(),
  findAllByTestCaseId: vi.fn<(...a: unknown[]) => unknown>(),
  findSetById: vi.fn<(...a: unknown[]) => unknown>(),
  pickRow: vi.fn<(...a: unknown[]) => unknown>(),
  runDir: '',
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({ findById: hoisted.runFindById, addFileCellSnapshots: vi.fn() }))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: { findById: hoisted.caseFindById, findProviderByStateId: hoisted.findProviderByStateId },
}))
vi.mock('@server/domain/dataBindings/index.js', async () => ({ ...(await import('@server/domain/dataBindings/readByRuns.js')), findAllByTestCaseId: hoisted.findAllByTestCaseId }))
vi.mock('@server/domain/testDataSets/index.js', () => ({ findById: hoisted.findSetById, pickRow: hoisted.pickRow }))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getWorkspaceByIdActive: async () => ({ orgId: 'org-1' }) }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({ findById: async () => ({ applicationId: 'app-1', workspaceId: 'ws-1' }) }))
vi.mock('@server/infrastructure/git/canonicalNames.js', () => ({ appRepoSlug: () => 'org1-app1' }))
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({ getWorktreePath: () => hoisted.runDir }))

import {
  resolveRuntimeData,
  resolveFromValuesForPass,
  resolveRowCount,
  handedOnValueMissingMessage,
  parseHandedOnValueMissing,
} from '@server/application/runs/runtimeDataResolver.js'
import { handOnFile } from '@server/application/fixtures/runtime.js'

/** A run id in the shape real runs use: a UUID. */
const RUN_ID = '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17'

const create = {
  _id: 'tc-create', name: 'Create an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', stateId: 'employee:exists',
  plannedDataFields: [
    { key: 'employeeFirstName', source: 'fill', freshPerRun: true },
    { key: 'employeeId', source: 'handOn' },
  ],
}
const terminate = {
  _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1',
  plannedDataFields: [
    { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
    { key: 'employeeId', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeId' } },
  ],
}
const createSet = {
  _id: 'set-create', workspaceId: 'ws-1', name: 'Create an employee',
  columns: [{ id: 'col-first', name: 'employeeFirstName', type: 'string', system: false, sensitive: false, freshPerRun: true }],
  rows: [{ id: 'row-1', values: { employeeFirstName: 'AutoTestFirst' } }],
}
const reusable = { _id: 'b-create', setId: 'set-create', consumption: 'reusable', archived: false, wasOrphaned: false }

/** Hand `values` on under `employee:exists`, as the helper does in a run. */
function handOn(values: Record<string, unknown>, pass?: string) {
  const file = handOnFile(hoisted.runDir, RUN_ID, pass, 'employee:exists')!
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(values))
}

beforeEach(() => {
  hoisted.runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hand-on-resolver-'))
  hoisted.runFindById.mockResolvedValue({ _id: RUN_ID, workspaceId: 'ws-1', variantId: 'var-1' })
  hoisted.caseFindById.mockImplementation(async (id: unknown) => ({ 'tc-create': create, 'tc-terminate': terminate } as Record<string, unknown>)[id as string] ?? null)
  hoisted.findProviderByStateId.mockImplementation(async (_v: unknown, label: unknown) => (label === 'employee:exists' ? create : null))
  hoisted.findAllByTestCaseId.mockImplementation(async (_w: unknown, id: unknown) => (id === 'tc-create' ? [reusable] : []))
  hoisted.findSetById.mockImplementation(async (_w: unknown, id: unknown) => (id === 'set-create' ? createSet : null))
  hoisted.pickRow.mockReset()
})
afterEach(() => {
  fs.rmSync(hoisted.runDir, { recursive: true, force: true })
  vi.clearAllMocks()
})

describe('a value a prerequisite test types in', () => {
  it('reads what the prerequisite test typed, in the same run, with no Test Data Set of its own', async () => {
    handOn({ employeeId: 'E-7' })
    const typed = await resolveRuntimeData(RUN_ID, 'tc-create')
    const taken = await resolveRuntimeData(RUN_ID, 'tc-terminate')

    expect(typed.kind).toBe('ok')
    expect(taken.kind).toBe('ok')
    const first = (typed as { values: Record<string, string> }).values.employeeFirstName
    expect(first).not.toBe('AutoTestFirst') // made new for the run
    // Terminate has no binding at all, and gets just what it takes.
    expect(await hoisted.findAllByTestCaseId('ws-1', 'tc-terminate')).toEqual([])
    expect((taken as { values: Record<string, string> }).values).toEqual({ employeeFirstName: first, employeeId: 'E-7' })
  })

  it('reads that pass\'s own value in a heal check pass', async () => {
    handOn({ employeeId: 'E-7' })
    handOn({ employeeId: 'E-8' }, 'heal-1')
    const firstPass = (await resolveRuntimeData(RUN_ID, 'tc-terminate')) as { values: Record<string, string> }
    const typed = (await resolveRuntimeData(RUN_ID, 'tc-create', { pass: 'heal-1' })) as { values: Record<string, string> }
    const taken = (await resolveRuntimeData(RUN_ID, 'tc-terminate', { pass: 'heal-1' })) as { values: Record<string, string> }

    expect(taken.values.employeeFirstName).toBe(typed.values.employeeFirstName)
    expect(taken.values.employeeFirstName).not.toBe(firstPass.values.employeeFirstName)
  })

  it('refuses a value from single-use rows, in plain words, without claiming a row', async () => {
    hoisted.findAllByTestCaseId.mockImplementation(async (_w: unknown, id: unknown) => (id === 'tc-create' ? [{ ...reusable, consumption: 'single-use' }] : []))
    handOn({ employeeId: 'E-7' })

    const res = await resolveRuntimeData(RUN_ID, 'tc-terminate')

    expect(res).toEqual({
      kind: 'error',
      code: 'hand-on-not-possible',
      message: '"Terminate an employee" takes employeeFirstName from the prerequisite test "Create an employee", whose Test Data uses each row once. Values can only be handed on from reusable rows: make its rows reusable on Test Data.',
    })
    expect(hoisted.pickRow).not.toHaveBeenCalled()
  })
})

describe('a value a prerequisite test hands on', () => {
  it('reads what was handed on in this run and pass', async () => {
    handOn({ employeeId: 'E-7' })
    handOn({ employeeId: 'E-8' }, 'heal-1')

    expect(((await resolveRuntimeData(RUN_ID, 'tc-terminate')) as { values: Record<string, string> }).values.employeeId).toBe('E-7')
    expect(((await resolveRuntimeData(RUN_ID, 'tc-terminate', { pass: 'heal-1' })) as { values: Record<string, string> }).values.employeeId).toBe('E-8')
  })

  it('fails with its own code and a message naming the test and the key when nothing was handed on', async () => {
    const res = await resolveRuntimeData(RUN_ID, 'tc-terminate')

    expect(res).toEqual({
      kind: 'error',
      code: 'handed-on-value-missing',
      message: 'The prerequisite test "Create an employee" didn\'t hand on employeeId in this run.',
    })
  })

  it('does not stand in the way of the providing test reading its own data before it hands anything on', async () => {
    const res = (await resolveRuntimeData(RUN_ID, 'tc-create')) as { kind: string; values: Record<string, string> }

    expect(res.kind).toBe('ok')
    expect(Object.keys(res.values)).toEqual(['employeeFirstName'])
  })
})

describe('the values a test is explored with after its setup', () => {
  it('differ for each setup pass and from the run step\'s, and match what the prerequisite made in that pass', async () => {
    handOn({ employeeId: 'E-7' })
    handOn({ employeeId: 'E-x1' }, 'explore-1')
    handOn({ employeeId: 'E-x2' }, 'explore-2')
    const first = (await resolveFromValuesForPass(RUN_ID, 'tc-terminate', 'explore-1')) as { kind: 'ok'; values: Record<string, string> }
    const second = (await resolveFromValuesForPass(RUN_ID, 'tc-terminate', 'explore-2')) as { kind: 'ok'; values: Record<string, string> }
    const runStep = (await resolveRuntimeData(RUN_ID, 'tc-terminate')) as { values: Record<string, string> }
    const typedInFirst = (await resolveRuntimeData(RUN_ID, 'tc-create', { pass: 'explore-1' })) as { values: Record<string, string> }

    expect(first.kind).toBe('ok')
    expect(second.kind).toBe('ok')
    const names = [first.values.employeeFirstName, second.values.employeeFirstName, runStep.values.employeeFirstName]
    expect(new Set(names).size).toBe(3)
    expect(first.values.employeeFirstName).toBe(typedInFirst.values.employeeFirstName)
    expect([first.values.employeeId, second.values.employeeId, runStep.values.employeeId]).toEqual(['E-x1', 'E-x2', 'E-7'])
    // Reading them never picks a row of the test's own.
    expect(hoisted.pickRow).not.toHaveBeenCalled()
  })

  it('fail with 3b\'s reason when the prerequisite handed nothing on in that pass', async () => {
    handOn({ employeeId: 'E-7' })
    expect(await resolveFromValuesForPass(RUN_ID, 'tc-terminate', 'explore-1')).toEqual({
      kind: 'error',
      code: 'handed-on-value-missing',
      message: handedOnValueMissingMessage('Create an employee', 'employeeId'),
    })
  })
})

describe('a test with no Test Data Set', () => {
  it('still gets the usual refusal when it has fields of its own', async () => {
    hoisted.caseFindById.mockResolvedValueOnce({
      ...terminate,
      plannedDataFields: [...terminate.plannedDataFields, { key: 'reason', source: 'fill' }],
    })
    handOn({ employeeId: 'E-7' })

    expect(await resolveRuntimeData(RUN_ID, 'tc-terminate')).toMatchObject({ kind: 'error', code: 'no-binding' })
  })
})

describe('a test planned again with only values from prerequisite tests', () => {
  it('never reads a Set left from before, so a single-use one claims no row', async () => {
    hoisted.findAllByTestCaseId.mockImplementation(async (_w: unknown, id: unknown) => (id === 'tc-create'
      ? [reusable]
      : [{ _id: 'b-old', setId: 'set-old', consumption: 'single-use', archived: false, wasOrphaned: false }]))
    handOn({ employeeId: 'E-7' })

    const res = await resolveRuntimeData(RUN_ID, 'tc-terminate')

    expect(res).toMatchObject({ kind: 'ok', values: { employeeId: 'E-7' } })
    expect(Object.keys((res as { values: Record<string, string> }).values).sort()).toEqual(['employeeFirstName', 'employeeId'])
    expect(hoisted.pickRow).not.toHaveBeenCalled()
    expect(hoisted.findSetById).not.toHaveBeenCalledWith('ws-1', 'set-old')
    // And an all-rows run has no rows of its to loop over.
    expect(await resolveRowCount(RUN_ID, 'tc-terminate')).toBe(0)
  })
})

describe('the missing-value message', () => {
  it('is found again inside the line the runtime helper fails with', () => {
    const line = `readData: could not resolve Test Data for test 'tc-terminate' (backend returned 424). ${handedOnValueMissingMessage('Create an employee', 'employeeId')}`
    expect(parseHandedOnValueMissing(line)).toEqual({ providerName: 'Create an employee', key: 'employeeId' })
    expect(parseHandedOnValueMissing('The Test Data Set for "Terminate an employee" is empty')).toBeNull()
  })
})
