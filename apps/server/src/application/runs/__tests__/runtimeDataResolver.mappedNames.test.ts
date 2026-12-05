/**
 * `withMappedNames`: a test reads `data.<field>`, and its link says which
 * column the field reads. Names are added beside the column names, never
 * in place of one, so nothing a test read before goes missing.
 */
import { describe, expect, it } from 'vitest'
import { withMappedNames } from '../runtimeDataResolver.js'

describe('withMappedNames', () => {
  it('adds each mapped field name beside its column, for a column named like a form field id', () => {
    const out = withMappedNames(
      { 'contact_person--first_name': 'Casey', applicant_type: 'Nonprofit' },
      { firstName: 'contact_person--first_name', applicantType: 'applicant_type' },
    )
    expect(out).toEqual({
      'contact_person--first_name': 'Casey',
      applicant_type: 'Nonprofit',
      firstName: 'Casey',
      applicantType: 'Nonprofit',
    })
  })

  it('lets the link decide when a field shares a name with another column', () => {
    // The tester pointed field `email` at `contact_email` on the link page.
    const out = withMappedNames({ email: 'own@example.com', contact_email: 'mapped@example.com' }, { email: 'contact_email' })
    expect(out.email).toBe('mapped@example.com')
    expect(out.contact_email).toBe('mapped@example.com')
  })

  it('reads every mapped value from the columns, so the order of the mapping changes nothing', () => {
    expect(withMappedNames({ a: 'A', b: 'B' }, { a: 'b', b: 'a' })).toEqual({ a: 'B', b: 'A' })
    expect(withMappedNames({ a: 'A', b: 'B' }, { b: 'a', a: 'b' })).toEqual({ a: 'B', b: 'A' })
  })

  it('leaves a field mapped to a column with no value absent, and keeps a column\'s own value then', () => {
    expect(withMappedNames({ a: '1' }, { field: 'missing_column' })).toEqual({ a: '1' })
    expect(withMappedNames({ email: 'own' }, { email: 'gone' })).toEqual({ email: 'own' })
  })

  it('works for file values too, keeping the same object', () => {
    const file = { path: '/run/files/budget.pdf', name: 'budget.pdf' }
    const out = withMappedNames({ budget_file: file }, { budget: 'budget_file' })
    expect(out.budget).toBe(file)
  })

  it('treats `__proto__` as a plain name and does not change the input', () => {
    const input = { col: 'v' }
    const out = withMappedNames(input, Object.fromEntries([['__proto__', 'col']]))
    expect(Object.getPrototypeOf(out)).toBeNull()
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true)
    expect(out['__proto__' as 'col']).toBe('v')
    expect(input).toEqual({ col: 'v' })
  })

  it('returns a copy unchanged when the link maps nothing', () => {
    expect(withMappedNames({ a: '1' }, undefined)).toEqual({ a: '1' })
  })
})
