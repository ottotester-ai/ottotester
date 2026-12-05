/**
 * `fill_from_test_data`: types a picked Set's first-row value into a field
 * without the value reaching the agent. The browser call gets the value in
 * its code only; the intent, the result and any error never carry it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const findById = vi.hoisted(() => vi.fn())
vi.mock('@server/domain/testDataSets/index.js', () => ({ findById }))

import { handleFillFromTestData, getFillFromTestDataTool, FILL_FROM_TEST_DATA_TOOL } from '../fillFromTestData.js'

const SECRET = 'Portal-Pa55-xyz'

const set = {
  _id: 'set-1',
  name: 'SF-424 application',
  variantId: 'variant-1',
  columns: [
    { name: 'portal_password', type: 'string', sensitive: true, system: false },
    { name: 'budget_file', type: 'file', sensitive: false, system: false },
    { name: 'empty_col', type: 'string', sensitive: false, system: false },
    { name: 'new_user', type: 'string', sensitive: true, freshPerRun: true, system: false },
    { name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
  ],
  rows: [{ id: 'r1', values: { portal_password: SECRET, new_user: 'casey' }, consumed: false }],
}

function mcp(result: { isError?: boolean; content: string } = { content: '{"url":"https://app.test/form"}' }) {
  return { callTool: vi.fn(async () => result) }
}

const hidden: string[] = []

const base = (client: ReturnType<typeof mcp>, args: Record<string, unknown>) => ({
  args,
  mcpClient: client as never,
  workspaceId: 'ws-1',
  variantId: 'variant-1',
  allowedSetIds: new Set(['set-1']),
  freshToken: (column: string) => `token-${column}`,
  hideValue: (value: string) => { hidden.push(value) },
})

beforeEach(() => {
  findById.mockReset()
  findById.mockResolvedValue(set)
  hidden.length = 0
})

describe('fill_from_test_data', () => {
  it('types the first row\'s value with a call whose intent and result never carry it', async () => {
    const client = mcp()
    const result = await handleFillFromTestData(base(client, { testDataSetId: 'set-1', column: 'portal_password', selector: 'role=textbox[name="Password"]' }))
    expect(JSON.parse(result)).toEqual({ ok: true, filled: 'portal_password' })
    expect(result).not.toContain(SECRET)
    const [tool, callArgs] = client.callTool.mock.calls[0] as unknown as [string, { intent: string; code: string }]
    expect(tool).toBe('browser_run_code_unsafe')
    expect(callArgs.code).toContain(JSON.stringify(SECRET))
    expect(callArgs.intent).not.toContain(SECRET)
    // The page now shows it, so the run hides it from the next snapshot.
    expect(hidden).toEqual([SECRET])
  })

  it('types a new value for a secret column that gets one each run, as runs do', async () => {
    const client = mcp()
    const result = await handleFillFromTestData(base(client, { testDataSetId: 'set-1', column: 'new_user', selector: '#user' }))
    expect(JSON.parse(result).ok).toBe(true)
    const code = (client.callTool.mock.calls[0] as unknown as [string, { code: string }])[1].code
    expect(code).not.toContain('"casey"')
    expect(code).toMatch(/casey/)
    // The fresh value, not the stored one, is what the page shows and the run hides.
    expect(hidden).toHaveLength(1)
    expect(hidden[0]).not.toBe('casey')
    expect(code).toContain(JSON.stringify(hidden[0]))
  })

  it('replaces the value in an error from the browser', async () => {
    const client = mcp({ isError: true, content: `fill failed while typing ${SECRET} into the field` })
    const result = await handleFillFromTestData(base(client, { testDataSetId: 'set-1', column: 'portal_password', selector: '#pw' }))
    expect(JSON.parse(result).ok).toBe(false)
    expect(result).not.toContain(SECRET)
    expect(result).toContain('[REDACTED]')
  })

  it('refuses a Set this agent may not read, without loading it', async () => {
    const client = mcp()
    const result = await handleFillFromTestData(base(client, { testDataSetId: 'set-other', column: 'portal_password', selector: '#pw' }))
    expect(JSON.parse(result).ok).toBe(false)
    expect(findById).not.toHaveBeenCalled()
    expect(client.callTool).not.toHaveBeenCalled()
  })

  it('refuses a Set that is now another variant\'s', async () => {
    findById.mockResolvedValue({ ...set, variantId: 'variant-2' })
    const client = mcp()
    expect(JSON.parse(await handleFillFromTestData(base(client, { testDataSetId: 'set-1', column: 'portal_password', selector: '#pw' }))).ok).toBe(false)
    expect(client.callTool).not.toHaveBeenCalled()
  })

  it('refuses an unknown column, a file column, an empty value and a system column, naming no value', async () => {
    for (const column of ['nope', 'budget_file', 'empty_col', '$CONSUMED']) {
      const client = mcp()
      const result = await handleFillFromTestData(base(client, { testDataSetId: 'set-1', column, selector: '#x' }))
      expect(JSON.parse(result).ok).toBe(false)
      expect(result).not.toContain(SECRET)
      expect(client.callTool).not.toHaveBeenCalled()
    }
    expect(hidden).toEqual([])
  })

  it('is offered under its own name with the three arguments it needs', () => {
    const tool = getFillFromTestDataTool()
    expect(tool.function.name).toBe(FILL_FROM_TEST_DATA_TOOL)
    expect(tool.function.parameters.required).toEqual(['testDataSetId', 'column', 'selector'])
  })
})
