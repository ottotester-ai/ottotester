import { describe, expect, it } from 'vitest'
import { buildUserCommit } from '../userCommit.js'

const USER = { id: 'u1', email: 'alice@example.com', name: 'Alice Smith' }

describe('buildUserCommit', () => {
  it('returns kind=none when no commitMessage is supplied', () => {
    expect(buildUserCommit({}, USER)).toEqual({ kind: 'none' })
    expect(buildUserCommit({ commitDetails: 'details only' }, USER)).toEqual({ kind: 'none' })
  })

  it('rejects non-string commitMessage', () => {
    const r = buildUserCommit({ commitMessage: 42 }, USER)
    expect(r.kind).toBe('invalid')
  })

  it('rejects blank commitMessage after trim', () => {
    expect(buildUserCommit({ commitMessage: '   ' }, USER)).toEqual({
      kind: 'invalid',
      reason: 'commitMessage cannot be blank',
    })
  })

  it('refuses to mint identity when there is no authenticated user', () => {
    const r = buildUserCommit({ commitMessage: 'fix typo' }, undefined)
    expect(r.kind).toBe('invalid')
  })

  it('builds a UserAuthor + subject-only message', () => {
    const r = buildUserCommit({ commitMessage: '  fix typo  ' }, USER)
    expect(r).toEqual({
      kind: 'override',
      author: { kind: 'user', name: 'Alice Smith', email: 'alice@example.com', userId: 'u1' },
      message: 'fix typo',
    })
  })

  it('appends details as a body separated by a blank line', () => {
    const r = buildUserCommit(
      { commitMessage: 'fix login flow', commitDetails: 'updates the assertion that broke after redirect' },
      USER,
    )
    expect(r).toEqual({
      kind: 'override',
      author: { kind: 'user', name: 'Alice Smith', email: 'alice@example.com', userId: 'u1' },
      message: 'fix login flow\n\nupdates the assertion that broke after redirect',
    })
  })

  it('treats blank details as no body', () => {
    const r = buildUserCommit({ commitMessage: 'tighten selector', commitDetails: '   \n  ' }, USER)
    expect(r.kind).toBe('override')
    if (r.kind !== 'override') throw new Error('expected override')
    expect(r.message).toBe('tighten selector')
  })

  it('falls back to email when the user has no name', () => {
    const r = buildUserCommit({ commitMessage: 'fix' }, { id: 'u2', email: 'noname@example.com' })
    expect(r.kind).toBe('override')
    if (r.kind !== 'override') throw new Error('expected override')
    expect(r.author).toEqual({ kind: 'user', name: 'noname@example.com', email: 'noname@example.com', userId: 'u2' })
  })
})
