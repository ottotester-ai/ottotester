/**
 * Auto-create + regeneration-diff hook — unit tests.
 *
 * Mocks the domain modules the hook orchestrates so the tests
 * exercise the branching logic (first-time / regen-no-diff / regen-
 * with-diff / operator-deleted) without a Mongo connection.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mocks must be created via `vi.hoisted` because `vi.mock` runs before
// any module-scope code. The local consts below shadow into the
// factory through the hoisted bundle. Same pattern as the
// generatorRetry test in this directory.
const mocks = vi.hoisted(() => ({
  createTestDataSet: vi.fn(),
  appendRowsBulk: vi.fn(),
  findTestDataSetById: vi.fn(),
  resolveColumnId: vi.fn(),
  setFileCell: vi.fn(),
  createBinding: vi.fn(),
  findByTestCaseId: vi.fn(),
  updateBinding: vi.fn(),
  setPendingDiff: vi.fn(),
  findScriptByIdInWorkspace: vi.fn(),
  uploadFileCell: vi.fn(),
  getWorkspaceByIdActive: vi.fn(),
  generateSampleFile: vi.fn(),
}))

vi.mock('@server/domain/testDataSets/index.js', async () => ({
  createTestDataSet: mocks.createTestDataSet,
  appendRowsBulk: mocks.appendRowsBulk,
  findById: mocks.findTestDataSetById,
  resolveColumnId: mocks.resolveColumnId,
  setFileCell: mocks.setFileCell,
  // uploadFileCell moved here from the legacy testData barrel.
  uploadFileCell: mocks.uploadFileCell,
  // The real sample-value table: it is pure, and these tests check it.
  pickRealisticValue: (await import('@server/domain/testDataSets/realisticValues.js')).pickRealisticValue,
}))

vi.mock('@server/domain/dataBindings/index.js', async () => {
  const bindingDiff = await import('@server/domain/dataBindings/bindingDiff.js')
  return {
    createBinding: mocks.createBinding,
    findByTestCaseId: mocks.findByTestCaseId,
    updateBinding: mocks.updateBinding,
    setPendingDiff: mocks.setPendingDiff,
    computeBindingDiff: bindingDiff.computeBindingDiff,
  }
})

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findOneByIdInWorkspace: mocks.findScriptByIdInWorkspace,
}))

// The file-cell seed path: workspace lookup (orgId), the sample
// generator, the upload security stack, and the cell write. uploadFileCell
// is mocked on the testDataSets barrel above.
vi.mock('@server/domain/workspaces/index.js', () => ({
  getWorkspaceByIdActive: mocks.getWorkspaceByIdActive,
}))

vi.mock('@server/application/mcp/tools/sampleFile.js', () => ({
  generateSampleFile: mocks.generateSampleFile,
}))

// The field extractor is pure — let the real implementation run; we
// just need stable behavior.
import {
  autoCreateOrDiffTestData,
  toFlatColumns,
  buildInputVariationRows,
} from '../testDataAutoCreate.js'
import { pickRealisticValue } from '@server/domain/testDataSets/realisticValues.js'
import type { IPlannedDataClass, IPlannedDataField } from '@server/db/models/plannedDataField.js'
// The round-trip contract proof walks a real plan
// through shredPlan into provisioning.
import { shredPlan } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

/** A sign-up test's planned fields. */
const SIGNUP_FIELDS: IPlannedDataField[] = [
  { key: 'firstName', value: 'Jane', source: 'fill' },
  { key: 'email', value: 'jane@example.com', source: 'fill' },
]

beforeEach(() => {
  mocks.createTestDataSet.mockReset()
  mocks.appendRowsBulk.mockReset()
  mocks.findTestDataSetById.mockReset()
  mocks.resolveColumnId.mockReset()
  mocks.setFileCell.mockReset()
  mocks.createBinding.mockReset()
  mocks.findByTestCaseId.mockReset()
  mocks.updateBinding.mockReset()
  mocks.setPendingDiff.mockReset()
  mocks.findScriptByIdInWorkspace.mockReset()
  mocks.uploadFileCell.mockReset()
  mocks.getWorkspaceByIdActive.mockReset()
  mocks.generateSampleFile.mockReset()
})

