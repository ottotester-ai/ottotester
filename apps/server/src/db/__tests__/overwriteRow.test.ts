/**
 * The update that makes a stored row equal to another version of itself.
 */
import { describe, it, expect } from 'vitest'
import { overwriteUpdate } from '../overwriteRow.js'

describe('overwriteUpdate', () => {
  const current = { _id: 'a', __v: 2, workspaceId: 'ws', createdAt: 1, updatedAt: 2, name: 'old', stateId: 'x:y', file: 'f' }

  it('sets every field of the new version and unsets what it lacks', () => {
    expect(overwriteUpdate(current, { name: 'new', file: 'f', description: 'd' })).toEqual({
      $set: { name: 'new', file: 'f', description: 'd' },
      $unset: { stateId: '' },
    })
  })

  it('never writes the id, workspace, version key or timestamps', () => {
    const update = overwriteUpdate(current, { _id: 'b', __v: 9, workspaceId: 'other', createdAt: 5, updatedAt: 6, name: 'new' })
    expect(update.$set).toEqual({ name: 'new' })
    expect(update.$unset).toEqual({ stateId: '', file: '' })
  })

  it('leaves out an empty $unset, which Mongo refuses', () => {
    expect(overwriteUpdate({ name: 'a' }, { name: 'b' })).toEqual({ $set: { name: 'b' } })
  })

  it('keeps extra fields when asked', () => {
    expect(overwriteUpdate(current, { name: 'n' }, ['file', 'stateId'])).toEqual({ $set: { name: 'n' } })
  })

  it('treats an undefined value as absent', () => {
    expect(overwriteUpdate({ name: 'a', file: 'f' }, { name: 'a', file: undefined })).toEqual({ $set: { name: 'a' }, $unset: { file: '' } })
  })
})
