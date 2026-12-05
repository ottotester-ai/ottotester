/**
 * shredPlan — planner → TestCase data path for the
 * `plannedDataFields` field.
 *
 * Contracts pinned here:
 *
 *   1. **Round-trip** — planned data fields on a planner test land on
 *      the shredded `plannedDataFields` intact (key + value + source).
 *   2. **Absent-vs-empty** — a test with no field and a test the
 *      planner emitted with `[]` both shred to `plannedDataFields ===
 *      undefined` (matches the Mongoose subdoc's `default: undefined`).
 *   3. **Structural validation** — entries missing a key or carrying an
 *      invalid source are dropped silently; an unnameable-but-structural
 *      key (`field_1`) is deliberately KEPT so the provisioning gate can
 *      raise the operator-facing hard-fail rather than this seam
 *      swallowing it.
 */
import { describe, it, expect } from 'vitest'
import { shredPlan } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

function planWith(plannedDataFields: unknown): PlaywrightPlan {
  return {
    suites: [
      {
        name: 'Records',
        tests: [
          {
            name: 'Admin can create a record',
            file: 'tests/records/create.spec.ts',
            // cast: the test deliberately feeds malformed shapes the
            // typed field wouldn't allow, to exercise the shred-seam
            // defensive validation.
            plannedDataFields: plannedDataFields as never,
            steps: [{ perform: 'Fill title', expect: [] }],
          },
        ],
      },
    ],
  }
}