describe('pickRealisticValue', () => {
  it('prefers observed literal when provided', () => {
    expect(pickRealisticValue('firstName', 'Alex')).toBe('Alex')
  })

  it('uses hint table for common name patterns', () => {
    expect(pickRealisticValue('first_name', '')).toBe('Jane')
    expect(pickRealisticValue('city', '')).toBe('Seattle')
    expect(pickRealisticValue('email_address', '')).toBe('jane.doe@example.com')
    expect(pickRealisticValue('zip_code', '')).toBe('98101')
  })

  it('falls back to the field name when no observed value or hint matches', () => {
    expect(pickRealisticValue('weird_custom_field', '')).toBe('weird_custom_field')
  })
})

describe('toFlatColumns', () => {
  it('includes both typed and checked fields, each by its whole name', () => {
    const out = toFlatColumns([
      { name: 'organizationName', value: 'Acme' },
      { name: 'expected_confirmation', value: 'CONF-1' },
    ])
    expect(out).toEqual([
      { name: 'organizationName', value: 'Acme' },
      { name: 'expected_confirmation', value: 'CONF-1' },
    ])
  })

  it('collapses same-name + same-value to one shared column', () => {
    const out = toFlatColumns([
      { name: 'status', value: 'Approved' },
      { name: 'status', value: 'Approved' },
    ])
    expect(out).toEqual([{ name: 'status', value: 'Approved' }])
  })

  it('keeps same-name + different-value under a deterministic suffix', () => {
    const out = toFlatColumns([
      { name: 'status', value: 'Pending' },
      { name: 'status', value: 'Approved' },
    ])
    expect(out).toEqual([
      { name: 'status', value: 'Pending' },
      { name: 'status_2', value: 'Approved' },
    ])
  })

  it('carries no role metadata — output is name+value only', () => {
    const out = toFlatColumns([{ name: 'total', value: 'x' }])
    expect(Object.keys(out[0]!).sort()).toEqual(['name', 'value'])
  })

  it('file wins on same-name collapse — never silently downgraded to text', () => {
    // A text occurrence is emitted first, then a file occurrence of the
    // same name+value collapses in; the kept column must become a file.
    const out = toFlatColumns([
      { name: 'doc', value: '' },
      { name: 'doc', value: '', kind: 'file' },
    ])
    expect(out).toEqual([{ name: 'doc', value: '', kind: 'file' }])
  })

  it('carries freshPerRun onto the column, and only when set', () => {
    const out = toFlatColumns([
      { name: 'username', value: 'testuser', freshPerRun: true },
      { name: 'plan', value: 'free' },
    ])
    expect(out).toEqual([
      { name: 'username', value: 'testuser', freshPerRun: true },
      { name: 'plan', value: 'free' },
    ])
    // non-fresh column stays clean — no freshPerRun key leaks.
    expect('freshPerRun' in out[1]!).toBe(false)
  })

  it('fresh-fill wins on same-name/same-value collapse', () => {
    // The create fill (fresh) and a later assertion of the same value
    // collapse to one column, which must stay fresh (create → verify reuse).
    const out = toFlatColumns([
      { name: 'username', value: 'testuser', freshPerRun: true },
      { name: 'username', value: 'testuser' },
    ])
    expect(out).toEqual([{ name: 'username', value: 'testuser', freshPerRun: true }])
  })
})

