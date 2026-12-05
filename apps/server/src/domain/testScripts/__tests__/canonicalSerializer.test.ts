/**
 * canonicalSerializer — TestScript-side of the per-app git canonical
 * mirror. Moved from `infrastructure/git/serializers.ts` to
 * `domain/testScripts/canonicalSerializer.ts`; tests followed.
 */
import { describe, it, expect } from 'vitest'
import {
  serializeTestScript,
  testScriptFilename,
} from '@server/domain/testScripts/canonicalSerializer.js'

describe('serializeTestScript', () => {
  it('appends a trailing newline if missing', () => {
    expect(serializeTestScript({ scriptCode: 'export {}' })).toBe('export {}\n')
    expect(serializeTestScript({ scriptCode: 'export {}\n' })).toBe('export {}\n')
  })
})

describe('testScriptFilename (legacy basename form)', () => {
  it('uses the slugified name', () => {
    expect(testScriptFilename('My Test')).toBe('my-test.spec.ts')
  })

  it('falls back to a generic name when the slug would be empty', () => {
    expect(testScriptFilename('')).toBe('test.spec.ts')
  })
})
