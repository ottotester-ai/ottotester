/**
 * `add_test_data_field`: the writer adds a field for a value the plan
 * didn't give. Pins what it accepts and what it refuses.
 */
import { describe, it, expect } from 'vitest'
import { handleAddTestDataField, getAddTestDataFieldTool } from '../addTestDataField.js'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'

function call(args: unknown, existing: string[] = [], secrets: string[] = [], keepsAllChecks?: boolean) {
  const added: IPlannedDataField[] = []
  const reply = handleAddTestDataField({
    args,
    existingKeys: new Set(existing),
    secretValues: new Set(secrets),
    ...(keepsAllChecks !== undefined ? { keepsAllChecks } : {}),
    onAdd: f => added.push(f),
  })
  return { reply, added }
}

describe('add_test_data_field', () => {
  it('adds a typed-in field and tells the writer how to read it', () => {
    const { reply, added } = call({ key: 'employeeName', value: 'Pat Kim' })
    expect(added).toEqual([{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }])
    expect(reply).toContain('data.employeeName')
  })

  it('adds a checked field when asked', () => {
    expect(call({ key: 'status', value: 'Rejected', source: 'assertion' }).added).toEqual([
      { key: 'status', value: 'Rejected', source: 'assertion' },
    ])
  })

  it("refuses a checked one in a test that checks what a team's own does, and adds what it types", () => {
    const { reply, added } = call({ key: 'status', value: 'closed', source: 'assertion' }, [], [], true)
    expect(added).toEqual([])
    expect(reply).toContain("is written as their code has it")
    expect(call({ key: 'term', value: 'grants' }, [], [], true).added).toHaveLength(1)
    expect(call({ key: 'status', value: 'closed', source: 'assertion' }, [], [], false).added).toHaveLength(1)
  })

  it('refuses a name that cannot be a field', () => {
    for (const key of ['Employee Name', 'field_1', '1st', '']) {
      const { reply, added } = call({ key, value: 'x' })
      expect(added).toEqual([])
      expect(reply).toContain("can't be a field name")
    }
  })

  it('refuses a name the test already has', () => {
    const { reply, added } = call({ key: 'days', value: '10' }, ['days'])
    expect(added).toEqual([])
    expect(reply).toContain('already has data.days')
  })

  it('refuses an empty value and a sign-in value', () => {
    expect(call({ key: 'note', value: '  ' }).added).toEqual([])
    const secret = call({ key: 'password', value: 'hunter22' }, [], ['hunter22'])
    expect(secret.added).toEqual([])
    expect(secret.reply).toContain('sign-in value')
  })

  it('offers the tool under its name, with key and value required', () => {
    const tool = getAddTestDataFieldTool()
    expect(tool.function.name).toBe('add_test_data_field')
    expect(tool.function.parameters.required).toEqual(['key', 'value'])
  })
})