describe('autoCreateOrDiffTestData', () => {
  it('skips when no binding exists AND the operator-deleted marker is set', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({
      _id: 'script-1',
      bindingDeletedAt: new Date(),
    })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: SIGNUP_FIELDS,
      createdBy: 'system',
    })

    expect(out).toEqual({ kind: 'skipped', reason: 'operator-deleted' })
    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
    expect(mocks.createBinding).not.toHaveBeenCalled()
  })

  it('creates a Set + binding when no binding exists and no deleted marker', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({
      ok: true,
      binding: { _id: 'binding-1' },
    })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: SIGNUP_FIELDS,
      createdBy: 'system',
    })

    expect(out.kind).toBe('created')
    expect(mocks.createTestDataSet).toHaveBeenCalledTimes(1)
    expect(mocks.appendRowsBulk).toHaveBeenCalledTimes(1)
    expect(mocks.createBinding).toHaveBeenCalledTimes(1)
    // The binding's fieldMappings should default to identity:
    // fieldName → fieldName (the auto-convention).
    const createBindingArgs = mocks.createBinding.mock.calls[0][0]
    expect(createBindingArgs.fieldMappings).toEqual({
      firstName: 'firstName',
      email: 'email',
    })
  })

  it('seeds baseline + one row per input class (dropping the baseline-equal class)', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 3, rowIds: ['r0', 'r1', 'r2'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })

    await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Place an order',
      plannedDataFields: [
        {
          key: 'shippingMethod',
          value: 'standard',
          source: 'fill',
          classes: [
            { key: 'option:standard', label: 'Shipping: standard', value: 'standard', origin: 'dom-constraint', confidence: 'high' },
            { key: 'option:express', label: 'Shipping: express', value: 'express', origin: 'dom-constraint', confidence: 'high' },
            { key: 'option:overnight', label: 'Shipping: overnight', value: 'overnight', origin: 'dom-constraint', confidence: 'high' },
          ],
        },
      ],
      createdBy: 'system',
    })

    expect(mocks.appendRowsBulk).toHaveBeenCalledTimes(1)
    const seededRows = mocks.appendRowsBulk.mock.calls[0][2] as Array<{ variationKey?: string; values: Record<string, string>; label?: string }>
    expect(seededRows.map((r) => r.variationKey)).toEqual([
      undefined, // baseline row carries no variationKey
      'shippingMethod::option:express',
      'shippingMethod::option:overnight',
    ])
    expect(seededRows[1].values).toEqual({ shippingMethod: 'express' })
    expect(seededRows[1].label).toBe('Shipping: express')
  })

  it('regression: regen appends only NEW classes by variationKey and never touches an operator-renamed row', async () => {
    // The Set already has the baseline row + an `express` class row whose
    // label the operator RENAMED. On regen the planner re-emits express +
    // a new overnight class. Only overnight must be appended; express is
    // matched by variationKey (NOT its editable label) and left untouched.
    mocks.findByTestCaseId.mockResolvedValue({
      _id: 'binding-1',
      setId: 'set-1',
      fieldMappings: { shippingMethod: 'shippingMethod' },
    })
    mocks.findTestDataSetById.mockResolvedValue({
      _id: 'set-1',
      // Made by OttoTester: only such a Set takes variation rows.
      createdBy: 'system',
      columns: [{ name: 'shippingMethod' }],
      rows: [
        { id: 'r0', values: { shippingMethod: 'standard' }, consumed: false }, // baseline: no variationKey
        { id: 'r1', variationKey: 'shippingMethod::option:express', values: { shippingMethod: 'express' }, label: 'MY RENAMED LABEL', needsReview: false, consumed: false },
      ],
    })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['r2'] })
    mocks.setPendingDiff.mockResolvedValue({ ok: true })

    await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-2', // regenerated → new content hash
      testCaseId: 'tc-1',
      testCaseName: 'Place an order',
      plannedDataFields: [
        {
          key: 'shippingMethod',
          value: 'standard',
          source: 'fill',
          classes: [
            { key: 'option:express', label: 'Shipping: express', value: 'express', origin: 'dom-constraint', confidence: 'high' },
            { key: 'option:overnight', label: 'Shipping: overnight', value: 'overnight', origin: 'dom-constraint', confidence: 'high' },
          ],
        },
      ],
      createdBy: 'system',
    })

    // Never re-creates the Set (append-only), and appends ONLY the new class.
    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
    expect(mocks.appendRowsBulk).toHaveBeenCalledTimes(1)
    const appended = mocks.appendRowsBulk.mock.calls[0][2] as Array<{ variationKey?: string }>
    expect(appended.map((r) => r.variationKey)).toEqual(['shippingMethod::option:overnight'])
  })

  it('regen with no shape change clears stale pendingDiff (no-changes outcome)', async () => {
    mocks.findByTestCaseId.mockResolvedValue({
      _id: 'binding-1',
      setId: 'set-1',
      fieldMappings: { firstName: 'firstName', email: 'email' },
    })
    mocks.findTestDataSetById.mockResolvedValue({
      _id: 'set-1',
      columns: [{ name: 'firstName' }, { name: 'email' }],
    })
    mocks.setPendingDiff.mockResolvedValue({ ok: true })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: SIGNUP_FIELDS,
      createdBy: 'system',
    })

    expect(out).toEqual({ kind: 'no-changes' })
    expect(mocks.setPendingDiff).toHaveBeenCalledWith('w1', 'binding-1', null)
    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
  })

  it('override invariant: regen never rewrites an existing column, so an operator-set freshPerRun survives', async () => {
    // A binding already exists (regeneration), and the Set has a column the
    // operator toggled OFF. Even though the planner now marks it fresh, the
    // regen (diff) branch must NEVER call the module's only column writer
    // (`createTestDataSet`), so an operator's choice can't be silently
    // overwritten by a re-plan. This pins the invariant against a future
    // diff implementation that might otherwise reach for column writes.
    mocks.findByTestCaseId.mockResolvedValue({
      _id: 'binding-1',
      setId: 'set-1',
      fieldMappings: { newUsername: 'newUsername' },
    })
    mocks.findTestDataSetById.mockResolvedValue({
      _id: 'set-1',
      columns: [{ name: 'newUsername', freshPerRun: false }],
    })
    mocks.setPendingDiff.mockResolvedValue({ ok: true })

    await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Create user',
      plannedDataFields: [{ key: 'newUsername', value: 'testuser', source: 'fill', freshPerRun: true }],
      createdBy: 'system',
    })

    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
  })

  it('regen with shape change stamps the diff', async () => {
    // Previous binding only knew about `firstName`; the plan now also
    // has `email`. That's a warning add.
    mocks.findByTestCaseId.mockResolvedValue({
      _id: 'binding-1',
      setId: 'set-1',
      fieldMappings: { firstName: 'firstName' },
    })
    mocks.findTestDataSetById.mockResolvedValue({
      _id: 'set-1',
      columns: [{ name: 'firstName' }],
    })
    mocks.setPendingDiff.mockResolvedValue({ ok: true })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: SIGNUP_FIELDS,
      createdBy: 'system',
    })

    expect(out.kind).toBe('diff-stamped')
    expect(mocks.setPendingDiff).toHaveBeenCalledTimes(1)
    const [, , diff] = mocks.setPendingDiff.mock.calls[0]
    expect(diff).not.toBeNull()
    expect(diff.entries.some((e: { field: string }) => e.field === 'email')).toBe(true)
  })

  it.each([['no field list', undefined], ['an empty one', []]])('makes nothing for a test with %s', async (_what, plannedDataFields) => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Pure assertion test',
      ...(plannedDataFields ? { plannedDataFields } : {}),
      createdBy: 'system',
    })

    expect(out).toEqual({ kind: 'skipped', reason: 'no-fields' })
    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
    expect(mocks.createBinding).not.toHaveBeenCalled()
  })

  it('a linked test with no data of its own keeps its link, and only a report on it is cleared', async () => {
    const link = { _id: 'binding-1', setId: 'set-1', scriptId: 'script-1', fieldMappings: { field_1: 'field_1' }, pendingDiff: null as unknown }
    const write = () => autoCreateOrDiffTestData({ workspaceId: 'w1', scriptId: 'script-1', testCaseId: 'tc-1', testCaseName: 'Home', createdBy: 'system' })

    mocks.findByTestCaseId.mockResolvedValue(link)
    expect(await write()).toEqual({ kind: 'no-changes' })
    // Nothing to change, so nothing is written.
    expect(mocks.updateBinding).not.toHaveBeenCalled()
    expect(mocks.setPendingDiff).not.toHaveBeenCalled()

    mocks.findByTestCaseId.mockResolvedValue({ ...link, pendingDiff: { entries: [] } })
    await write()
    expect(mocks.setPendingDiff).toHaveBeenCalledExactlyOnceWith('w1', 'binding-1', null)
  })

  // ── Seed from the plan ──────

  it('seeds columns + values from plannedDataFields', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: [
        { key: 'organizationName', value: 'Acme Inc', source: 'fill' },
        { key: 'confirmationNumber', value: 'CONF-42', source: 'assertion' },
      ],
      createdBy: 'system',
    })

    expect(out).toMatchObject({ kind: 'created', columns: ['organizationName', 'confirmationNumber'] })
    // Columns came from the plan keys, not the (literal-free) script.
    const setArgs = mocks.createTestDataSet.mock.calls[0][0]
    expect(setArgs.columns.map((c: { name: string }) => c.name)).toEqual([
      'organizationName',
      'confirmationNumber',
    ])
    // Seed row carries the planner-provided values verbatim.
    const rowArgs = mocks.appendRowsBulk.mock.calls[0][2]
    expect(rowArgs[0].values).toEqual({
      organizationName: 'Acme Inc',
      confirmationNumber: 'CONF-42',
    })
  })

  it('lands freshPerRun on the created column for a create-fresh planned field, false otherwise', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })

    await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Create user',
      // newUsername is a created identifier (fresh); plan is a static choice.
      plannedDataFields: [
        { key: 'newUsername', value: 'testuser', source: 'fill', freshPerRun: true },
        { key: 'plan', value: 'free', source: 'fill' },
      ],
      createdBy: 'system',
    })

    const setArgs = mocks.createTestDataSet.mock.calls[0][0]
    const usernameCol = setArgs.columns.find((c: { name: string }) => c.name === 'newUsername')
    const planCol = setArgs.columns.find((c: { name: string }) => c.name === 'plan')
    expect(usernameCol.freshPerRun).toBe(true)
    expect(planCol.freshPerRun).toBe(false)
  })

  it('provisions a file-type column (no seed value) for a kind:file planned field', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })
    // The seed path: resolve org, generate a sample, push it through the
    // upload stack, write the cell.
    mocks.getWorkspaceByIdActive.mockResolvedValue({ _id: 'w1', orgId: 'org-1' })
    mocks.generateSampleFile.mockResolvedValue({ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png', ext: 'png' })
    mocks.resolveColumnId.mockResolvedValue({ id: 'col-doc', column: { type: 'file' } })
    mocks.uploadFileCell.mockResolvedValue({ kind: 'ok', ref: { sha256: 'h' }, dedupHit: false, fileGeneration: 3 })
    mocks.setFileCell.mockResolvedValue({ ok: true, columnId: 'col-doc' })

    await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Upload test',
      plannedDataFields: [
        { key: 'organizationName', value: 'Acme Inc', source: 'fill' },
        { key: 'supportingDocument', source: 'fill', kind: 'file' },
      ],
      createdBy: 'system',
    })

    // The file field becomes a file-type column...
    const setArgs = mocks.createTestDataSet.mock.calls[0][0]
    const docCol = setArgs.columns.find((c: { name: string }) => c.name === 'supportingDocument')
    expect(docCol.type).toBe('file')
    // ...and the text field keeps its inferred type.
    const orgCol = setArgs.columns.find((c: { name: string }) => c.name === 'organizationName')
    expect(orgCol.type).toBe('string')
    // The seed row carries the text value but NOT the file column (you
    // can't seed a string for a file — we upload a sample instead).
    const rowArgs = mocks.appendRowsBulk.mock.calls[0][2]
    expect(rowArgs[0].values).toEqual({ organizationName: 'Acme Inc' })
    expect(rowArgs[0].values).not.toHaveProperty('supportingDocument')

    // The file cell is seeded with a sample so the upload test
    // passes on its first run: a sample is generated, run through the
    // upload stack scoped to the owning org, and written onto the row.
    expect(mocks.generateSampleFile).toHaveBeenCalledWith('png')
    const uploadArgs = mocks.uploadFileCell.mock.calls[0][0]
    expect(uploadArgs).toMatchObject({ orgId: 'org-1', setId: 'set-1', columnId: 'col-doc' })
    // Trusted synthetic bytes bypass the network scanner via the injected seam.
    const uploadDeps = mocks.uploadFileCell.mock.calls[0][1]
    expect(uploadDeps.scanner.provider).toBe('ottotester-seed')
    expect(mocks.setFileCell).toHaveBeenCalledWith('w1', 'set-1', 'row-1', 'supportingDocument', { sha256: 'h' }, 'system', { fileGeneration: 3 })
    // The org lookup happens once for the whole row, not per column.
    expect(mocks.getWorkspaceByIdActive).toHaveBeenCalledTimes(1)
  })

  it('a file-cell seed failure never rolls back provisioning (best-effort)', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })
    mocks.getWorkspaceByIdActive.mockResolvedValue({ _id: 'w1', orgId: 'org-1' })
    mocks.generateSampleFile.mockResolvedValue({ buffer: Buffer.from([0x89]), mimeType: 'image/png', ext: 'png' })
    mocks.resolveColumnId.mockResolvedValue({ id: 'col-doc', column: { type: 'file' } })
    // The upload stack rejects (e.g. scanner down) — provisioning must
    // still succeed; the operator uploads the file themselves.
    mocks.uploadFileCell.mockResolvedValue({ kind: 'scannerUnavailable', detail: 'scanner down' })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Upload test',
      plannedDataFields: [{ key: 'supportingDocument', source: 'fill', kind: 'file' }],
      createdBy: 'system',
    })

    // The Set + binding still landed despite the seed failing.
    expect(out).toMatchObject({ kind: 'created', columns: ['supportingDocument'] })
    expect(mocks.createBinding).toHaveBeenCalledTimes(1)
    // The seed was attempted but the cell write was skipped on rejection.
    expect(mocks.uploadFileCell).toHaveBeenCalledTimes(1)
    expect(mocks.setFileCell).not.toHaveBeenCalled()
  })

  it('falls back to the realistic-value hint table when a planned field has no value', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })

    await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: [{ key: 'city', source: 'fill' }], // no value
      createdBy: 'system',
    })

    const rowArgs = mocks.appendRowsBulk.mock.calls[0][2]
    expect(rowArgs[0].values).toEqual({ city: 'Seattle' }) // hint-table default
  })

  it('FAILS LOUD on an unnameable planned key — never silently mints field_N', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Signup test',
      plannedDataFields: [{ key: 'field_1', value: 'x', source: 'fill' }],
      createdBy: 'system',
    })

    expect(out.kind).toBe('failed')
    if (out.kind === 'failed') {
      expect(out.reason).toBe('unnameable-field')
      expect(out.detail).toContain('field_1')
    }
    // No Set / binding created — the hard-fail short-circuits before any write.
    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
    expect(mocks.createBinding).not.toHaveBeenCalled()
  })

  it('collapses a fill + assertion sharing a key+value into one column', async () => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: 'Create record',
      plannedDataFields: [
        { key: 'recordTitle', value: 'Test Record', source: 'fill' },
        { key: 'recordTitle', value: 'Test Record', source: 'assertion' },
      ],
      createdBy: 'system',
    })

    expect(out).toMatchObject({ kind: 'created', columns: ['recordTitle'] })
  })

  it('round-trip contract proof: planner keys → shredPlan → provisioned columns (named + seeded, no field_N)', async () => {
    // Walk the chain from a real planner plan to provisioned columns:
    // the planner names the fields → shredPlan persists them on the
    // TestCase → provisioning seeds the Set from them.
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Records',
          tests: [
            {
              name: 'Create record',
              file: 'tests/create.spec.ts',
              plannedDataFields: [
                { key: 'organizationName', value: 'Acme Inc', source: 'fill' },
                { key: 'confirmationNumber', value: 'CONF-42', source: 'assertion' },
              ],
              steps: [{ perform: 'Fill org', expect: [] }],
            },
          ],
        },
      ],
    }
    const shredded = shredPlan(plan).testCases[0]

    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })

    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      testCaseName: shredded!.name,
      plannedDataFields: shredded!.plannedDataFields,
      createdBy: 'system',
    })

    expect(out.kind).toBe('created')
    const columnNames = (mocks.createTestDataSet.mock.calls[0][0].columns as Array<{ name: string }>).map(
      (c) => c.name,
    )
    // Columns are named by the planner's keys, in order, and NONE is a
    // field_N placeholder.
    expect(columnNames).toEqual(['organizationName', 'confirmationNumber'])
    expect(columnNames.some((n) => /^field_\d+$/.test(n))).toBe(false)
    // Seeded with the planner's values.
    expect(mocks.appendRowsBulk.mock.calls[0][2][0].values).toEqual({
      organizationName: 'Acme Inc',
      confirmationNumber: 'CONF-42',
    })
  })
})

