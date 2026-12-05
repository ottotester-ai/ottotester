/**
 * The page an agent's `<agent>_setup_page` opens: always the run's own
 * seed, whatever the call names, unless the pipeline set the page up itself
 * with a seed it wrote. `explorationSetup.realRun.test.ts` checks the same
 * in the real browser tool.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { agentParameters, withRunSeed } from '../mcpClient.js'
import { SEED_SPEC_PATH } from '@server/db/models/reservedSpecFile.js'

let cwd: string
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-seed-'))
  fs.mkdirSync(path.join(cwd, 'tests'))
  fs.writeFileSync(path.join(cwd, SEED_SPEC_PATH), '// seed\n')
})
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }))

describe('withRunSeed', () => {
  it.each(['planner_setup_page', 'generator_setup_page'])('gives %s the run\'s own seed, over one the call names', (name) => {
    expect(withRunSeed(name, { project: 'Chromium' }, cwd)).toEqual({ project: 'Chromium', seedFile: SEED_SPEC_PATH })
    expect(withRunSeed(name, { project: 'Chromium', seedFile: 'tests/seed.spec.ts' }, cwd)).toEqual({ project: 'Chromium', seedFile: SEED_SPEC_PATH })
  })

  it('keeps the seed the pipeline wrote for its own setup', () => {
    const args = { project: 'Requires employee:exists', seedFile: 'tests/terminate.spec.ts' }
    expect(withRunSeed('generator_setup_page', args, cwd, true)).toBe(args)
  })

  it('changes no other tool\'s call, and none in a folder with no seed', () => {
    const args = { url: '/', seedFile: 'x' }
    expect(withRunSeed('browser_navigate', args, cwd)).toBe(args)
    fs.rmSync(path.join(cwd, SEED_SPEC_PATH))
    expect(withRunSeed('planner_setup_page', args, cwd)).toBe(args)
  })
})

describe('agentParameters', () => {
  const inputSchema = { type: 'object' as const, properties: { project: { type: 'string' }, seedFile: { type: 'string' } } }

  it('offers an agent no seed file to name', () => {
    expect(agentParameters({ name: 'planner_setup_page', inputSchema })).toEqual({ type: 'object', properties: { project: { type: 'string' } } })
  })

  it('leaves every other tool\'s parameters alone', () => {
    expect(agentParameters({ name: 'planner_save_plan', inputSchema })).toBe(inputSchema)
    const bare = { type: 'object' as const }
    expect(agentParameters({ name: 'generator_setup_page', inputSchema: bare })).toBe(bare)
  })
})
