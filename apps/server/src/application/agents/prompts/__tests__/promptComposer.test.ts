/**
 * Direct unit tests for the prompt composer's `interpolate` helper.
 * Covers the load-bearing strict-missing + malformed-marker contracts
 * — the runtime-integration test in plannerSystemPromptRuntime.test.ts
 * only exercises the happy path through the planner builder.
 */
import { describe, it, expect } from 'vitest'
import { interpolate } from '@server/application/agents/prompts/promptComposer.js'

describe('interpolate — happy path', () => {
  it('substitutes a single token', () => {
    expect(interpolate('hello {{name}}', { name: 'world' })).toBe('hello world')
  })

  it('substitutes multiple occurrences of the same token', () => {
    expect(interpolate('{{a}} and {{a}} again', { a: 'x' })).toBe('x and x again')
  })

  it('substitutes multiple distinct tokens', () => {
    expect(interpolate('{{greeting}}, {{name}}', { greeting: 'hi', name: 'bob' }))
      .toBe('hi, bob')
  })

  it('leaves bodies without tokens unchanged', () => {
    expect(interpolate('no markers here', {})).toBe('no markers here')
  })

  it('tolerates unused tokens in the dict', () => {
    // The agent over-supplies the dict; tokens not referenced in the
    // body are silently ignored. Documented contract from the module
    // header.
    expect(interpolate('{{a}}', { a: 'x', unused: 'y' })).toBe('x')
  })

  it('supports underscores and digits in token names', () => {
    expect(interpolate('{{setup_page_v2}}', { setup_page_v2: 'OK' })).toBe('OK')
  })
})

describe('interpolate — strict-missing throws (load-bearing contract)', () => {
  it('throws on a referenced token that is not in the dict', () => {
    expect(() => interpolate('{{missing}}', {}))
      .toThrow(/references \{\{missing\}\} but no value was supplied/)
  })

  it('the error message names the missing token so operators can fix it', () => {
    expect(() => interpolate('hi {{firstName}}', { lastName: 'Smith' }))
      .toThrow(/firstName/)
  })

  it('one missing token in a body with several markers still throws', () => {
    // The first unbound marker the regex hits triggers the throw —
    // subsequent markers don't get a chance to resolve. That's
    // intentional: the operator needs to see the failure, not have
    // it papered over by other substitutions succeeding.
    expect(() => interpolate('{{ok}} {{bad}}', { ok: 'X' })).toThrow(/bad/)
  })
})

describe('interpolate — malformed marker throws', () => {
  it('rejects whitespace inside the marker', () => {
    expect(() => interpolate('{{ name }}', { name: 'x' }))
      .toThrow(/malformed token marker '\{\{ name \}\}'/)
  })

  it('rejects hyphenated names', () => {
    expect(() => interpolate('{{kebab-case}}', { 'kebab-case': 'x' }))
      .toThrow(/malformed token marker/)
  })

  it('rejects dotted names', () => {
    expect(() => interpolate('{{foo.bar}}', { 'foo.bar': 'x' }))
      .toThrow(/malformed token marker/)
  })

  it('rejects empty markers', () => {
    expect(() => interpolate('{{}}', {})).toThrow(/malformed token marker/)
  })

  it('error message explains the expected character set', () => {
    expect(() => interpolate('{{ name }}', {}))
      .toThrow(/expected \{\{name\}\} with \[a-zA-Z0-9_\] only/)
  })

  it('rejects malformed even when value would be valid in a different shape', () => {
    // Catches the silent-leak failure mode the new throw was added
    // for: without this check, `{{ name }}` would have been left as
    // a literal in the body and shipped to the LLM unchanged, even
    // though the operator clearly intended substitution.
    expect(() => interpolate('hi {{ name }}', { name: 'world' }))
      .toThrow(/malformed token marker/)
  })
})
