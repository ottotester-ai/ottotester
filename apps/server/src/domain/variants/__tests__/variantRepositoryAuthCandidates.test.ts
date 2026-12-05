/**
 * Discovered sign-in address primitives on the variant repository:
 * `recordDiscoveredAuthUrl` (the write-back memo) and
 * `removeDiscoveredAuthUrl` (the operator "clear" action). Mirrors the
 * archive test's mock shape — asserts the exact Mongo filter/update each
 * issues, without a live DB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const findOneAndUpdate = vi.fn<(...a: unknown[]) => unknown>()
const updateOne = vi.fn<(...a: unknown[]) => unknown>()

vi.mock('@server/db/models/Variant.js', () => ({
  Variant: {
    findOneAndUpdate: (f: unknown, u: unknown, o: unknown) => findOneAndUpdate(f, u, o),
    updateOne: (f: unknown, u: unknown) => updateOne(f, u),
  },
}))

const { recordDiscoveredAuthUrl, removeDiscoveredAuthUrl } = await import(
  '@server/domain/variants/variantRepository.js'
)

beforeEach(() => {
  findOneAndUpdate.mockReset()
  updateOne.mockReset()
})

describe('variantRepo.recordDiscoveredAuthUrl (write-back memo)', () => {
  it('normalizes to origin+path (strips state/nonce + fragment) and dedups via $ne + scan-exists guard', async () => {
    updateOne.mockResolvedValueOnce({})
    await recordDiscoveredAuthUrl('v1', 'https://secure.login.gov/openid_connect/authorize?state=abc&nonce=xyz#frag')
    const [filter, update] = updateOne.mock.calls[0] as [Record<string, any>, Record<string, any>]
    expect(filter._id).toBe('v1')
    expect(filter.scan).toEqual({ $exists: true })
    expect(filter['scan.authCandidates.url']).toEqual({
      $ne: 'https://secure.login.gov/openid_connect/authorize',
    })
    expect(update.$push['scan.authCandidates']).toEqual({
      url: 'https://secure.login.gov/openid_connect/authorize',
      source: 'planner',
    })
    expect(update.$set.updatedAt).toBeInstanceOf(Date)
  })

  it('no-ops on an empty or malformed URL', async () => {
    await recordDiscoveredAuthUrl('v1', '   ')
    await recordDiscoveredAuthUrl('v1', 'not a url')
    expect(updateOne).not.toHaveBeenCalled()
  })
})

describe('variantRepo.removeDiscoveredAuthUrl (operator clear)', () => {
  it('$pulls the exact stored url, workspace-scoped, returning the updated doc', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 'v1' })
    const result = await removeDiscoveredAuthUrl('v1', 'ws-1', 'https://secure.login.gov/openid_connect/authorize')
    const [filter, update, opts] = findOneAndUpdate.mock.calls[0] as [
      Record<string, any>, Record<string, any>, Record<string, any>,
    ]
    expect(filter).toMatchObject({ _id: 'v1', workspaceId: 'ws-1' })
    expect(update.$pull['scan.authCandidates']).toEqual({
      url: 'https://secure.login.gov/openid_connect/authorize',
    })
    expect(update.$set.updatedAt).toBeInstanceOf(Date)
    expect(opts).toMatchObject({ returnDocument: 'after' })
    expect(result).toEqual({ _id: 'v1' })
  })

  it('no-ops on an empty url without hitting the DB', async () => {
    await removeDiscoveredAuthUrl('v1', 'ws-1', '   ')
    expect(findOneAndUpdate).not.toHaveBeenCalled()
  })
})