describe('shredPlan — plannedDataFields round-trip', () => {
  it('threads valid planned data fields through intact', () => {
    const result = shredPlan(
      planWith([
        { key: 'recordTitle', value: 'Test Record', source: 'fill' },
        { key: 'confirmationNumber', source: 'assertion' },
      ]),
    )
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'recordTitle', value: 'Test Record', source: 'fill' },
      { key: 'confirmationNumber', source: 'assertion' },
    ])
  })

  it("keeps a field's id on the page, and the answer that opens it, trimmed", () => {
    const result = shredPlan(
      planWith([
        { key: 'country', value: 'USA: UNITED STATES', source: 'fill', pageId: ' applicant--country ' },
        { key: 'state', value: 'WA: Washington', source: 'fill', pageId: 'applicant--state', opensWhen: ' when Country is USA: UNITED STATES ' },
        { key: 'other', source: 'fill', pageId: '  ', opensWhen: '' },
      ]),
    )
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'country', value: 'USA: UNITED STATES', source: 'fill', pageId: 'applicant--country' },
      { key: 'state', value: 'WA: Washington', source: 'fill', pageId: 'applicant--state', opensWhen: 'when Country is USA: UNITED STATES' },
      { key: 'other', source: 'fill' },
    ])
  })

  it('leaves plannedDataFields undefined when the field is absent', () => {
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Public',
          tests: [{ name: '404 page', file: 'tests/404.spec.ts', steps: [{ perform: 'Navigate', expect: [] }] }],
        },
      ],
    }
    expect(shredPlan(plan).testCases[0].plannedDataFields).toBeUndefined()
  })

  it('strips a stray empty array to undefined (preserves absent signal)', () => {
    expect(shredPlan(planWith([])).testCases[0].plannedDataFields).toBeUndefined()
  })

  it('drops entries with a missing key or invalid source, keeps the valid subset', () => {
    const result = shredPlan(
      planWith([
        { key: 'recordTitle', value: 'Test Record', source: 'fill' },
        { value: 'no key', source: 'fill' }, // dropped — no key
        { key: 'badSource', source: 'expected' }, // dropped — invalid source
        { key: '   ', source: 'fill' }, // dropped — blank key
        'not an object', // dropped
      ]),
    )
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'recordTitle', value: 'Test Record', source: 'fill' },
    ])
  })

  it('threads kind:file through for a file-upload field', () => {
    const result = shredPlan(
      planWith([
        { key: 'recordTitle', value: 'Test Record', source: 'fill' },
        { key: 'supportingDocument', source: 'fill', kind: 'file' },
      ]),
    )
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'recordTitle', value: 'Test Record', source: 'fill' },
      { key: 'supportingDocument', source: 'fill', kind: 'file' },
    ])
  })

  it('ignores a non-file kind (only file is meaningful — text is the default)', () => {
    const result = shredPlan(planWith([{ key: 'note', source: 'fill', kind: 'text' }]))
    // kind:'text' is the default — it isn't carried, leaving a clean entry.
    expect(result.testCases[0].plannedDataFields).toEqual([{ key: 'note', source: 'fill' }])
  })

  it('carries freshPerRun through on a fill', () => {
    const result = shredPlan(planWith([
      { key: 'newUsername', value: 'testuser', source: 'fill', freshPerRun: true },
    ]))
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'newUsername', value: 'testuser', source: 'fill', freshPerRun: true },
    ])
  })

  it('drops freshPerRun on an assertion — the fill-only guard (never freshen a value the test only checks)', () => {
    const result = shredPlan(planWith([
      { key: 'confirmationNumber', source: 'assertion', freshPerRun: true },
    ]))
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'confirmationNumber', source: 'assertion' },
    ])
  })

  it('drops freshPerRun on a file field — file columns are never freshened', () => {
    const result = shredPlan(planWith([
      { key: 'avatar', source: 'fill', kind: 'file', freshPerRun: true },
    ]))
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'avatar', source: 'fill', kind: 'file' },
    ])
  })

  it('ignores freshPerRun:false / absent, leaving a clean entry (no metadata leak)', () => {
    const result = shredPlan(planWith([
      { key: 'plan', source: 'fill', freshPerRun: false },
      { key: 'city', source: 'fill' },
    ]))
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'plan', source: 'fill' },
      { key: 'city', source: 'fill' },
    ])
  })

  it('merges a split identity — drops the redundant assertion field, keeps the fill', () => {
    // The planner split one username across a `fill` (search + create) and
    // an `assertion` (verify) of the same value. The shred path collapses
    // them so search/create/verify resolve to one field.
    const result = shredPlan(planWith([
      { key: 'searchUsername', value: 'testuser123', source: 'fill', freshPerRun: true },
      { key: 'userRole', value: 'Admin', source: 'fill' },
      { key: 'createdUsername', value: 'testuser123', source: 'assertion' },
    ]))
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'searchUsername', value: 'testuser123', source: 'fill', freshPerRun: true },
      { key: 'userRole', value: 'Admin', source: 'fill' },
    ])
  })

  it('does not merge distinct fields that share a literal value (false-positive guard)', () => {
    const result = shredPlan(planWith([
      { key: 'firstName', value: 'Test', source: 'fill' },
      { key: 'lastName', value: 'Test', source: 'assertion' },
    ]))
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'firstName', value: 'Test', source: 'fill' },
      { key: 'lastName', value: 'Test', source: 'assertion' },
    ])
  })

  it('KEEPS a structurally-valid-but-unnameable key (field_N) for the provisioning hard-fail', () => {
    // The shred seam does not enforce key SEMANTICS — it carries a
    // field_N key through so the operator-facing "unnameable field"
    // diagnostic fires loudly at provisioning, not as a silent drop here.
    const result = shredPlan(planWith([{ key: 'field_1', source: 'fill' }]))
    expect(result.testCases[0].plannedDataFields).toEqual([{ key: 'field_1', source: 'fill' }])
  })

  // ── Input classes survive the shred on fill fields only ──
  const cls = { key: 'option:express', label: 'Shipping: express', value: 'express', origin: 'dom-constraint', confidence: 'high' }

  it('threads VALID input classes through on a fill field', () => {
    const result = shredPlan(
      planWith([{ key: 'shippingMethod', value: 'standard', source: 'fill', classes: [cls] }]),
    )
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'shippingMethod', value: 'standard', source: 'fill', classes: [cls] },
    ])
  })

  it('drops classes on an assertion field (classes are for typed values only)', () => {
    const result = shredPlan(
      planWith([{ key: 'total', value: '$10', source: 'assertion', classes: [cls] }]),
    )
    expect(result.testCases[0].plannedDataFields).toEqual([
      { key: 'total', value: '$10', source: 'assertion' },
    ])
  })

  it('sanitizes malformed class entries (keeps well-formed, drops the rest)', () => {
    const result = shredPlan(
      planWith([
        {
          key: 'shippingMethod',
          value: 'standard',
          source: 'fill',
          classes: [cls, { key: 'bad', label: '', value: 'x', origin: 'dom-constraint', confidence: 'high' }],
        },
      ]),
    )
    expect(result.testCases[0].plannedDataFields?.[0].classes).toEqual([cls])
  })
})

describe('shredPlan — values handed on between tests (ADR 0041)', () => {
  const fieldsOf = (fields: unknown) => shredPlan(planWith(fields)).testCases[0].plannedDataFields

  it('carries a from, trimmed, and a handOn source', () => {
    expect(fieldsOf([
      { key: 'employeeFirstName', source: 'fill', from: { stateId: ' employee:exists ', key: ' employeeFirstName ' } },
      { key: 'employeeId', source: 'handOn' },
    ])).toEqual([
      { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
      { key: 'employeeId', source: 'handOn' },
    ])
  })

  it('drops a from on a handOn or file field, and freshPerRun and classes on a from field', () => {
    expect(fieldsOf([
      { key: 'employeeId', source: 'handOn', from: { stateId: 'employee:exists', key: 'employeeId' } },
      { key: 'photo', source: 'fill', kind: 'file', from: { stateId: 'employee:exists', key: 'photo' } },
      { key: 'employeeFirstName', source: 'fill', freshPerRun: true, from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
    ])).toEqual([
      { key: 'employeeId', source: 'handOn' },
      { key: 'photo', source: 'fill', kind: 'file' },
      { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
    ])
  })
})
