/**
 * `fill_from_test_data` tool: types a value from a Test Data Set the tester
 * picked into the field the agent points at, without the agent ever seeing
 * the value.
 *
 * For secret columns. A Set's secret cells are stored as they are and only
 * hidden on screen, so the planner's and the generator's prompts show a
 * secret column's name but never its value. When the agent needs that
 * value typed while it explores, it calls this tool with the column and a
 * locator, and the server types the value in through the same value-hiding
 * code sign-in uses (`fillFieldsWithoutShowing`). The result names the
 * column, never the value, and an error has the value replaced. The value
 * joins the run's hidden list before it is typed, since the page then shows
 * it and the next snapshot would hand it back to the agent.
 *
 * Only a Set the agent's caller allows: the run's picked Sets for the
 * planner, the test's own chosen Set for the generator. The Set must also
 * be this variant's, read through the workspace-scoped repository. Values
 * come from the first row, the row exploration uses.
 *
 * Not `fill_login_step`: that tool drives sign-in pages, refuses when a
 * curated sign-in helper is installed, and reads a role's saved login, not
 * a Set.
 */
import { findById as findTestDataSetById } from '@server/domain/testDataSets/index.js'
import { freshenValue, isFreshenableType } from '@server/application/runs/freshValue.js'
import { fillFieldsWithoutShowing } from '@server/infrastructure/auth/index.js'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'

export const FILL_FROM_TEST_DATA_TOOL = 'fill_from_test_data'

const DESCRIPTION =
  'Type a value from a picked Test Data Set into a field on the current page, without you seeing the value. ' +
  'Use it for a secret column, whose value the prompt never shows. Find the field by reading the page ' +
  '(browser_snapshot) and pass a Playwright locator for it; prefer role- or label-based locators. ' +
  'The value comes from the Set\'s first row. In the spec you write, still read the field as `data.<key>`.'

/** The tool's schema, in the shape the agents' runner takes. */
export function getFillFromTestDataTool() {
  return {
    type: 'function' as const,
    function: {
      name: FILL_FROM_TEST_DATA_TOOL,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          testDataSetId: { type: 'string', description: 'The id of the picked Test Data Set, as the prompt lists it.' },
          column: { type: 'string', description: 'The Set\'s column whose value to type, exactly as the prompt lists it.' },
          selector: { type: 'string', description: 'A Playwright locator for the input to type into. Resolved with `.first()`, so make it specific to one element.' },
        },
        required: ['testDataSetId', 'column', 'selector'],
        additionalProperties: false,
      },
    },
  }
}

export interface HandleFillFromTestDataParams {
  args: Record<string, unknown>
  mcpClient: PlaywrightMcpClient
  workspaceId: string
  variantId: string
  /** The Sets this agent may read: the run's picked Sets (planner) or the
   * test's chosen Set (generator). Any other id is refused. */
  allowedSetIds: ReadonlySet<string>
  /** The token that makes a "new value each run" column's value unique for
   * this exploration, by column name. A run freshens such a column, so
   * typing its stored value here would explore with a value the run never
   * uses, and could collide with what an earlier attempt made. */
  freshToken: (column: string) => string
  /** Adds the value about to be typed to the run's hidden list. The page
   * shows what was typed into a plain text field, so the next page snapshot
   * would hand it back to the model; a fresh value isn't in the list the run
   * started with. Called before typing, so an error is covered too. */
  hideValue: (value: string) => void
}

const refuse = (error: string): string => JSON.stringify({ ok: false, error })

/** Type the first row's value of `column` into `selector`. Returns the
 * tool result as JSON. Never includes the value. */
export async function handleFillFromTestData(p: HandleFillFromTestDataParams): Promise<string> {
  const setId = typeof p.args.testDataSetId === 'string' ? p.args.testDataSetId.trim() : ''
  const columnName = typeof p.args.column === 'string' ? p.args.column : ''
  const selector = typeof p.args.selector === 'string' ? p.args.selector.trim() : ''
  if (!setId || !columnName || !selector) {
    return refuse('fill_from_test_data needs testDataSetId, column and selector.')
  }
  if (!p.allowedSetIds.has(setId)) {
    return refuse('That Test Data Set isn\'t one this test can read. Use the id of a picked Set from the prompt.')
  }
  const set = await findTestDataSetById(p.workspaceId, setId)
  if (!set || set.variantId !== p.variantId) {
    return refuse('That Test Data Set was deleted or isn\'t one of this variant\'s Sets.')
  }
  const column = set.columns.find((c) => c.name === columnName && !c.system)
  if (!column) {
    const names = set.columns.filter((c) => !c.system).map((c) => c.name)
    return refuse(`"${set.name}" has no column named ${JSON.stringify(columnName)}. Its columns: ${names.join(', ')}.`)
  }
  if (column.type === 'file') {
    return refuse(`${JSON.stringify(columnName)} holds a file, not a value to type. Upload it with make_sample_file and setInputFiles.`)
  }
  const stored = set.rows[0]?.values?.[column.name] ?? column.default
  if (!column.freshPerRun && (stored === undefined || stored === '')) {
    return refuse(`"${set.name}" has no value for ${JSON.stringify(columnName)} in its first row.`)
  }
  const value = column.freshPerRun && isFreshenableType(column.type)
    ? freshenValue(stored ?? '', column.type, p.freshToken(column.name))
    : stored ?? ''
  p.hideValue(value)
  const result = await fillFieldsWithoutShowing(
    p.mcpClient,
    [{ selector, value }],
    `${FILL_FROM_TEST_DATA_TOOL} (set="${set.name}", column=${JSON.stringify(columnName)})`,
  )
  if (!result.ok) return refuse(result.error)
  return JSON.stringify({ ok: true, filled: columnName })
}
