/**
 * A saved login's roles: how every stored shape is read, and how a login is
 * written so a previous version still finds a role.
 *
 * Logins saved before role lists existed have one `role`; nothing rewrites
 * them, so the reader is what keeps them working. The writer keeps the
 * single field filled with the first role, which is what a rolled-back
 * install reads.
 */
import { describe, it, expect } from 'vitest'
import { normalizeCredential, toStoredCredential } from '../TestData.js'

const steps = [{ name: 'default', method: 'basic', username: 'u', password: 'p' }]

describe('normalizeCredential — roles', () => {
  it('reads a stored list', () => {
    expect(normalizeCredential({ id: 'a', roles: ['Admin', 'Member'], steps }).roles).toEqual(['Admin', 'Member'])
  })

  it('reads an old single role as a list of one', () => {
    expect(normalizeCredential({ id: 'a', role: 'Applicant', steps }).roles).toEqual(['Applicant'])
  })

  it('keeps an old single role holding a comma whole, as tests match it', () => {
    expect(normalizeCredential({ id: 'a', role: 'Admin, EU', steps }).roles).toEqual(['Admin, EU'])
  })

  it('reads a login with no role as an empty list', () => {
    expect(normalizeCredential({ id: 'a', steps }).roles).toEqual([])
    expect(normalizeCredential({ id: 'a', role: '', steps }).roles).toEqual([])
  })

  it('prefers the list when both are stored, as after a save', () => {
    expect(normalizeCredential({ id: 'a', roles: ['Admin', 'Member'], role: 'Admin', steps }).roles).toEqual(['Admin', 'Member'])
  })

  it('trims names and drops empty ones and repeats that differ only in case or spaces', () => {
    expect(normalizeCredential({ id: 'a', roles: [' Admin ', '', 'admin', 'Member'], steps }).roles).toEqual(['Admin', 'Member'])
  })

  it('never returns the single role field', () => {
    expect(normalizeCredential({ id: 'a', role: 'Applicant', steps })).not.toHaveProperty('role')
  })
})

describe('toStoredCredential', () => {
  it('writes the first role as the single role a previous version reads', () => {
    const stored = toStoredCredential(normalizeCredential({ id: 'a', roles: ['Admin', 'Member'], steps }))
    expect(stored).toMatchObject({ roles: ['Admin', 'Member'], role: 'Admin' })
  })

  it('writes no single role for a login with none', () => {
    expect(toStoredCredential(normalizeCredential({ id: 'a', steps }))).not.toHaveProperty('role')
  })
})