// ── Input-variation row builder (one-variable-at-a-time) ──────────
describe('buildInputVariationRows', () => {
  const cls = (over: Partial<IPlannedDataClass> & { key: string; value: string }): IPlannedDataClass => ({
    label: `label-${over.key}`,
    origin: 'dom-constraint',
    confidence: 'high',
    ...over,
  })

  it('returns just the baseline row when no field carries classes', () => {
    const rows = buildInputVariationRows(
      [{ name: 'title', value: 'Sample' }],
      new Map(),
    )
    expect(rows).toHaveLength(1)
    // Baseline carries NO variationKey (it isn't a variation) — matches the
    // single seed row from before input variations exactly on the
    // no-classes path.
    expect(rows[0].variationKey).toBeUndefined()
    expect(rows[0].values).toEqual({ title: 'Sample' })
    expect(rows[0].label).toBeUndefined()
    expect(rows[0].needsReview).toBeUndefined()
  })

  it('seeds one row per dropdown option, drops the option equal to baseline, and varies only that field', () => {
    const rows = buildInputVariationRows(
      [{ name: 'shippingMethod', value: 'standard' }],
      new Map([
        ['shippingMethod', [
          cls({ key: 'option:standard', value: 'standard' }),
          cls({ key: 'option:express', value: 'express' }),
          cls({ key: 'option:overnight', value: 'overnight' }),
        ]],
      ]),
    )
    // baseline (no key) + express + overnight (standard == baseline → dropped)
    expect(rows.map((r) => r.variationKey)).toEqual([
      undefined,
      'shippingMethod::option:express',
      'shippingMethod::option:overnight',
    ])
    expect(rows[1].values).toEqual({ shippingMethod: 'express' })
    expect(rows[1].label).toBe('label-option:express')
    expect(rows[1].needsReview).toBeUndefined() // high-confidence → clean
  })

  it('holds every OTHER field at baseline in each class row (OVAT)', () => {
    const rows = buildInputVariationRows(
      [
        { name: 'shippingMethod', value: 'standard' },
        { name: 'quantity', value: '2' },
      ],
      new Map([
        ['shippingMethod', [cls({ key: 'option:express', value: 'express' })]],
        ['quantity', [cls({ key: 'max', value: '999' })]],
      ]),
    )
    const shipRow = rows.find((r) => r.variationKey === 'shippingMethod::option:express')!
    const qtyRow = rows.find((r) => r.variationKey === 'quantity::max')!
    expect(shipRow.values).toEqual({ shippingMethod: 'express', quantity: '2' })
    expect(qtyRow.values).toEqual({ shippingMethod: 'standard', quantity: '999' })
  })

  it('orders class rows by origin trust (dom-constraint before heuristic) and stamps needsReview on low-confidence rows', () => {
    const rows = buildInputVariationRows(
      [
        { name: 'coupon', value: 'SAVE10' }, // field 0, heuristic class
        { name: 'tier', value: 'bronze' }, // field 1, dom-constraint class
      ],
      new Map([
        ['coupon', [cls({ key: 'format:pct', value: 'PCT25', origin: 'heuristic', confidence: 'low' })]],
        ['tier', [cls({ key: 'option:gold', value: 'gold' })]],
      ]),
    )
    // dom-constraint (tier) sorts before heuristic (coupon) despite field order
    expect(rows.map((r) => r.variationKey)).toEqual([
      undefined, // baseline row carries no variationKey
      'tier::option:gold',
      'coupon::format:pct',
    ])
    const couponRow = rows.find((r) => r.variationKey === 'coupon::format:pct')!
    expect(couponRow.needsReview).toBe(true) // low confidence → flagged
    const tierRow = rows.find((r) => r.variationKey === 'tier::option:gold')!
    expect(tierRow.needsReview).toBeUndefined()
  })

  it('produces a stable variationKey for the same class across calls (regen dedup identity)', () => {
    const build = () =>
      buildInputVariationRows(
        [{ name: 'shippingMethod', value: 'standard' }],
        new Map([['shippingMethod', [cls({ key: 'option:express', value: 'express' })]]]),
      )
    expect(build()[1].variationKey).toBe(build()[1].variationKey)
    expect(build()[1].variationKey).toBe('shippingMethod::option:express')
  })

  it('skips file columns in the seeded values', () => {
    const rows = buildInputVariationRows(
      [
        { name: 'title', value: 'Sample' },
        { name: 'attachment', value: '', kind: 'file' },
      ],
      new Map([['title', [cls({ key: 'format:x', value: 'Other' })]]]),
    )
    for (const r of rows) expect(r.values).not.toHaveProperty('attachment')
  })
})

