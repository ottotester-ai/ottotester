/**
 * triggerRuleRepository — unit tests for the discriminator-aware CRUD,
 * the environment-equality filter, and the `findMatches` rule-evaluation
 * function.
 *
 * Mock shape: the base `TriggerRule` model and the `GitHubTriggerRule`
 * discriminator model are mocked at the module level via vi.mock with
 * vi.importActual passthrough for the non-Mongoose exports. This lets us
 * test the repository logic in isolation without a Mongo connection.
 *
 * Real Mongoose (with no DB connection) is used in the schema test
 * (`db/models/__tests__/TriggerRule.test.ts`) and the cascade tests
 * (`cascade.test.ts`) — schema-level constraint bugs only surface
 * against the real driver.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mock Mongoose models ───────────────────────────────────────

const findByIdMock = vi.fn()
const findOneMock = vi.fn()
const findMock = vi.fn()
const findOneAndUpdateMock = vi.fn()
const findOneAndDeleteMock = vi.fn()
const deleteManyMock = vi.fn()
const githubCreateMock = vi.fn()

vi.mock('@server/db/models/TriggerRule.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/TriggerRule.js')>()
  return {
    ...actual,
    TriggerRule: {
      findById: (...a: unknown[]) => findByIdMock(...a),
      findOne: (...a: unknown[]) => findOneMock(...a),
      find: (...a: unknown[]) => findMock(...a),
      findOneAndUpdate: (...a: unknown[]) => findOneAndUpdateMock(...a),
      findOneAndDelete: (...a: unknown[]) => findOneAndDeleteMock(...a),
      deleteMany: (...a: unknown[]) => deleteManyMock(...a),
    },
    GitHubTriggerRule: {
      create: (...a: unknown[]) => githubCreateMock(...a),
    },
  }
})

// Import AFTER mock registration
const {
  findById,
  findGitHubById,
  listForWorkspace,
  listForRepo,
  listForTemplate,
  findMatches,
  create,
  update,
  deleteById,
  cascadeTemplateDelete,
  cascadeIntegrationDelete,
  matchesEnvironmentFilter,
} = await import('@server/domain/triggerRules/triggerRuleRepository.js')

// ── Helper — build a minimal GitHub rule lean object ──────────

function makeGitHubRule(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'rule-1',
    provider: 'github',
    workspaceId: 'ws-1',
    integrationId: 'int-1',
    repoIdentifier: 'acme/checkout',
    templateId: 'tpl-1',
    eventType: 'deployment_status',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

// ── Shared lean() builder ──────────────────────────────────────

function leanResult(data: unknown) {
  return { lean: () => Promise.resolve(data) }
}

// ── matchesEnvironmentFilter ───────────────────────────────────

describe('matchesEnvironmentFilter', () => {
  it('returns true when rule filter is absent (universal match)', () => {
    expect(matchesEnvironmentFilter('Preview', undefined)).toBe(true)
    expect(matchesEnvironmentFilter('Production', undefined)).toBe(true)
    expect(matchesEnvironmentFilter(undefined, undefined)).toBe(true)
  })

  it('returns true when rule filter is empty string (universal match)', () => {
    expect(matchesEnvironmentFilter('Preview', '')).toBe(true)
  })

  it('exact case-sensitive equality match', () => {
    expect(matchesEnvironmentFilter('Preview', 'Preview')).toBe(true)
    expect(matchesEnvironmentFilter('Production', 'Production')).toBe(true)
  })

  it('case-sensitive: "preview" does NOT match "Preview"', () => {
    expect(matchesEnvironmentFilter('preview', 'Preview')).toBe(false)
  })

  it('returns false when environments differ', () => {
    expect(matchesEnvironmentFilter('Preview', 'Production')).toBe(false)
    expect(matchesEnvironmentFilter('Production', 'Preview')).toBe(false)
  })

  it('returns false when event has no environment but rule requires one', () => {
    expect(matchesEnvironmentFilter(undefined, 'Preview')).toBe(false)
  })
})

// ── findById ───────────────────────────────────────────────────

describe('findById', () => {
  beforeEach(() => { findByIdMock.mockReset() })

  it('returns the lean document when found', async () => {
    const rule = makeGitHubRule()
    findByIdMock.mockReturnValue(leanResult(rule))
    const result = await findById('rule-1')
    expect(result).toEqual(rule)
    expect(findByIdMock).toHaveBeenCalledWith('rule-1')
  })

  it('returns null when not found', async () => {
    findByIdMock.mockReturnValue(leanResult(null))
    const result = await findById('no-such')
    expect(result).toBeNull()
  })
})

// ── findGitHubById ─────────────────────────────────────────────

describe('findGitHubById', () => {
  beforeEach(() => { findByIdMock.mockReset() })

  it('returns the rule when provider is github', async () => {
    const rule = makeGitHubRule()
    findByIdMock.mockReturnValue(leanResult(rule))
    const result = await findGitHubById('rule-1')
    expect(result?.provider).toBe('github')
  })

  it('returns null when row exists but provider is not github', async () => {
    const rule = makeGitHubRule({ provider: 'gitlab' })
    findByIdMock.mockReturnValue(leanResult(rule))
    const result = await findGitHubById('rule-gitlab')
    expect(result).toBeNull()
  })

  it('returns null when row not found', async () => {
    findByIdMock.mockReturnValue(leanResult(null))
    const result = await findGitHubById('missing')
    expect(result).toBeNull()
  })
})

// ── listForWorkspace ───────────────────────────────────────────

describe('listForWorkspace', () => {
  beforeEach(() => { findMock.mockReset() })

  it('queries by workspaceId only when no opts given', async () => {
    findMock.mockReturnValue({ sort: () => ({ lean: () => Promise.resolve([]) }) })
    await listForWorkspace('ws-1')
    expect(findMock).toHaveBeenCalledWith({ workspaceId: 'ws-1' })
  })

  it('applies optional filters', async () => {
    findMock.mockReturnValue({ sort: () => ({ lean: () => Promise.resolve([]) }) })
    await listForWorkspace('ws-1', { provider: 'github', repoIdentifier: 'acme/repo' })
    expect(findMock).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      provider: 'github',
      repoIdentifier: 'acme/repo',
    })
  })
})

// ── listForRepo ────────────────────────────────────────────────

describe('listForRepo', () => {
  beforeEach(() => { findMock.mockReset() })

  it('queries by workspaceId + provider + repoIdentifier', async () => {
    findMock.mockReturnValue({ sort: () => ({ lean: () => Promise.resolve([]) }) })
    await listForRepo('ws-1', 'github', 'acme/checkout')
    expect(findMock).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      provider: 'github',
      repoIdentifier: 'acme/checkout',
    })
  })
})

// ── listForTemplate ────────────────────────────────────────────

describe('listForTemplate', () => {
  beforeEach(() => { findMock.mockReset() })

  it('queries by templateId across all providers', async () => {
    findMock.mockReturnValue({ sort: () => ({ lean: () => Promise.resolve([]) }) })
    await listForTemplate('tpl-replay')
    expect(findMock).toHaveBeenCalledWith({ templateId: 'tpl-replay' })
  })
})

// ── findMatches ────────────────────────────────────────────────

describe('findMatches', () => {
  beforeEach(() => { findMock.mockReset() })

  it('returns empty when no candidates', async () => {
    findMock.mockReturnValue({ lean: () => Promise.resolve([]) })
    const result = await findMatches('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(result).toHaveLength(0)
  })

  it('returns candidate when rule environment matches event environment exactly', async () => {
    const rule = makeGitHubRule({ environment: 'Preview' })
    findMock.mockReturnValue({ lean: () => Promise.resolve([rule]) })
    const result = await findMatches('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(result).toHaveLength(1)
  })

  it('returns candidate when rule has no environment filter (universal match)', async () => {
    const rule = makeGitHubRule({ environment: undefined })
    findMock.mockReturnValue({ lean: () => Promise.resolve([rule]) })
    const result = await findMatches('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Production',
    })
    expect(result).toHaveLength(1)
  })

  it('filters out candidate when environments differ', async () => {
    const rule = makeGitHubRule({ environment: 'Production' })
    findMock.mockReturnValue({ lean: () => Promise.resolve([rule]) })
    const result = await findMatches('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(result).toHaveLength(0)
  })

  it('passes provider + repoIdentifier + eventType to the DB query', async () => {
    findMock.mockReturnValue({ lean: () => Promise.resolve([]) })
    await findMatches('ws-2', {
      provider: 'github',
      repoIdentifier: 'other/repo',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(findMock).toHaveBeenCalledWith({
      workspaceId: 'ws-2',
      provider: 'github',
      repoIdentifier: 'other/repo',
      eventType: 'deployment_status',
    })
  })

  it('returns multiple matches when multiple rules match', async () => {
    const rules = [
      makeGitHubRule({ _id: 'rule-a', environment: undefined }),
      makeGitHubRule({ _id: 'rule-b', environment: 'Preview' }),
    ]
    findMock.mockReturnValue({ lean: () => Promise.resolve(rules) })
    const result = await findMatches('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(result).toHaveLength(2)
  })

  it('mixed: returns only rules whose environment matches', async () => {
    const rules = [
      makeGitHubRule({ _id: 'rule-prev', environment: 'Preview' }),
      makeGitHubRule({ _id: 'rule-prod', environment: 'Production' }),
      makeGitHubRule({ _id: 'rule-any', environment: undefined }),
    ]
    findMock.mockReturnValue({ lean: () => Promise.resolve(rules) })
    const result = await findMatches('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    expect(result).toHaveLength(2)
    expect(result.map((r) => r._id).sort()).toEqual(['rule-any', 'rule-prev'])
  })
})

// ── create ─────────────────────────────────────────────────────

describe('create', () => {
  beforeEach(() => { githubCreateMock.mockReset() })

  it('routes to GitHubTriggerRule.create for provider=github', async () => {
    const created = makeGitHubRule()
    githubCreateMock.mockResolvedValue(created)
    const result = await create({
      provider: 'github',
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'deployment_status',
    })
    expect(githubCreateMock).toHaveBeenCalledOnce()
    expect(result.provider).toBe('github')
  })

  it('threads optional environment through to GitHubTriggerRule.create', async () => {
    githubCreateMock.mockResolvedValue(makeGitHubRule({ environment: 'Preview' }))
    await create({
      provider: 'github',
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      repoIdentifier: 'acme/checkout',
      templateId: 'tpl-1',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
    const [input] = githubCreateMock.mock.calls[0] as [Record<string, unknown>]
    expect(input.environment).toBe('Preview')
  })

  it('throws for unsupported provider', async () => {
    await expect(
      create({ provider: 'gitlab' as 'github', workspaceId: 'ws', integrationId: 'int',
        repoIdentifier: 'g/r', templateId: 't', eventType: 'deployment_status' }),
    ).rejects.toThrow('unsupported provider')
  })
})

// ── update ─────────────────────────────────────────────────────

describe('update', () => {
  beforeEach(() => { findOneAndUpdateMock.mockReset() })

  it('calls findOneAndUpdate with correct filter and stamps updatedAt', async () => {
    const updated = makeGitHubRule({ environment: 'Production' })
    findOneAndUpdateMock.mockReturnValue({ lean: () => Promise.resolve(updated) } as unknown as ReturnType<typeof findOneAndUpdateMock>)
    const result = await update('rule-1', 'ws-1', { environment: 'Production' })
    expect(findOneAndUpdateMock).toHaveBeenCalledWith(
      { _id: 'rule-1', workspaceId: 'ws-1' },
      expect.objectContaining({ environment: 'Production', updatedAt: expect.any(Date) }),
      expect.objectContaining({ returnDocument: 'after' }),
    )
    expect(result?.environment).toBe('Production')
  })

  it('strips provider from patch (discriminator is immutable)', async () => {
    findOneAndUpdateMock.mockReturnValue({ lean: () => Promise.resolve(makeGitHubRule()) } as unknown as ReturnType<typeof findOneAndUpdateMock>)
    await update('rule-1', 'ws-1', { provider: 'gitlab', environment: 'Preview' })
    const [, patch] = findOneAndUpdateMock.mock.calls[0] as [unknown, Record<string, unknown>]
    expect(patch).not.toHaveProperty('provider')
  })
})

// ── deleteById ─────────────────────────────────────────────────

describe('deleteById', () => {
  beforeEach(() => { findOneAndDeleteMock.mockReset() })

  it('calls findOneAndDelete scoped to workspace', async () => {
    findOneAndDeleteMock.mockReturnValue({ lean: () => Promise.resolve(makeGitHubRule()) } as unknown as ReturnType<typeof findOneAndDeleteMock>)
    await deleteById('rule-1', 'ws-1')
    expect(findOneAndDeleteMock).toHaveBeenCalledWith({ _id: 'rule-1', workspaceId: 'ws-1' })
  })

  it('returns null when not found', async () => {
    findOneAndDeleteMock.mockReturnValue({ lean: () => Promise.resolve(null) } as unknown as ReturnType<typeof findOneAndDeleteMock>)
    const result = await deleteById('no-such', 'ws-1')
    expect(result).toBeNull()
  })
})

// ── cascade hooks ──────────────────────────────────────────────

describe('cascadeTemplateDelete', () => {
  beforeEach(() => { deleteManyMock.mockReset() })

  it('calls deleteMany with templateId filter', async () => {
    deleteManyMock.mockResolvedValue({ deletedCount: 3 })
    const count = await cascadeTemplateDelete('tpl-abc')
    expect(deleteManyMock).toHaveBeenCalledWith({ templateId: 'tpl-abc' })
    expect(count).toBe(3)
  })

  it('returns 0 when no rules point at the template', async () => {
    deleteManyMock.mockResolvedValue({ deletedCount: 0 })
    const count = await cascadeTemplateDelete('tpl-none')
    expect(count).toBe(0)
  })
})

describe('cascadeIntegrationDelete', () => {
  beforeEach(() => { deleteManyMock.mockReset() })

  it('calls deleteMany with integrationId filter', async () => {
    deleteManyMock.mockResolvedValue({ deletedCount: 2 })
    const count = await cascadeIntegrationDelete('int-xyz')
    expect(deleteManyMock).toHaveBeenCalledWith({ integrationId: 'int-xyz' })
    expect(count).toBe(2)
  })

  it('returns 0 when no rules bound to the integration', async () => {
    deleteManyMock.mockResolvedValue({ deletedCount: 0 })
    const count = await cascadeIntegrationDelete('int-empty')
    expect(count).toBe(0)
  })
})
