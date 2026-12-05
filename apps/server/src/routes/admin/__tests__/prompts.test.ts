/**
 * /api/admin/prompts route integration. Mocks promptRepo + audit
 * + auth at module boundaries; exercises the request/response
 * shapes + validation + audit firing for each write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  list: vi.fn<(...a: unknown[]) => unknown>(),
  findById: vi.fn<(...a: unknown[]) => unknown>(),
  listVersions: vi.fn<(...a: unknown[]) => unknown>().mockResolvedValue([]),
  findVersionById: vi.fn<(...a: unknown[]) => unknown>(),
  findVersionsByIds: vi.fn<(...a: unknown[]) => unknown>().mockResolvedValue([]),
  create: vi.fn<(...a: unknown[]) => unknown>(),
  createVersion: vi.fn<(...a: unknown[]) => unknown>(),
  publishVersion: vi.fn<(...a: unknown[]) => unknown>(),
  updateTags: vi.fn<(...a: unknown[]) => unknown>(),
  addComment: vi.fn<(...a: unknown[]) => unknown>(),
  removeComment: vi.fn<(...a: unknown[]) => unknown>(),
  audited: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  sharedBlockUsers: vi.fn<() => Promise<{ users: Map<string, string[]>; unread: string[] }>>(),
  differingDefault: vi.fn<(...a: unknown[]) => Promise<string | null>>(),
  checkSavedPrompt: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  startLoadingBrowserTools: vi.fn<() => void>(),
}))

// Stub the model module so `vi.resetModules()` doesn't recompile the
// Mongoose Prompt model on every test (OverwriteModelError). Route
// code only uses the literal `PROMPT_TYPES` array for validation;
// the type alias isn't needed at runtime.
vi.mock('@server/db/models/Prompt.js', () => ({
  PROMPT_TYPES: ['planner', 'generator', 'healer', 'analyzer', 'auditor', 'scanner', 'proposer'] as const,
}))

vi.mock('@server/domain/prompts/promptRepository.js', () => ({
  list: (...a: unknown[]) => hoisted.list(...a),
  findById: (...a: unknown[]) => hoisted.findById(...a),
  listVersions: (...a: unknown[]) => hoisted.listVersions(...a),
  findVersionById: (...a: unknown[]) => hoisted.findVersionById(...a),
  findVersionsByIds: (...a: unknown[]) => hoisted.findVersionsByIds(...a),
  create: (...a: unknown[]) => hoisted.create(...a),
  createVersion: (...a: unknown[]) => hoisted.createVersion(...a),
  publishVersion: (...a: unknown[]) => hoisted.publishVersion(...a),
  updateTags: (...a: unknown[]) => hoisted.updateTags(...a),
  addComment: (...a: unknown[]) => hoisted.addComment(...a),
  removeComment: (...a: unknown[]) => hoisted.removeComment(...a),
  differingDefault: (...a: unknown[]) => hoisted.differingDefault(...a),
}))

// The save checks build the agents' prompts and need the browser tool
// list; both have their own tests. Here only the route's use of them is.
vi.mock('@server/application/agents/prompts/instructionChecks.js', () => ({
  checkSavedPrompt: (...a: unknown[]) => hoisted.checkSavedPrompt(...a),
}))
vi.mock('@server/infrastructure/playwright/browserToolList.js', () => ({
  startLoadingBrowserTools: () => hoisted.startLoadingBrowserTools(),
}))

// Which agents use each shared block is built from the agents' real
// prompt builders, which read the prompt store; the map's own test covers
// that. Here only the route's use of the map is under test.
vi.mock('@server/application/agents/prompts/sharedRuleKeys.js', () => ({
  sharedBlockUsers: () => hoisted.sharedBlockUsers(),
}))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  // `auditedAction(opts, fn, captureAfter)` — for these tests we
  // just invoke fn() and record that the wrapper was called with
  // the expected shape.
  auditedAction: (opts: unknown, fn: () => Promise<unknown>, _captureAfter?: unknown) => {
    return hoisted.audited(opts).then(() => fn())
  },
  AUDIT_ACTIONS: {
    prompt: {
      created: 'prompt.created',
      version_created: 'prompt.version_created',
      published: 'prompt.published',
      tags_updated: 'prompt.tags_updated',
      comment_added: 'prompt.comment_added',
      comment_removed: 'prompt.comment_removed',
    },
  },
  AUDIT_TARGET_TYPES: { prompt: 'prompt' },
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'admin-1', email: 'admin@example.com', name: 'Admin',
    }
    next()
  }
  return { requireSession: passthrough, requireSuperadmin: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/admin/prompts.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/prompts', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/admin/prompts`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

const SAMPLE_PROMPT = {
  _id: 'p-1', name: 'planner.system', type: 'planner',
  description: 'planner system prompt', activeVersionId: 'v-1', nextVersion: 2,
  tags: ['stable'], comments: [],
  createdAt: new Date(), updatedAt: new Date(),
}
const SAMPLE_VERSION = {
  _id: 'v-1', promptId: 'p-1', version: 1,
  body: 'hello world', authorUserId: 'u1', commitMessage: 'seed',
  activatedAt: new Date(), expiredAt: null,
  createdAt: new Date(), updatedAt: new Date(),
}

beforeEach(async () => {
  for (const fn of Object.values(hoisted)) fn.mockReset()
  hoisted.audited.mockResolvedValue(undefined)
  hoisted.listVersions.mockResolvedValue([])
  hoisted.findVersionsByIds.mockResolvedValue([])
  hoisted.sharedBlockUsers.mockResolvedValue({ users: new Map([['shared.playwrightCodeRules', ['generator', 'healer']]]), unread: [] })
  hoisted.differingDefault.mockResolvedValue(null)
  hoisted.checkSavedPrompt.mockResolvedValue({ status: 'checked', warnings: [] })
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /', () => {
  it('returns a lightweight list with activeVersion + commentCount (NOT full comments)', async () => {
    hoisted.list.mockResolvedValueOnce([SAMPLE_PROMPT])
    // SAMPLE_PROMPT has activeVersionId='v-1'; route batches the
    // lookup and enriches each row with the active version number.
    hoisted.findVersionsByIds.mockResolvedValueOnce([SAMPLE_VERSION])
    const res = await fetch(`${url}/`)
    expect(res.status).toBe(200)
    const body = await res.json() as { prompts: Array<Record<string, unknown>> }
    expect(body.prompts).toHaveLength(1)
    const row = body.prompts[0]
    // New fields the UI consumes:
    expect(row.activeVersion).toBe(1)
    expect(row.commentCount).toBe(0)
    // Old field that bloated the payload is stripped:
    expect(row).not.toHaveProperty('comments')
    expect(hoisted.list).toHaveBeenCalledWith({ type: undefined })
    expect(hoisted.findVersionsByIds).toHaveBeenCalledWith(['v-1'])
  })

  it('returns activeVersion=null for prompts with no active version yet', async () => {
    const promptWithoutActive = { ...SAMPLE_PROMPT, activeVersionId: undefined }
    hoisted.list.mockResolvedValueOnce([promptWithoutActive])
    const res = await fetch(`${url}/`)
    expect(res.status).toBe(200)
    const body = await res.json() as { prompts: Array<Record<string, unknown>> }
    expect(body.prompts[0].activeVersion).toBeNull()
    // No active id → no batch lookup needed
    expect(hoisted.findVersionsByIds).toHaveBeenCalledWith([])
  })

  it('passes through the type filter when valid', async () => {
    hoisted.list.mockResolvedValueOnce([])
    await fetch(`${url}/?type=generator`)
    expect(hoisted.list).toHaveBeenCalledWith({ type: 'generator' })
  })

  it('says which agents use each shared block, and nothing for an agent\'s own prompt', async () => {
    hoisted.list.mockResolvedValueOnce([
      { ...SAMPLE_PROMPT, _id: 'p-2', name: 'shared.playwrightCodeRules', type: 'shared' },
      { ...SAMPLE_PROMPT, _id: 'p-3', name: 'shared.madeByHand', type: 'shared' },
      SAMPLE_PROMPT,
    ])
    const res = await fetch(`${url}/`)
    const body = await res.json() as { prompts: Array<{ name: string; usedBy: unknown }> }
    expect(body.prompts.map(p => [p.name, p.usedBy])).toEqual([
      ['shared.playwrightCodeRules', ['generator', 'healer']],
      ['shared.madeByHand', []],
      ['planner.system', null],
    ])
  })

  it('still lists the prompts when an agent\'s prompt can\'t be built, and names that agent', async () => {
    hoisted.sharedBlockUsers.mockResolvedValueOnce({ users: new Map([['shared.playwrightCodeRules', ['generator']]]), unread: ['healer'] })
    hoisted.list.mockResolvedValueOnce([
      { ...SAMPLE_PROMPT, _id: 'p-2', name: 'shared.playwrightCodeRules', type: 'shared' },
      SAMPLE_PROMPT,
    ])
    const res = await fetch(`${url}/`)
    expect(res.status).toBe(200)
    const body = await res.json() as { prompts: Array<{ usedBy: unknown; usedByUnread: unknown }> }
    expect(body.prompts.map(p => [p.usedBy, p.usedByUnread])).toEqual([[['generator'], ['healer']], [null, null]])
  })

  it('builds no agent prompts when no shared block is listed', async () => {
    hoisted.list.mockResolvedValueOnce([SAMPLE_PROMPT])
    await fetch(`${url}/`)
    expect(hoisted.sharedBlockUsers).not.toHaveBeenCalled()
  })

  it('400s on unknown type', async () => {
    const res = await fetch(`${url}/?type=nope`)
    expect(res.status).toBe(400)
    expect(hoisted.list).not.toHaveBeenCalled()
  })
})

describe('GET /:id', () => {
  it('returns prompt + versions when found', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.listVersions.mockResolvedValueOnce([SAMPLE_VERSION])
    const res = await fetch(`${url}/p-1`)
    expect(res.status).toBe(200)
    const body = await res.json() as { prompt: { _id: string }; versions: unknown[] }
    expect(body.prompt._id).toBe('p-1')
    expect(body.versions).toHaveLength(1)
  })

  it('puts the agents that use a shared block beside the prompt, not inside it', async () => {
    hoisted.findById.mockResolvedValueOnce({ ...SAMPLE_PROMPT, name: 'shared.playwrightCodeRules', type: 'shared' })
    const res = await fetch(`${url}/p-1`)
    const body = await res.json() as { prompt: Record<string, unknown>; usedBy: unknown }
    expect(body.usedBy).toEqual(['generator', 'healer'])
    expect(body.prompt).not.toHaveProperty('usedBy')
  })

  it('gives usedBy null for an agent\'s own prompt, without building any', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    const res = await fetch(`${url}/p-1`)
    const body = await res.json() as { usedBy: unknown }
    expect(body.usedBy).toBeNull()
    expect(hoisted.sharedBlockUsers).not.toHaveBeenCalled()
  })

  it('includes the current default when an edited prompt differs from it', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.differingDefault.mockResolvedValueOnce('The default text.')
    const res = await fetch(`${url}/p-1`)
    const body = await res.json() as { currentDefault: unknown }
    expect(body.currentDefault).toBe('The default text.')
    expect(hoisted.differingDefault).toHaveBeenCalledWith(SAMPLE_PROMPT)
  })

  it('gives currentDefault null when there is nothing to offer', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    const res = await fetch(`${url}/p-1`)
    expect((await res.json() as { currentDefault: unknown }).currentDefault).toBeNull()
  })

  it('starts loading the browser tool list, which the save checks need', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    await fetch(`${url}/p-1`)
    expect(hoisted.startLoadingBrowserTools).toHaveBeenCalledTimes(1)
  })

  it('404 when prompt is missing', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing`)
    expect(res.status).toBe(404)
  })
})

describe('GET /:id/versions/:vid', () => {
  it('returns the version when it belongs to the prompt', async () => {
    hoisted.findVersionById.mockResolvedValueOnce(SAMPLE_VERSION)
    const res = await fetch(`${url}/p-1/versions/v-1`)
    expect(res.status).toBe(200)
  })

  it('404 when version belongs to a different prompt', async () => {
    hoisted.findVersionById.mockResolvedValueOnce({ ...SAMPLE_VERSION, promptId: 'other-prompt' })
    const res = await fetch(`${url}/p-1/versions/v-1`)
    expect(res.status).toBe(404)
  })
})

describe('POST / (create new prompt + seed v1 + activate)', () => {
  it('orchestrates create + createVersion + publishVersion and fires audit with the new prompt id as targetId', async () => {
    hoisted.create.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.createVersion.mockResolvedValueOnce(SAMPLE_VERSION)
    hoisted.publishVersion.mockResolvedValueOnce({ prompt: SAMPLE_PROMPT, version: SAMPLE_VERSION })

    const res = await fetch(`${url}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'planner.system', type: 'planner',
        initialBody: 'hello', commitMessage: 'initial seed',
        tags: ['stable'],
      }),
    })
    expect(res.status).toBe(201)
    expect(hoisted.create).toHaveBeenCalledTimes(1)
    expect(hoisted.createVersion).toHaveBeenCalledTimes(1)
    expect(hoisted.publishVersion).toHaveBeenCalledTimes(1)
    expect(hoisted.audited).toHaveBeenCalledTimes(1)
    const auditOpts = hoisted.audited.mock.calls[0][0] as { action: string; targetType: string; targetId: string }
    expect(auditOpts.action).toBe('prompt.created')
    expect(auditOpts.targetType).toBe('prompt')
    // Critical: the audit row carries the real Prompt._id so audit
    // queries filtered by prompt id surface the create event. The
    // earlier code wrote targetId='' because the prompt was created
    // INSIDE auditedAction and captureAfter can't mutate ctx.
    expect(auditOpts.targetId).toBe(SAMPLE_PROMPT._id)
  })

  it('400 when name is missing', async () => {
    const res = await fetch(`${url}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'planner', initialBody: 'x', commitMessage: 'x' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.create).not.toHaveBeenCalled()
  })

  it('400 when type is unknown', async () => {
    const res = await fetch(`${url}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x.y', type: 'nope', initialBody: 'x', commitMessage: 'x' }),
    })
    expect(res.status).toBe(400)
  })

  it('400 when commitMessage is missing', async () => {
    const res = await fetch(`${url}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x.y', type: 'planner', initialBody: 'x' }),
    })
    expect(res.status).toBe(400)
  })
})

describe('POST /:id/versions', () => {
  it('creates a version + fires audit', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.createVersion.mockResolvedValueOnce({ ...SAMPLE_VERSION, version: 2 })
    const res = await fetch(`${url}/p-1/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'v2 body', commitMessage: 'iteration' }),
    })
    expect(res.status).toBe(201)
    const auditOpts = hoisted.audited.mock.calls[0][0] as { action: string }
    expect(auditOpts.action).toBe('prompt.version_created')
  })

  it('returns the version as before, with what the checks found beside it', async () => {
    const check = { status: 'checked', warnings: [{ check: 'tool name', line: 3, phrase: 'browser_teleport', message: 'm' }] }
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.createVersion.mockResolvedValueOnce({ ...SAMPLE_VERSION, _id: 'v-2', version: 2 })
    hoisted.checkSavedPrompt.mockResolvedValueOnce(check)
    const res = await fetch(`${url}/p-1/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'v2 body', commitMessage: 'iteration' }),
    })
    const body = await res.json() as Record<string, unknown>
    expect(res.status).toBe(201)
    expect(body._id).toBe('v-2')
    expect(body.version).toBe(2)
    expect(body.check).toEqual(check)
    expect(hoisted.checkSavedPrompt).toHaveBeenCalledWith(SAMPLE_PROMPT, 'v2 body')
  })

  it('404 when prompt is missing', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'x', commitMessage: 'x' }),
    })
    expect(res.status).toBe(404)
  })

  it('400 when body is missing', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    const res = await fetch(`${url}/p-1/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'x' }),
    })
    expect(res.status).toBe(400)
  })
})

describe('POST /:id/activate', () => {
  it('flips active pointer + fires audit with before/after', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.findVersionById.mockResolvedValueOnce(SAMPLE_VERSION)
    hoisted.publishVersion.mockResolvedValueOnce({
      prompt: { ...SAMPLE_PROMPT, activeVersionId: 'v-2' },
      version: { ...SAMPLE_VERSION, _id: 'v-2', version: 2 },
    })
    const res = await fetch(`${url}/p-1/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId: 'v-2' }),
    })
    expect(res.status).toBe(200)
    const auditOpts = hoisted.audited.mock.calls[0][0] as { action: string; before: unknown }
    expect(auditOpts.action).toBe('prompt.published')
    expect(auditOpts.before).toEqual({ activeVersion: 1, activeVersionId: 'v-1' })
  })

  it('409 when publishVersion throws "concurrent publish detected" (retryable race)', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.findVersionById.mockResolvedValueOnce(SAMPLE_VERSION)
    hoisted.publishVersion.mockImplementationOnce(() => {
      throw new Error('concurrent publish detected for Prompt p-1')
    })
    const res = await fetch(`${url}/p-1/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId: 'v-2' }),
    })
    expect(res.status).toBe(409)
  })

  it('400 (NOT 409) when publishVersion throws "does not belong" (bad input, retry would loop forever)', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.findVersionById.mockResolvedValueOnce(SAMPLE_VERSION)
    hoisted.publishVersion.mockImplementationOnce(() => {
      throw new Error("PromptVersion 'v-x' does not belong to Prompt 'p-1'")
    })
    const res = await fetch(`${url}/p-1/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId: 'v-x' }),
    })
    expect(res.status).toBe(400)
  })

  it('404 when prompt is missing', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId: 'v-1' }),
    })
    expect(res.status).toBe(404)
  })
})

describe('PATCH /:id/tags', () => {
  it('updates tags + fires audit with before/after', async () => {
    hoisted.findById.mockResolvedValueOnce({ ...SAMPLE_PROMPT, tags: ['stable'] })
    hoisted.updateTags.mockResolvedValueOnce({ ...SAMPLE_PROMPT, tags: ['experimental'] })
    const res = await fetch(`${url}/p-1/tags`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: ['experimental'] }),
    })
    expect(res.status).toBe(200)
    const auditOpts = hoisted.audited.mock.calls[0][0] as { action: string; before: { tags: string[] } }
    expect(auditOpts.action).toBe('prompt.tags_updated')
    expect(auditOpts.before.tags).toEqual(['stable'])
  })

  it('400 when tags is not an array of strings', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    const res = await fetch(`${url}/p-1/tags`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: [1, 2, 3] }),
    })
    expect(res.status).toBe(400)
  })
})

describe('POST /:id/comments', () => {
  it('adds a comment + fires audit', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.addComment.mockResolvedValueOnce({
      id: 'c-1', authorUserId: 'admin-1', text: 'great prompt', createdAt: new Date(),
    })
    const res = await fetch(`${url}/p-1/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'great prompt' }),
    })
    expect(res.status).toBe(201)
    expect(hoisted.audited.mock.calls[0][0]).toMatchObject({ action: 'prompt.comment_added' })
  })

  it('400 on empty text', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    const res = await fetch(`${url}/p-1/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    })
    expect(res.status).toBe(400)
  })
})

describe('DELETE /:id/comments/:cid', () => {
  it('removes a comment + fires audit', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_PROMPT)
    hoisted.removeComment.mockResolvedValueOnce(undefined)
    const res = await fetch(`${url}/p-1/comments/c-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(hoisted.removeComment).toHaveBeenCalledWith('p-1', 'c-1')
    expect(hoisted.audited.mock.calls[0][0]).toMatchObject({ action: 'prompt.comment_removed' })
  })

  it('404 when prompt is missing', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing/comments/c-1`, { method: 'DELETE' })
    expect(res.status).toBe(404)
  })
})