describe('autoCreateOrDiffTestData — values handed on between tests (ADR 0041)', () => {
  beforeEach(() => {
    mocks.findByTestCaseId.mockResolvedValue(null)
    mocks.findScriptByIdInWorkspace.mockResolvedValue({ _id: 'script-1' })
    mocks.createTestDataSet.mockResolvedValue({ _id: 'set-1' })
    mocks.appendRowsBulk.mockResolvedValue({ ok: true, appended: 1, rowIds: ['row-1'] })
    mocks.createBinding.mockResolvedValue({ ok: true, binding: { _id: 'binding-1' } })
  })

  it('makes no column for a from field or a handOn field', async () => {
    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1', scriptId: 'script-1', testCaseId: 'tc-1', testCaseName: 'Terminate an employee',
      plannedDataFields: [
        { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
        { key: 'employeeId', source: 'handOn' },
        { key: 'terminationReason', value: 'Resigned', source: 'fill' },
      ],
      createdBy: 'system',
    })

    expect(out).toMatchObject({ kind: 'created', columns: ['terminationReason'] })
    const setArgs = mocks.createTestDataSet.mock.calls[0][0]
    expect(setArgs.columns.map((c: { name: string }) => c.name)).toEqual(['terminationReason'])
  })

  it('makes no Set at all for a test whose only fields come from a prerequisite test', async () => {
    const out = await autoCreateOrDiffTestData({
      workspaceId: 'w1', scriptId: 'script-1', testCaseId: 'tc-1', testCaseName: 'Terminate an employee',
      plannedDataFields: [
        { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
      ],
      createdBy: 'system',
    })

    expect(out).toEqual({ kind: 'skipped', reason: 'no-fields' })
    expect(mocks.createTestDataSet).not.toHaveBeenCalled()
    expect(mocks.createBinding).not.toHaveBeenCalled()
  })
})
