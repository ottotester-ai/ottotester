/**
 * `add_test_data_field` — the test writer adds a Test Data field for a
 * value its test needs that the plan didn't give.
 *
 * A writer exploring the app often needs a value the plan never named: an
 * employee to pick from a list, a date range to filter by. Typed into the
 * script as quoted text, such a value works only where the test was
 * written. With this tool the writer names the value as a field instead,
 * and the script reads it as `data.<key>`, so a tester can change it for
 * each environment. The field is saved on the test's plan and gets its
 * Test Data column once the script is saved, through the same steps as a
 * value the typed-value rewrite finds (`parameterizeTypedValues`); this
 * tool only gives the field the writer's own name.
 *
 * The test writer only. The healer has no such tool: the typed-value
 * rewrite runs on healed scripts too.
 *
 * Layer: `application/mcp/tools/`, one file per custom agent tool. The
 * handler is pure: it checks the request and hands the field to the
 * caller, which keeps the fields for the test it is writing.
 */
import {
  isValidDataFieldKey,
  onlyChecked,
  type IPlannedDataField,
} from '@server/db/models/plannedDataField.js'

export const ADD_TEST_DATA_FIELD_TOOL = 'add_test_data_field'

const ADD_TEST_DATA_FIELD_DESCRIPTION =
  'Add a Test Data field for a value this test needs that the plan did not give: a value you type in, ' +
  'or a name you pick or check, such as an employee to choose from a list or a date range to filter by. ' +
  'The value is saved in the test\'s Test Data, where a tester can change it for each environment, and the ' +
  'script reads it as data.<key>. Never type such a value into the script as quoted text. Not for sign-in ' +
  'values, which come from the sign-in helper.'

/** Legacy `ChatCompletionTool` shape, as the generator's other custom
 * tools (`make_sample_file`, `done`). */
export function getAddTestDataFieldTool() {
  return {
    type: 'function' as const,
    function: {
      name: ADD_TEST_DATA_FIELD_TOOL,
      description: ADD_TEST_DATA_FIELD_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'The field\'s name in lowercase camelCase, such as employeeName or fromDate. The script reads it as data.<key>.',
          },
          value: {
            type: 'string',
            description: 'The value to use, exactly as you type it or as the page shows it.',
          },
          source: {
            type: 'string',
            enum: ['fill', 'assertion'],
            description: '`fill` for a value the test types in or picks; `assertion` for one it only checks.',
          },
        },
        required: ['key', 'value'],
      },
    },
  }
}

/**
 * Check a request and, when it is sound, hand the field to `onAdd`.
 * Returns what the writer reads back. Refuses a name that can't be a
 * field's (`isValidDataFieldKey`), a name the test already has, an empty
 * value, and a sign-in value, which never becomes Test Data.
 */
export function handleAddTestDataField(params: {
  args: unknown
  /** Every field key the test has, planned or added. */
  existingKeys: ReadonlySet<string>
  /** Saved sign-in values. */
  secretValues: ReadonlySet<string>
  /** The test checks exactly what a team's own test checks, so a value it
   * only checks is the team's and no field. */
  keepsAllChecks?: boolean
  onAdd: (field: IPlannedDataField) => void
}): string {
  const args = (params.args ?? {}) as { key?: unknown; value?: unknown; source?: unknown }
  const key = typeof args.key === 'string' ? args.key.trim() : ''
  const value = typeof args.value === 'string' ? args.value : ''
  const source = args.source === 'assertion' ? 'assertion' : 'fill'
  if (!isValidDataFieldKey(key)) {
    return `"${key}" can't be a field name. Use lowercase camelCase letters and digits, starting with a letter, such as employeeName.`
  }
  if (params.existingKeys.has(key)) {
    return `This test already has data.${key}. Read it in the script as data.${key}, or pick another name for a different value.`
  }
  if (value.trim() === '') {
    return 'Give the value to use. An empty value only clears a field, so it needs no Test Data.'
  }
  if (params.secretValues.has(value)) {
    return 'That is a sign-in value. Sign-in values come from the sign-in helper and never go in Test Data.'
  }
  if (params.keepsAllChecks && onlyChecked({ source })) {
    return "This test checks exactly what the team's own test checks, so a value it only checks is written as their code has it. Add a field only for a value the test types or picks."
  }
  params.onAdd({ key, value, source })
  return `Added data.${key}. While you explore, use ${JSON.stringify(value)}. In the script, read it as data.${key}, never as quoted text.`
}
