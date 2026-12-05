/**
 * discardFilesIfSetDeleted — an upload that lands after its data set was
 * deleted removes the set's stored files; one for a living set does not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  findById: vi.fn(async (_ws: string, _setId: string) => null as unknown),
}))

vi.mock('../testDataSetRepository.js', () => ({
  findById: (ws: string, setId: string) => hoisted.findById(ws, setId),
}))

import { discardFilesIfSetDeleted } from '../fileCell.js'
import type { SharedSetFileStore } from '@server/infrastructure/runArtifacts/index.js'

function fakeStore() {
  const deleteSet = vi.fn(async () => undefined)
  return { store: { deleteSet } as unknown as SharedSetFileStore, deleteSet }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('discardFilesIfSetDeleted', () => {
  it('removes every stored file of a set that no longer exists', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const { store, deleteSet } = fakeStore()

    await expect(discardFilesIfSetDeleted('ws-1', 'org-1', 'set-1', { store })).resolves.toBe(true)

    expect(hoisted.findById).toHaveBeenCalledWith('ws-1', 'set-1')
    expect(deleteSet).toHaveBeenCalledWith('org-1', 'set-1')
  })

  it('leaves a set that still exists alone, since other rows may share its files', async () => {
    hoisted.findById.mockResolvedValueOnce({ _id: 'set-1' })
    const { store, deleteSet } = fakeStore()

    await expect(discardFilesIfSetDeleted('ws-1', 'org-1', 'set-1', { store })).resolves.toBe(false)

    expect(deleteSet).not.toHaveBeenCalled()
  })
})
